// ─── 工作空间中心（布局 UI 壳）— classic script (window.renderWorkspace) ───
// 按「CogSeed 工作空间原型设计说明 v0.3」+ HighFi Prototype v0.9.1 的布局盖 UI：
//   空间中心（我的空间 + 从模板创建）→ 空间详情（任务/产物/资产三页签 + 配置抽屉）
//   → 任务页（对话 + 产物/资产面板 + composer）+ 新建空间弹窗 + 能力选择弹窗。
// 接线状态：
//  空间列表 = spaces.list；模板/场景目录 = PO contract
//      （personalOntology.templates.catalog / personalOntology.scenarios.list）
//  能力配置 = 真实目录（role=角色模板、task=agents.list、skill=skills.list，bundle 预选+解析名字）
//  创建空间 = spaces.create + spaces.resources.add（额外勾选写入 extra_*）
//   ⏳ 空间详情「任务/产物/资产」数据源 = 后端尚无「空间→任务→产物/资产」聚合模型，暂用空态
//   ⏳ 任务页发送/保存 = _stub() 留空，待后端接入
// 旧「情境空间」面板 spaces.js 已整体删除；本模块是工作空间唯一实现。
(function () {
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /** i18n：优先全局 t()，否则回退中文兜底。 */
  function _t(key, fallback, vars) {
    try {
      if (typeof t === 'function') { const v = t(key, vars); if (v && v !== key) return v; }
    } catch (_) {}
    if (vars && fallback != null) {
      return String(fallback).replace(/\{(\w+)\}/g, (m, n) => (vars[n] != null ? String(vars[n]) : m));
    }
    return fallback;
  }

  // Space names are user content unless the backend marks them as a system
  // default. User-authored names must never be rewritten by a locale switch.
  function _spaceDisplayName(space) {
    if (!space) return '';
    if (typeof localizedSpaceName === 'function') return localizedSpaceName(space, _t);
    if (space.system_name_key) {
      const localized = _t(space.system_name_key, '');
      if (localized) return localized;
    }
    return space.name || space.space_id || '';
  }

  /** SVG 图标（走 icons.js 的 uiIconHtml，不用 emoji）。 */
  function _icon(name, className) {
    try {
      if (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function') {
        return window.uiIconHtml(name, className || 'ui-icon');
      }
    } catch (_) {}
    return '';
  }

  function _segmentedControl(options) {
    if (typeof window.uiSegmentedControl !== 'function') throw new Error('workspace requires uiSegmentedControl');
    return window.uiSegmentedControl(options);
  }

  function _formInput(options) {
    if (typeof window.uiInput !== 'function') throw new Error('workspace requires uiInput');
    return window.uiInput(options);
  }

  function _formTextarea(options) {
    if (typeof window.uiTextarea !== 'function') throw new Error('workspace requires uiTextarea');
    return window.uiTextarea(options);
  }

  function _formSelect(options) {
    if (typeof window.uiSelect !== 'function') throw new Error('workspace requires uiSelect');
    return window.uiSelect(options);
  }

  /** IPC 调用（真实数据通道）。 */
  async function _invoke(channel, payload) {
    try {
      const res = await window.cogseed.invoke(channel, payload || {});
      return res || {};
    } catch (err) {
      return { error: (err && err.message) || String(err) };
    }
  }

  /** 工作空间页的轻提示：只展示业务结果，不泄露开发阶段文案。 */
  function _stub(label) {
    let toast = document.getElementById('ws-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'ws-toast';
      toast.className = 'ws-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = label || _t('ws.feature', '该功能');
    toast.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove('show'), 1800);
  }

  /** 相对时间（updated_at ISO → 「刚刚 / N 分钟前 / …」）。 */
  function _relTime(iso) {
    if (!iso) return '';
    const t = new Date(iso);
    if (isNaN(t.getTime())) return '';
    const diff = Date.now() - t.getTime();
    const min = Math.floor(diff / 60000);
    if (min < 1) return _t('ws.updated_now', '刚刚更新');
    if (min < 60) return _t('ws.updated_minutes', '{count} 分钟前更新', { count: min });
    const h = Math.floor(min / 60);
    if (h < 24) return _t('ws.updated_hours', '{count} 小时前更新', { count: h });
    const d = Math.floor(h / 24);
    if (d < 30) return _t('ws.updated_days', '{count} 天前更新', { count: d });
    const date = t.toLocaleDateString(typeof getLang === 'function' && getLang() === 'en' ? 'en-US' : 'zh-CN');
    return _t('ws.updated_date', '{date} 更新', { date });
  }

  /** 空间类型 → 卡片配色（PRD 四类之一）。 */
  function _spaceTone(spaceType) {
    return ({ complex_project: 'violet', professional_work: 'green', recurring_routine: 'blue', temporary_task: 'green' })[spaceType] || 'green';
  }

  function _spaceIconName() {
    return 'folder';
  }

  function _scenarioIconName(scenarioId) {
    return ({
      education: 'book-open',
      writing: 'document-pencil',
      workplace: 'layout-grid',
      custom: 'puzzle',
    })[scenarioId] || 'folder';
  }

  function _spaceTypeLabel(spaceType) {
    const key = {
      complex_project: 'ws.space_type.complex_project',
      professional_work: 'ws.space_type.professional_work',
      recurring_routine: 'ws.space_type.recurring_routine',
      temporary_task: 'ws.space_type.temporary_task',
    }[spaceType];
    return key ? _t(key, ({ complex_project: '复杂项目', professional_work: '专业工作', recurring_routine: '重复事务', temporary_task: '临时任务' })[spaceType]) : '';
  }

  // ── 三 tab 数据映射（后端形状 → 渲染形状）──────────────────────────────

  /** 会话 → 任务行。空间可用智能体：智能体数量 = 空间可用清单数（与对话无关；
   *  usableCount 由空间 meta 注入，缺失时回退会话级名单长度）。 */
  function _mapConversation(c, usableCount) {
    const agentN = typeof usableCount === 'number'
      ? usableCount
      : (c.agent_ids && c.agent_ids.length);
    return {
      id: c.conversation_id || '',
      title: c.title || _t('ws.untitled_task', '未命名任务'),
      desc: agentN ? _t('ws.agent_count', '{count} 个智能体', { count: agentN }) : '',
      results: c.processing ? _t('ws.in_progress', '进行中') : '',
      time: _relTime(c.updated_at || c.last_active_at || c.created_at),
      refCount: Array.isArray(c.task_references) ? c.task_references.length : 0,
    };
  }

  /** 产物类别（供筛选 + 卡片角标）。 */
  function _artifactCategoryId(ext, type) {
    if (type === 'artifact') return 'web';
    const e = (ext || '').toLowerCase();
    if (['.xlsx', '.xlsm'].includes(e)) return 'spreadsheet';
    if (['.pptx', '.pptm'].includes(e)) return 'presentation';
    if (['.html', '.htm', '.js', '.mjs', '.css', '.svg'].includes(e)) return 'web';
    return 'document';
  }

  function _artifactCategoryLabel(id) {
    const labels = {
      document: _t('ws.artifact_type.document', '文档'),
      spreadsheet: _t('ws.artifact_type.spreadsheet', '表格'),
      presentation: _t('ws.artifact_type.presentation', '演示文稿'),
      web: _t('ws.artifact_type.web', '网页'),
    };
    return labels[id] || labels.document;
  }

  /** 文件大小 → 人类可读（KB/MB；B 级极罕见也兜住）。 */
  function _artifactSizeLabel(size) {
    const n = Number(size);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  /** Agent 归属摘要：精确 agentId 优先 → 会话参与 Agent → CogSeed 兜底。 */
  function _agentSummaryLabel(agentId, agentIds) {
    const byId = new Map((_agentCatalog || []).map((o) => [o.id, o.name || o.id]));
    const idToName = (id) => (byId.get(id) || (id === 'commander' ? 'CogSeed' : id));
    if (typeof agentId === 'string' && agentId) return idToName(agentId);
    const names = [...new Set((Array.isArray(agentIds) ? agentIds : []).map(idToName).filter(Boolean))];
    if (!names.length) return 'CogSeed';
    if (names.length <= 2) return names.join('、');
    return `${names[0]} ${_t('ws.art_agent_etc', '等 {count} 个', { count: names.length })}`;
  }

  /** 时间分组：今天 / 昨天 / 本周 / 更早。 */
  function _artifactTimeGroup(sec) {
    const t = Number(sec);
    if (!Number.isFinite(t) || t <= 0) return 'earlier';
    const now = new Date();
    const d0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const tt = t * 1000;
    if (tt >= d0) return 'today';
    if (tt >= d0 - 86400000) return 'yesterday';
    if (tt >= d0 - 7 * 86400000) return 'week';
    return 'earlier';
  }

  /** 紧凑时间标签：今天 HH:MM / 昨天 / N 天前 / M月D日。 */
  function _artifactTimeLabel(sec) {
    const t = Number(sec);
    if (!Number.isFinite(t) || t <= 0) return '';
    const d = new Date(t * 1000);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const d0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const tt = d.getTime();
    if (tt >= d0) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    if (tt >= d0 - 86400000) return _t('ws.art_yesterday', '昨天');
    if (tt >= d0 - 7 * 86400000) return _t('ws.art_days_ago', '{count} 天前', { count: Math.floor((d0 - tt) / 86400000) + 1 });
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }

  /** 产物来源标签（来源任务或本地导入）。 */
  function _artifactSourceLabel(a) {
    if (a.sourceKind === 'import') return _t('ws.art_source_import', '本地导入');
    const title = a.sourceTitle || _t('ws.art_source_deleted', '原任务已删除');
    return _t('ws.art_from_task', '来自「{title}」', { title });
  }

  /** 产物 → 产物卡（按原型补全：大小 / Agent / 更新时间 / 分组）。 */
  function _mapArtifact(a) {
    const cid = a.sourceSessionId || '';
    const typeId = _artifactCategoryId(a.ext, a.type);
    return {
      // 抽屉/菜单定位用唯一 key（绝对路径唯一；导入产物同名文件路径亦唯一）
      id: a.path || a.artifactId || a.name || '',
      name: a.name || '',
      // 来源显示任务标题（不再是一串 cid 乱码）；跳转仍用 cid
      source: cid,
      sourceTitle: _sessionTitleById(cid) || cid,
      desc: cid ? _t('ws.source_task', '来源任务：{title}', { title: _sessionTitleById(cid) || cid })
        : (a.sourceKind === 'import' ? _t('ws.imported_file', '导入文件') : ''),
      type: _artifactCategoryLabel(typeId),
      typeId,
      ext: a.ext || '',
      isArtifact: a.type === 'artifact',
      artifactId: a.artifactId || '',
      sourceKind: a.source || 'attachment',
      path: a.path || '',
      time: a.time || 0,
      size: a.size,
      sizeLabel: _artifactSizeLabel(a.size),
      agentId: a.agentId || '',
      agentIds: Array.isArray(a.agentIds) ? a.agentIds : [],
      agents: _agentSummaryLabel(a.agentId, a.agentIds),
      timeGroup: _artifactTimeGroup(a.time),
      timeLabel: _artifactTimeLabel(a.time),
      broken: !!a.path && _artBrokenPaths.has(a.path),
    };
  }

  /** 失效探测：后台并发 statPath（限 8 并发，静默），失效文件行内标记。
   *  探测绑定加载时的空间，切走空间后过期结果丢弃。 */
  async function _probeArtifactHealth(spaceId) {
    const seq = ++_artHealthSeq;
    const list = _artifacts.filter((a) => a && a.path);
    if (!list.length) return;
    const payloadOf = (a) => ({ path: a.path, ...(a.source ? { cid: a.source } : {}), spaceId });
    let i = 0;
    const missing = [];
    const worker = async () => {
      while (i < list.length) {
        const a = list[i++];
        try {
          const res = await _invoke('workspace.statPath', payloadOf(a));
          if (res && res.exists === false) missing.push(a.path);
        } catch (_) { /* 单文件探测失败忽略 */ }
      }
    };
    const workers = Math.min(8, list.length);
    await Promise.all(Array.from({ length: workers }, worker));
    if (seq !== _artHealthSeq || _detailLoadedFor !== spaceId) return; // 已切走空间
    if (!missing.length) return;
    for (const p of missing) _artBrokenPaths.add(p);
    for (const a of _artifacts) if (a && a.path && _artBrokenPaths.has(a.path)) a.broken = true;
    if (_view === 'space' && _spaceTab === 'artifacts') _refreshArtifactResults();
  }

  /** 打开失败即时标记失效（不等下一轮探测）。 */
  function _markArtifactBroken(a) {
    if (!a || !a.path) return;
    _artBrokenPaths.add(a.path);
    a.broken = true;
    if (_view === 'space' && _spaceTab === 'artifacts') _refreshArtifactResults();
  }

  /** 资产类型（英文 → 中文，供筛选/角标/文案）。 */
  function _assetTypeLabel(raw) {
    const fallback = ({ personal: '个人身份与偏好', rule: '决策规则与方法', template: '文档模板及项目事实', skill_method: '可复用的技能' })[raw];
    const key = ({ personal: 'ws.asset_type.personal', rule: 'ws.asset_type.rule', template: 'ws.asset_type.template', skill_method: 'ws.asset_type.skill_method' })[raw];
    return key ? _t(key, fallback) : _t('ws.asset_type.asset', '资产');
  }

  /** 资产引用绑定 → 资产卡。 */
  function _mapAsset(b) {
    const name = b.title || b.asset_id || _t('ws.untitled_asset', '未命名资产');
    return {
      id: b.asset_id || '',
      name,
      desc: b.version ? _t('ws.version', '版本 {version}', { version: b.version }) : '',
      type: _assetTypeLabel(b.asset_type),
      mark: (name || _t('ws.asset_mark', '资')).charAt(0),
      reuse: 0,
    };
  }

  /** recall 沉淀资产 → 资产卡（空间资产 tab：显示本空间产生的、已确认沉淀的认知资产）。 */
  function _mapRecallAsset(a) {
    const name = a.title || a.id || _t('ws.untitled_asset', '未命名资产');
    const statusLabel = ({
      active: _t('ws.asset_status.active', '已沉淀'),
      paused: _t('ws.asset_status.paused', '已暂停'),
      revoked: _t('ws.asset_status.revoked', '已撤销'),
    })[a.status] || a.status || '';
    return {
      id: a.id || '',
      name,
      desc: `${_assetTypeLabel(a.type)}${statusLabel ? ` · ${statusLabel}` : ''}${a.maturity ? ` · ${a.maturity}` : ''}`,
      type: _assetTypeLabel(a.type),
      typeId: a.type || 'asset',
      mark: (name || _t('ws.asset_mark', '资')).charAt(0),
      reuse: 0,
      statement: a.statement || '',
      revoked: a.status === 'revoked',
    };
  }

  // Change the data owner before rendering its heading. Never pair a new
  // space's controls with the previous space's tasks, artifacts or assets.
  function _selectSpace(spaceId, invalidate = false) {
    if (_detailSpaceId === spaceId && !invalidate) return;
    _cancelSpaceConversationRequest();
    _detailSpaceId = spaceId;
    _detailRevision++;
    _detailLoadedFor = null;
    _detailRequest = null;
    _sessions = [];
    _assets = [];
    _artifacts = [];
    _detailPending = {};
    _detailErrors = {};
    _artifactsLoading = false;
    _artifactFilter = 'all';
    _assetFilter = 'all';
    // 产物页查找状态随空间切换重置（避免残留上一个空间的筛选困惑）
    _artifactSearch = '';
    _artifactSource = 'all';
    _artifactGroup = 'time';
    _artifactSort = 'newest';
    _artifactView = 'list';
    _artDrawerId = null;
    _artMenuId = null;
    _revokeArtPreviewBlob();
    _artVRows = [];
    _artVRowTops = [];
    _artVWinRange = null;
    _artGridRendered = 0;
    _artGridGroups = [];
    _artBrokenPaths = new Set(); // 失效集合随空间隔离
    _artHealthSeq++;
    _resetArtScroll(); // 切空间回顶（旧滚动位置对新列表无意义）
  }

  /** Independent reads, all guarded by request revision AND space identity.
   *  A -> B -> A and same-space retries must reject the first A's response too.
   *  Retain safe data only for the same space; failures stay locally retryable. */
  async function _loadSpaceDetail(spaceId) {
    if (!_workspaceActive || _view !== 'space' || !spaceId || spaceId !== _detailSpaceId || !_space()) return;
    if (_detailLoadedFor === spaceId) return _detailRequest;
    const revision = ++_detailRevision;
    _artHealthSeq++;
    _detailLoadedFor = spaceId;
    _detailPending = { tasks: true, assets: true, artifacts: true };
    _detailErrors = {};
    _artifactsLoading = true;
    const isCurrent = () => revision === _detailRevision && _detailSpaceId === spaceId
      && _workspaceActive && _view === 'space' && !!_space();
    const reads = [
      ['tasks', 'spaces.conversations.list', 'conversations'],
      ['assets', 'cognition.assets.list', 'assets'],
      ['artifacts', 'spaces.artifacts.list', 'artifacts'],
    ].map(async ([tab, channel, field]) => {
      try {
        const result = await _invoke(channel, { spaceId });
        if (!isCurrent()) return;
        if (result.error) throw new Error(String(result.error));
        const items = Array.isArray(result[field]) ? result[field] : [];
        if (tab === 'tasks') {
          const usableCount = _space()?.usable_agents?.length || undefined;
          _sessions = items.map((item) => _mapConversation(item, usableCount));
        } else if (tab === 'assets') _assets = items.map(_mapRecallAsset);
        else _artifacts = items.map(_mapArtifact);
      } catch (_) {
        if (!isCurrent()) return;
        _detailErrors[tab] = true;
        _detailLoadedFor = null;
      } finally {
        if (isCurrent()) {
          _detailPending[tab] = false;
          if (tab === 'artifacts') _artifactsLoading = false;
          _reRender();
        }
      }
      if (isCurrent() && tab === 'artifacts' && !_detailErrors[tab]) void _probeArtifactHealth(spaceId);
    });
    // Disk-heavy artifact aggregation does not block opening tasks/assets.
    _detailRequest = Promise.all(reads.slice(0, 2));
    _reRender();
    return _detailRequest;
  }

  // ── 真实数据（由 _loadData 填充）─────────────────────────────────────────

  let _spaces = [];        // SpaceWithMeta[]
  let _templates = [];     // RoleTemplate[]
  let _scenarios = [];     // Scenario[]（教育/写作/职场/自定义，从模板创建区的场景入口）
  // S5：Hub 空间模板，与内置场景同组、不打来源标签。独立于 _catalogs：Hub 出错不影响内置部分。
  let _hubTemplates = { loaded: false, items: [], signedOut: false, hidden: false, fromCache: false, error: null };
  let _hubTemplatesRequest = null;
  // 从 Hub 模板打开新建弹窗时的上下文 { template, risk, requestId, missing:Set, unavailable:Map }；其它入口为 null。
  let _createHub = null;
  const _spaceOrigins = new Map(); // space_id → 模板来源（空间设置里显示一行）；null = 无来源

  // i18n key 由 PO contract 给出（nameKey / descriptionKey），这里只负责取值。
  // 收归前是 Workspace 自己拼 `ws.role_template.<id>.name` 前缀，等于在 PO 之外
  // 维护第二套模板名事实来源。本地化仍留在渲染层——语言切换要实时生效，而主
  // 进程不跟踪渲染层当前语言。
  function _localizeTemplate(template) {
    if (!template || !template.templateId) return template;
    return {
      ...template,
      name: _t(template.nameKey, template.name || template.templateId),
      description: _t(template.descriptionKey, template.description || ''),
    };
  }

  function _localizeScenario(scenario) {
    if (!scenario || !scenario.scenarioId) return scenario;
    return {
      ...scenario,
      name: _t(scenario.nameKey, scenario.name || scenario.scenarioId),
      description: _t(scenario.descriptionKey, scenario.description || ''),
    };
  }
  let _loaded = false;     // 是否已成功加载过（区分「加载中」与「加载失败」）
  let _loadError = '';     // 加载失败原因
  let _dataRevision = 0;
  let _dataLoadedAt = 0;
  const _SPACE_REFRESH_MS = 5000;
  const _CATALOG_REFRESH_MS = 30000;
  const _catalogs = Object.fromEntries(['templates', 'skills', 'agents'].map((kind) => [kind,
    { revision: 0, request: null, loaded: false, error: false, at: 0 }]));
  let _warmupRequest = null;
  let _workspaceActive = false;
  let _entryRevision = 0;
  let _entryRequest = null;
  let _entryLoading = false;
  let _renderedHtml = null;

  // 空间详情/任务页的三 tab 数据（阶段 2 起接真实 IPC：spaces.conversations/artifacts/assets.list）
  let _sessions = [];        // 任务 = 空间下会话（listSpaceConversations）
  let _artifacts = [];       // 产物 = 附件 + artifact（listSpaceArtifacts）
  // 资产 = recall 按 spaceId 过滤出的认知资产（cognition.assets.list，见 _loadData）。
  // 注意**不是** space.json 里的 asset_reference_bindings——那条通道渲染层没有调用方。
  // 这行注释此前写的是 bindings，导致「绑定后不生效」被误判成用户可见缺陷。
  let _assets = [];
  let _detailLoadedFor = null;  // 已加载详情的 space_id（切空间才重载）
  let _detailRevision = 0;
  let _detailRequest = null;
  let _detailPending = {};
  let _detailErrors = {};
  let _artifactsLoading = false; // 产物聚合在途（渲染列表骨架屏）
  const _ARTIFACT_FILTERS = ['all', 'document', 'spreadsheet', 'presentation', 'web'];
  const _ASSET_FILTERS = ['all', 'personal', 'rule', 'template', 'skill_method'];
  // ── 产物页查找工具栏状态（原型 v0.1：搜索/来源/分组/排序/视图）────────────
  let _artifactSearch = '';        // 搜索词（名称 / 来源任务 / Agent）
  let _artifactSource = 'all';     // 来源任务筛选：'all' | cid | 'import'
  let _artifactGroup = 'time';     // 分组方式：'time' 按时间 | 'source' 按任务
  let _artifactSort = 'newest';    // 排序：'newest' | 'oldest' | 'name'
  let _artifactView = 'list';      // 视图：'list' 列表（默认） | 'grid' 卡片
  let _artDrawerId = null;         // 打开的预览抽屉产物 key（path）
  let _artDrawerController = null; // 共享 Drawer 控制器（焦点、ESC、遮罩、滚动锁）
  let _artDrawerTrigger = null;    // 关闭后恢复焦点的触发元素
  let _artMenuId = null;           // 展开「更多」菜单的产物 key
  let _artMenuEl = null;           // 展开中的菜单元素（键盘导航用）
  // ── 虚拟滚动（列表视图，飞书/Notion 同款窗口化渲染）────────────────────
  let _artVRows = [];              // 扁平行 [{k:'head'|'row', label?, count?, a?, top}]
  let _artVRowTops = [];           // 各行 top（二分定位用）
  let _artVWinRange = null;        // 已渲染窗口 {s, e}（未变化不重建）
  let _artScrollBound = false;     // ws-view 滚动监听只挂一次
  let _artScrollRaf = 0;
  // ── 卡片视图分批渲染（每批 60 张 + 哨兵）───────────────────────────────
  let _artGridRendered = 0;        // 已渲染卡片全局序号上限
  let _artGridGroups = [];         // [{label, items}] 分组缓存
  let _artGridSentinel = null;     // 底部哨兵观察器
  let _artTextMemo = null;         // 文本卡片预览 memo（path → 前 2000 字）
  let _artDelegationBound = false; // 产物事件委托只注册一次
  let _artBrokenPaths = new Set(); // 失效文件路径（statPath 探测 + 打开失败即时标记）
  let _artHealthSeq = 0;           // 失效探测轮次（切空间后过期结果丢弃）
  const _ART_ROW_H = 72;           // 虚拟行高（与 CSS 严格一致）
  const _ART_HEAD_H = 42;          // 分组标题行高（与 CSS 严格一致）
  const _ART_OVERSCAN = 6;         // 窗口外上下各多渲染的行数
  const _ART_CARD_BATCH = 60;      // 卡片视图每批张数
  // 基础 Agent 候选 = 本机真实安装的 CLI agent（localAgents.list 探测，非硬编码）
  let _baseAgentCatalog = [];     // [{ id: cliType, name: 显示名 }]
  let _baseAgentProbeError = '';  // 探测失败时的提示文案
  let _cliProbeDone = false;      // 本次会话只探测一次本地 CLI（保存后不重探）

  /** CLI type → 显示名（与 onboarding 的 _csAgentNameForCli 同风格；未知原样返回）。 */
  function _baseAgentDisplayName(cli) {
    if (cli === 'claude') return 'Claude Code';
    if (cli === 'codex') return 'Codex';
    if (cli === 'opencode') return 'OpenCode';
    if (cli === 'hermes') return 'Hermes';
    if (cli === 'workbuddy') return 'WorkBuddy';
    if (cli === 'openclaw') return 'OpenClaw';
    return cli;
  }

  /** 空间当前对话 Agent 的 cli type 原始列表（多选；兼容旧 base_agent 单值）。 */
  function _baseAgentCliList(sp) {
    if (!sp) return [];
    return Array.isArray(sp.base_agents) && sp.base_agents.length
      ? sp.base_agents
      : (sp.base_agent ? [sp.base_agent] : []);
  }

  /** 空间当前对话 Agent 的显示名列表。 */
  function _baseAgentNames(sp) {
    return _baseAgentCliList(sp).map((t) => _baseAgentDisplayName(t));
  }

  /** 可协作 AI 工具横排 tile（原型 v010-agent-strip 布局；外接 agent 头像与 AI 团队同源）。
   *  fixed = 始终展示且锁定的 tile（如 CogSeed，不写入 base_agents）；cliIds = 已选 cli type。 */
  function _baseAgentToolRow(cliIds, opts = {}) {
    const fixed = (opts.fixed || []).map((f) => `
    <button type="button" class="ws-tool-tile selected locked" data-ws="${escapeHtml(opts.toggleAction || '')}" data-id="${escapeHtml(f.id)}" aria-pressed="true" disabled title="${escapeHtml(f.name)}"><span class="ws-tool-logo">${escapeHtml(f.letter || 'AG')}</span><span>${escapeHtml(f.name)}</span></button>`).join('');
    const cards = (opts.catalog || []).map((o) => {
      const selected = (cliIds || []).includes(o.id);
      return `
    <button type="button" class="ws-tool-tile ${selected ? 'selected' : ''}" data-ws="${escapeHtml(opts.toggleAction || '')}" data-id="${escapeHtml(o.id)}" aria-pressed="${selected ? 'true' : 'false'}" title="${escapeHtml(o.name || o.id)}">${renderAvatarHtml(o.icon, o.color, { size: 38, seed: o.agent_id || o.id, letter: o.name || '' })}<span>${escapeHtml(o.name || o.id)}</span></button>`;
    }).join('');
    const body = fixed + cards;
    const empty = body ? '' : `<span class="ws-tool-empty">${opts.emptyText || ''}</span>`;
    return `<div class="ws-tool-row">${body}${empty}</div>`;
  }

  // ── 能力真实数据源（与 personal-ontology 的 skills.list/agents.list 同源）──
  let _skillCatalog = [];       // [{ id, name, desc, category }]（技能库）
  let _agentCatalog = [];       // [{ id, name, desc }]（AI 团队）
  let _abilityPicks = { role: [], task: [], skill: [] }; // 新建空间弹窗已选（raw id；task=Task Agent）

  /** 能力目录（按 kind）：role=角色模板、task=AI 团队、skill=技能库。 */
  function _abilityCatalog(kind) {
    if (kind === 'role') return _templates.map((t) => ({ id: t.templateId, name: t.name, desc: t.description || '' }));
    if (kind === 'task') return _agentCatalog;
    return _skillCatalog;
  }

  const _WORKSPACE_SKILL_CATEGORY_ORDER = ['education', 'ecommerce', 'rnd', 'creation', 'data', 'office', 'general', 'external'];

  function _workspaceSkillCategoryCode(skill) {
    const code = String(skill && skill.category || '').trim().toLowerCase();
    const normalized = code === 'writing' ? 'creation' : code;
    return _WORKSPACE_SKILL_CATEGORY_ORDER.includes(normalized) ? normalized : 'general';
  }

  function _workspaceSkillCategoryLabel(code) {
    const zh = typeof getLang !== 'function' || getLang() === 'zh';
    const labels = zh
      ? { education: '教育', ecommerce: '电商', rnd: '产研', creation: '创作', data: '数据', office: '办公', general: '通用', external: '外部导入' }
      : { education: 'Education', ecommerce: 'E-commerce', rnd: 'R&D', creation: 'Creation', data: 'Data', office: 'Office', general: 'General', external: 'External' };
    return labels[code] || labels.general;
  }

  /** 解析 raw id 列表 → [{id,name,desc}]；查不到回退显示 raw id（复用 personal-ontology 的解析范式）。 */
  function _resolveCatalog(kind, ids) {
    const map = new Map(_abilityCatalog(kind).map((o) => [o.id, o]));
    return (ids || []).map((id) => map.get(id) || { id, name: id, desc: '' });
  }

  function _loadData() {
    const revision = ++_dataRevision;
    const request = (async () => {
      // Only space metadata belongs on the first-paint path. Mutations call
      // this directly to supersede older reads, bypassing the navigation cache.
      const spacesRes = await _invoke('spaces.list');
      if (revision !== _dataRevision) return;
      if (spacesRes.error || !Array.isArray(spacesRes.spaces)) {
        _loadError = _t('ws.refresh_failed', '刷新失败，已保留最近的数据。');
        return;
      }
      _spaces = spacesRes.spaces;
      if (_detailSpaceId && !_space()) _selectSpace(_detailSpaceId, true);
      _loaded = true;
      _dataLoadedAt = Date.now();
      _loadError = '';
      // A cached card may have been opened while this catalog was in flight.
      // Update today's view, not the navigation that requested the catalog.
      _reRender();
    })().finally(() => { if (_warmupRequest === request) _warmupRequest = null; });
    _warmupRequest = request;
    return request;
  }

  function _invalidateSpaceData() {
    _dataLoadedAt = 0;
    _dataRevision++;
    _warmupRequest = null;
  }

  // Independent, short-lived display catalogs. Security stays in the existing
  // skills.list handler; ordinary space navigation no longer invokes it.
  function _loadCatalog(kind, { force = false } = {}) {
    const state = _catalogs[kind];
    if (!state) return Promise.resolve();
    if (!force && state.request) return state.request;
    if (!force && state.loaded && !state.error && Date.now() - state.at < _CATALOG_REFRESH_MS) return Promise.resolve();
    const revision = ++state.revision;
    state.error = false;
    const queries = kind === 'templates'
      ? [['personalOntology.templates.catalog', 'templates'], ['personalOntology.scenarios.list', 'scenarios']]
      : [[`${kind}.list`, kind]];
    const promise = (async () => {
      try {
        const results = await Promise.all(queries.map(([channel]) => _invoke(channel)));
        if (revision !== state.revision) return;
        if (results.some((result, i) => result.error || !Array.isArray(result[queries[i][1]]))) throw new Error('catalog unavailable');
        const uiLang = typeof getLang === 'function' ? getLang() : 'zh';
        if (kind === 'templates') {
          _templates = results[0].templates.map(_localizeTemplate);
          _scenarios = results[1].scenarios.map(_localizeScenario);
          void _loadHubTemplates({ force });
        } else if (kind === 'skills') {
          _skillCatalog = results[0].skills.map((s) => ({ id: s.id, name: s.name || s.id,
            desc: ((uiLang === 'zh' ? s.description_zh || s.description_en : s.description_en || s.description_zh) || '').trim(),
            category: s.category || '' }));
        } else {
          _agentCatalog = results[0].agents.map((a) => ({ id: a.agent_id, name: a.name || a.agent_id,
            desc: ((uiLang === 'zh' ? a.description_zh || a.description_en : a.description_en || a.description_zh) || '').trim(),
            runtime: a.runtime || null, icon: a.icon || undefined, color: a.color || undefined }));
          _mergeCliProbeResult(_cliProbeResult);
          let labelsChanged = false;
          _artifacts = _artifacts.map((a) => {
            const agents = _agentSummaryLabel(a.agentId, a.agentIds);
            if (agents !== a.agents) labelsChanged = true;
            return { ...a, agents };
          });
          // Virtual rows are outside the retained outer HTML. Refresh through
          // their existing owner when labels change, without replacing inputs.
          if (labelsChanged && _workspaceActive && _view === 'space' && _spaceTab === 'artifacts') _refreshArtifactResults();
        }
        state.loaded = true;
        state.at = Date.now();
      } catch (_) {
        if (revision === state.revision) state.error = true;
      } finally {
        if (revision === state.revision) { state.request = null; _reRender(); }
      }
    })();
    state.request = promise;
    _reRender();
    return promise;
  }

  function _configurationReady() {
    return Object.values(_catalogs).every((state) => state.loaded && !state.error && !state.request);
  }

  function _ensureConfigurationCatalogs() {
    for (const kind of Object.keys(_catalogs)) void _loadCatalog(kind);
    _warmCliCatalog();
  }

  let _cliProbeResult = {};
  function _warmCliCatalog() {
    // ── 后台探测本机 CLI，完成后并入基础 Agent 候选并刷新视图 ──
    // 只探测一次：保存空间/改名等后续 _loadData 不重探（CLI 安装状态
    // 在会话内不变，主进程也有 5min 缓存），避免候选列表闪动。
    if (_cliProbeDone) return;
    _cliProbeDone = true;
    _mergeCliProbeResult(_cliProbeResult);
    void _invoke('localAgents.list').then((cliRes) => {
      _cliProbeResult = cliRes;
      _mergeCliProbeResult(cliRes);
      _reRender();
    }).catch(() => {
      // 探测处理抛错：本次不标记完成，下次打开配置再试（避免
      // 一次性失败导致整个会话都拿不到 CLI 候选）。
      _cliProbeDone = false;
    });
  }

  /** 合并 localAgents.list 探测结果到基础 Agent 候选（team CLI 优先、探测去重）。 */
  function _mergeCliProbeResult(cliRes) {
    // 基础 Agent 候选 = AI 团队里的外接 CLI agent（注册名优先，如 ClaudeCode）
    //                 + 本机探测到但团队里还没注册的 CLI，按 cli type 去重。
    // 与 AI 团队面板「基础 Agent」分组同源，不显示指挥官（指挥官默认隐形）。
    // runtime.kind 兼容 'cli' 与 'p3394-gateway'（走网关协作的外接 CLI，
    // 与后端 spaces.baseAgentToAgentId 的映射语义保持一致）。
    _baseAgentProbeError = '';
    const teamCli = (_agentCatalog || [])
      .filter((a) => a.runtime && a.runtime.cli && (a.runtime.kind === 'cli' || a.runtime.kind === 'p3394-gateway'))
      .map((a) => ({ id: a.runtime.cli, name: a.name, icon: a.icon, color: a.color, agent_id: a.id }));
    let probedCli = [];
    if (cliRes.error) {
      _baseAgentProbeError = String(cliRes.error);
    } else {
      const entries = Array.isArray(cliRes.entries) ? cliRes.entries : [];
      probedCli = entries
        .filter((e) => e && e.available && e.type)
        .map((e) => ({ id: e.type, name: _baseAgentDisplayName(e.type) }));
    }
    const seen = new Set();
    _baseAgentCatalog = [...teamCli, ...probedCli].filter((a) => {
      if (!a.id || seen.has(a.id)) return false;
      seen.add(a.id);
      return true;
    }).sort((x, y) => {
      // 固定优先级：claude 默认首选，其余按名字排（与探测体验一致，避免
      // agents.list 目录顺序决定默认值）
      const rank = { claude: 0, codex: 1, hermes: 2, opencode: 3, workbuddy: 4 };
      const rx = rank[x.id] !== undefined ? rank[x.id] : 9;
      const ry = rank[y.id] !== undefined ? rank[y.id] : 9;
      if (rx !== ry) return rx - ry;
      return x.name < y.name ? -1 : x.name > y.name ? 1 : 0;
    });
    // 已选值不在候选里（如装了新 CLI 或选了被卸载的）→ 过滤掉；
    // 探测只提供候选；外接工具必须明确选择，不自动授权首项。
    const validAgentIds = new Set(_baseAgentCatalog.map((a) => a.id));
    _createBaseAgents = (_createBaseAgents || []).filter((id) => validAgentIds.has(id));
  }

  // ── state ─────────────────────────────────────────────────────────────────

  let _view = 'center';            // 'center' | 'space' | 'task'
  let _detailSpaceId = null;       // 当前详情空间 space_id
  let _pendingOpenSpaceId = null;  // 会话面包屑请求打开的空间 id（renderWorkspace 消费一次）
  let _spaceTab = 'tasks';         // 详情页签：tasks | artifacts | assets
  let _pendingSpaceTabFocus = null;
  let _configOpen = false;         // 详情页配置抽屉
  let _centerSearch = '';
  let _centerSort = 'recent';      // 空间中心排序：'recent' 最近使用 | 'name' 按名称
  let _artifactFilter = 'all';
  let _assetFilter = 'all';
  let _createOpen = false;         // 新建空间弹窗
  let _createName = '';            // 弹窗内已填空间名称（_reRender 时保留）
  let _createInstruction = '';     // 弹窗内已填默认目标/指令（_reRender 时保留）
  let _createTemplate = null;      // 弹窗套用的模板 template_id
  let _createScenario = null;      // 弹窗套用的场景 scenario_id
  let _createBaseAgents = [];     // 弹窗选中的基础 Agent 列表（cli type；多选，探测结果首项为默认）
  let _createAgentTouched = false; // 用户是否手动改过基础 Agent 选择（探测合并时尊重，不回落首项）
  let _createAgentOpen = false;   // 新建空间弹窗内的基础 Agent 多选弹窗
  let _createProjectDir = null;   // 弹窗内选择的本地项目目录（绝对路径；null=未选择）
                                  // 语义：**绑定**该目录当空间工作区（原地干活，不复制）
  let _abilityKind = 'role';       // 能力弹窗当前 tab：role | task | skill
  let _abilityOpen = false;
  // ── 任务引用选择器（@ 引用空间产物与资产）──────────────────────────────────
  let _refPickerOpen = false;      // 选择器浮层开关
  let _refPickerKind = 'artifact'; // 产物 | 资产
  let _refPickerSpaceId = null;    // 数据源空间
  let _refPickerTargetCid = null;  // null=新建任务待提交；cid=给已有任务补引用
  let _refSearch = '';
  let _artifactCatalog = [];       // 空间产物（spaces.artifacts.list）
  let _assetCatalog = [];          // 引用选择器资产（cognition.assets.list）
  let _pendingRefs = [];           // 待提交/编辑的引用（TaskReference 形状）
  let _refBeforeRefs = [];         // 打开选择器时的已存引用（用于对比增删）
  // ── 空间设置抽屉（可编辑：指令 / 能力调整 / 主技能 / 失效清理）─────────────
  let _configInstructionsDraft = null;  // 指令编辑草稿（null = 未编辑，显示空间原值）
  let _editAbilityOpen = false;    // 详情页「调整」能力弹窗
  let _editAbilityKind = 'skill';  // 'task' | 'skill'
  let _editAbilityPicks = [];      // 调整中已选 raw ids（含模板 bundle 固定项）
  let _editAbilityBefore = [];     // 打开时的 extra（用于 diff 增删）
  let _editSkillQuery = '';
  let _editSkillCategory = '';
  let _mainSkillOpen = false;      // 主技能选择弹窗
  let _baseAgentEditOpen = false;  // 当前对话 Agent 选择弹窗
  let _baseAgentEditPicks = [];    // 调整中已选 cli type 列表（多选）
  let _roleEditOpen = false;       // 角色（主模板）选择弹窗

  function _space() {
    return _spaces.find((s) => s.space_id === _detailSpaceId) || null;
  }

  // ── render 入口 ───────────────────────────────────────────────────────────

  function warmWorkspace({ force = false } = {}) {
    if (_warmupRequest) return _warmupRequest;
    if (!force && _loaded && !_loadError && Date.now() - _dataLoadedAt < _SPACE_REFRESH_MS) return Promise.resolve();
    return _loadData();
  }

  // Called by boot BEFORE showing the retained panel, and by the lazy entry
  // when it has just loaded. Re-clicking the active entry preserves its view.
  function prepareWorkspaceView() {
    const requested = _pendingOpenSpaceId || window.__cogseedPendingOpenSpace || null;
    _pendingOpenSpaceId = null;
    window.__cogseedPendingOpenSpace = null;
    if (_workspaceActive && !requested) return;
    _workspaceActive = true;
    _entryRevision++;
    _entryLoading = !_loaded || !!_loadError || Date.now() - _dataLoadedAt >= _SPACE_REFRESH_MS || (!!requested && !_spaces.some((s) => s.space_id === requested));
    _view = requested ? 'space' : 'center';
    if (requested) _selectSpace(requested);
    _createOpen = false;
    _abilityOpen = false;
    _configOpen = false;
    if (requested && _space()) void _loadSpaceDetail(requested);
    _reRender();
  }

  function leaveWorkspace() {
    if (!_workspaceActive) return;
    _cancelSpaceConversationRequest();
    _workspaceActive = false;
    _entryRevision++;
    _entryLoading = false;
    _detailRevision++;
    _detailLoadedFor = null;
    _detailPending = {};
    _artHealthSeq++;
    _pendingOpenSpaceId = null;
    _pendingSpaceTabFocus = null;
    window.__cogseedPendingOpenSpace = null;
  }

  async function renderWorkspace({ force = false } = {}) {
    prepareWorkspaceView();
    const revision = _entryRevision;
    if (_entryRequest?.revision === revision) return _entryRequest.promise;
    const unknownTarget = _view === 'space' && !_space();
    _entryLoading = force || unknownTarget || !_loaded || !!_loadError || Date.now() - _dataLoadedAt >= _SPACE_REFRESH_MS;
    _reRender();
    // Templates are a secondary section; capability catalogs are only read
    // when a configuration surface (or artifact author labels) needs them.
    if (_view === 'center') void _loadCatalog('templates');
    const promise = (async () => {
      try { await warmWorkspace({ force: force || unknownTarget }); }
      catch (_) { _loadError = _t('ws.refresh_failed', '刷新失败，已保留最近的数据。'); }
      if (!_workspaceActive || revision !== _entryRevision) return;
      _entryLoading = false;
      if (_view === 'space' && _space()) {
        // Starts loading before rendering the first empty detail frame.
        void _loadSpaceDetail(_detailSpaceId);
      }
      _reRender();
    })();
    _entryRequest = { revision, promise };
    try { await promise; }
    finally { if (_entryRequest?.promise === promise) _entryRequest = null; }
  }

  function _go(view, opts) {
    _cancelSpaceConversationRequest();
    _entryRevision++;
    _entryLoading = false;
    _view = view;
    _pendingSpaceTabFocus = null;
    if (opts && opts.spaceId) _selectSpace(opts.spaceId);
    if (opts && opts.tab) _spaceTab = opts.tab;
    _configOpen = false;
    _createOpen = false;
    _abilityOpen = false;
    if (view === 'space' && _detailSpaceId) void _loadSpaceDetail(_detailSpaceId);
    else {
      _detailRevision++;
      _detailLoadedFor = null;
      _detailPending = {};
      void _loadCatalog('templates');
    }
    _reRender();
  }

  function _loadingHtml(detail = false) {
    return `<div class="${detail ? 'ws-detail-loading' : 'ws-loading'}" role="status"${detail ? ' data-ws-detail-loading' : ''}>${escapeHtml(_t('ws.loading', '加载中…'))}</div>`;
  }

  function _retryState(action, title) {
    return window.uiEmptyState({ kind: 'actionable', title,
      action: { label: _t('ws.retry', '重试'), role: 'secondary', attrs: { 'data-ws': action } } });
  }

  function _catalogStatus(kind) {
    const states = kind === 'configuration' ? Object.values(_catalogs) : [_catalogs[kind]];
    const failed = states.some((state) => state.error);
    return `<div data-ws-catalog="${kind}" aria-busy="${states.some((state) => !!state.request)}">${failed
      ? window.uiEmptyState({ kind: 'actionable', title: _t('ws.catalog_load_failed', '目录加载失败，请重试。'),
          action: { label: _t('ws.retry', '重试'), role: 'secondary', attrs: { 'data-ws': 'retry-catalog', 'data-catalog': kind } } })
      : _loadingHtml(true)}</div>`;
  }

  function _refreshNotice() {
    // Keep the status row's height stable across refreshes: no content jump.
    if (!_loadError && !_entryLoading) return '<div class="ws-refresh-notice" aria-hidden="true"></div>';
    const retry = _loadError && !_entryLoading ? window.uiButton({ label: _t('ws.retry', '重试'),
      size: 'sm', attrs: { 'data-ws': 'retry-load' } }) : '';
    return `<div class="ws-refresh-notice" role="status"><span>${escapeHtml(_entryLoading
      ? _t('ws.refreshing', '正在刷新…') : _loadError)}</span>${retry}</div>`;
  }

  // Loading / error / unavailable states keep the shared page header so the
  // shell controls (search) stay in place (specs/008 D12).
  function _statusPageHeader() {
    return typeof window.uiPageHeader === 'function'
      ? window.uiPageHeader({ title: _t('ws.center_title', '工作空间') })
      : '';
  }

  function _render() {
    if (!_loaded) return _entryLoading ? `${_statusPageHeader()}${_loadingHtml()}` : _renderLoadError();
    if (_view === 'space') return _renderSpace();
    return _renderCenter();
  }

  function _renderLoadError() {
    return `${_statusPageHeader()}<div class="ws-view ws-recovery-page">${_retryState('retry-load', _t('ws.load_error', '加载失败'))}</div>`;
  }

  // ── 空间中心 ──────────────────────────────────────────────────────────────

  // 一级页面 header 统一走 uiPageHeader()（页面骨架规格）：标题 + 单一操作。
  // 新建空间的 data-ws 属性保留，_bind() 仍按它挂点击。
  function _renderCenterPageHeader() {
    const createLabel = _t('ws.new_space', '新建空间');
    if (typeof window.uiPageHeader !== 'function') throw new Error('workspace requires uiPageHeader');
    return window.uiPageHeader({
      title: _t('ws.center_title', '工作空间'),
      actions: [{ label: createLabel, icon: 'plus', attrs: { 'data-ws': 'create-space' } }],
    });
  }

  function _renderCenter() {
    const spaces = _spaces.filter((s) => !_centerSearch
      || `${_spaceDisplayName(s)} ${s.sustained_outcome || ''} ${s.template_names || ''} ${s.last_conversation_title || ''}`.toLowerCase().includes(_centerSearch.toLowerCase()));
    // 排序：最近使用（last_conversation_at/updated_at 降序）| 按名称（zh 词典序）
    const sorted = [...spaces].sort(_centerSort === 'name'
      ? (a, b) => _spaceDisplayName(a).localeCompare(
        _spaceDisplayName(b),
        typeof getLang === 'function' && getLang() === 'en' ? 'en' : 'zh',
      ) || String(a.space_id).localeCompare(String(b.space_id))
      : (a, b) => String(b.last_conversation_at || b.updated_at || '').localeCompare(String(a.last_conversation_at || a.updated_at || '')));
    const spacesContent = sorted.length
      ? `<div class="ws-space-grid ui-resource-grid">${sorted.map(_spaceCardHtml).join('')}</div>`
      : window.uiEmptyState(_spaces.length ? {
          kind: 'actionable',
          title: _t('ws.no_matching_spaces', '没有匹配的空间'),
          hint: _t('ws.no_matching_spaces_hint', '调整搜索关键词后再试。'),
          action: { label: _t('ws.clear_search', '清除搜索'), role: 'secondary', attrs: { 'data-ws': 'clear-center-search' } },
        } : {
          kind: 'actionable',
          title: _t('ws.no_spaces_title', '还没有工作空间'),
          hint: _t('ws.no_spaces_hint', '点击新建空间，或从下方模板开始。'),
          action: { label: _t('ws.new_space', '新建空间'), attrs: { 'data-ws': 'create-space' } },
        });

    return `
    <div class="ws-view">
      <div class="ws-center-header">${_renderCenterPageHeader()}</div>
      ${_refreshNotice()}
      <div class="ws-center">
      <section class="ws-section">
        <div class="ws-section-head">
          <div class="ws-section-title"><h2>${_t('ws.my_spaces', '我的空间')} <span>· ${_spaces.length}</span></h2></div>
          <div class="ws-center-tools">
            <label class="ws-search">
              <span>${_icon('search', 'ui-icon')}</span>
              ${_formInput({
                id: 'ws-center-search',
                type: 'search',
                value: _centerSearch,
                placeholder: _t('ws.search_spaces', '搜索已创建的空间'),
                attrs: { 'data-ws': 'center-search', autocomplete: 'off', 'aria-label': _t('ws.search_spaces', '搜索已创建的空间') },
              })}
            </label>
            <div class="ws-sort">${_formSelect({
              id: 'ws-center-sort',
              ariaLabel: _t('ws.sort_title', '空间排序'),
              value: _centerSort,
              options: [
                { value: 'recent', label: _t('ws.sort_recent', '最近使用') },
                { value: 'name', label: _t('ws.sort_name', '按名称') },
              ],
            })}</div>
          </div>
        </div>
        ${spacesContent}
      </section>

      <section class="ws-section ws-template-section">
        <div class="ws-section-head">
          <div class="ws-section-title"><h2>${_t('ws.from_template', '从模板创建')}</h2></div>
        </div>
        ${_catalogs.templates.error || !_catalogs.templates.loaded ? _catalogStatus('templates') : ''}
        ${_catalogs.templates.loaded ? (() => {
          // 角色模板不再单列分组（S5 FR-003）：只作为能力配置里「角色」的可选资源。
          const hubCards = _hubTemplates.hidden || _hubTemplates.signedOut ? [] : _hubTemplates.items;
          const cards = [..._scenarios.map(_sceneCardHtml), ...hubCards.map(_hubTemplateCardHtml)];
          return `${cards.length
            ? `<div class="ws-create-group-label">${_t('ws.scenes_group', '场景')}</div>
               <div class="ws-template-grid ws-scene-grid ui-resource-grid">${cards.join('')}</div>`
            : window.uiEmptyState({ kind: 'quiet', title: _t('ws.no_templates', '暂无可用空间模板。') })}
          ${_hubTemplatesNoteHtml()}`;
        })() : ''}
      </section>
      </div>
    </div>`;
  }

  function _spaceCardHtml(s) {
    const displayName = _spaceDisplayName(s);
    const typeLabel = _spaceTypeLabel(s.space_type);
    // The role row already includes the primary template; do not repeat it as a description.
    const desc = s.sustained_outcome || (!s.template_names ? s.template_name : '') || '';
    const invalid = s.invalid_count || 0;
    const metaRows = [
      typeLabel ? { k: _t('ws.meta_type', '类型'), v: typeLabel } : null,
      s.template_names ? { k: _t('ws.meta_template', '角色模板'), v: s.template_names } : null,
      { k: _t('ws.meta_skills', 'Skill'), v: _t('ws.item_count', '{count} 项', { count: s.skill_count || 0 }) },
      { k: _t('ws.meta_agents', 'Agent'), v: _t('ws.agent_item_count', '{count} 个', { count: s.agent_count || 0 }) },
      invalid ? { k: _t('ws.meta_invalid', '不可用引用'), v: _t('ws.item_count', '{count} 项', { count: invalid }) } : null,
    ].filter(Boolean);
    return `
    <article class="ws-space-card ui-resource-card" data-ws="open-space" data-space="${escapeHtml(s.space_id)}">
      <div class="ws-card-top">
        <div class="ws-space-name">
          <div class="ws-space-icon ${_spaceTone(s.space_type)}">${_icon(_spaceIconName(s.space_type), 'ui-icon')}</div>
          <div><h3>${escapeHtml(displayName)}</h3><small>${escapeHtml(_relTime(s.updated_at))}</small></div>
        </div>
        ${window.uiIconButton({ label: _t('ws.more_actions_for', '{name}的更多操作', { name: displayName }), icon: 'more-horizontal', className: 'ws-more', attrs: { 'data-ws': 'space-more', 'data-space': s.space_id } })}
        <div class="ws-more-menu" hidden>
          ${metaRows.map((r) => `<div class="ws-more-row"><span>${escapeHtml(r.k)}</span><strong>${escapeHtml(r.v)}</strong></div>`).join('')}
          <div class="ws-more-actions">
            ${window.uiButton({ label: _t('ws.rename_space', '重命名'), role: 'ghost', size: 'sm', className: 'ws-more-action', attrs: { 'data-ws': 'rename-space', 'data-space': s.space_id } })}
            ${window.uiButton({ label: _t('ws.delete_space', '删除空间'), role: 'danger', size: 'sm', className: 'ws-more-danger', attrs: { 'data-ws': 'delete-space', 'data-space': s.space_id } })}
          </div>
        </div>
      </div>
      ${desc ? `<p class="ws-desc">${escapeHtml(desc)}</p>` : ''}
      ${s.template_names ? `<p class="ws-space-roles">${escapeHtml(s.template_names)}</p>` : ''}
      <div class="ws-recent">
        <div><small>${_t('ws.recent_task', '最近')}</small><strong title="${escapeHtml(s.last_conversation_title || '')}">${escapeHtml(s.last_conversation_title || _t('ws.no_recent_task', '暂无最近任务'))}</strong></div>
        ${window.uiButton({ label: _t('ws.enter_space', '继续工作'), role: 'ghost', size: 'sm', iconEnd: 'chevron-right', className: 'ws-card-action', attrs: { 'data-ws': 'continue', 'data-space': s.space_id } })}
      </div>
    </article>`;
  }

  // S5 FR-003 起「从模板创建」不再单列角色模板分组（依赖产品确认 P11-A）；保留此卡片以便产品选 B 时恢复。
  function _templateCardHtml(t) {
    const skillN = (t.bundle && t.bundle.skillIds ? t.bundle.skillIds.length : 0);
    const agentN = (t.bundle && t.bundle.agentIds ? t.bundle.agentIds.length : 0);
    return `
    <article class="ws-template-card" data-ws="create-from-tpl" data-tpl="${escapeHtml(t.templateId)}">
      <div class="ws-template-mark">${_icon('users', 'ui-icon')}</div>
      <h3>${escapeHtml(t.name)}</h3>
      <p>${escapeHtml(t.description || '')}</p>
      <div class="ws-template-bottom">
        <span>${escapeHtml(_t('ws.template_counts', '{skills} 个 Skill · {agents} 个 Agent', { skills: skillN, agents: agentN }))}</span>
        ${window.uiButton({ label: _t('ws.use_template', '用此模板创建'), role: 'ghost', size: 'sm', iconEnd: 'chevron-right', className: 'ws-card-action', attrs: { 'data-ws': 'use-tpl', 'data-tpl': t.templateId } })}
      </div>
    </article>`;
  }

  /** 场景建议角色组合标签（如「学生 + 学者」）。 */
  function _sceneTplLabel(sc) {
    const names = [];
    if (sc.suggestedPrimaryTemplateId) {
      const tpl = _templates.find((t) => t.templateId === sc.suggestedPrimaryTemplateId);
      if (tpl) names.push(tpl.name);
    }
    for (const sid of sc.suggestedSecondaryTemplateIds || []) {
      const tpl = _templates.find((t) => t.templateId === sid);
      if (tpl) names.push(tpl.name);
    }
    return names.join(' + ');
  }

  /** 场景卡（教育/写作/职场/自定义）：点卡 → 预填主+副角色模板进新建弹窗。 */
  function _sceneCardHtml(sc) {
    const tplLabel = _sceneTplLabel(sc);
    return `
    <article class="ws-template-card ws-scene-card" data-ws="create-from-scene" data-scene="${escapeHtml(sc.scenarioId)}">
      <div class="ws-template-mark">${_icon(_scenarioIconName(sc.scenarioId), 'ui-icon')}</div>
      <h3>${escapeHtml(sc.name)}</h3>
      <p>${escapeHtml(sc.description || '')}</p>
      <div class="ws-template-bottom">
        <span>${tplLabel ? `${escapeHtml(tplLabel)} · ` : ''}${_t('ws.scene_tag', '场景')}</span>
        ${window.uiButton({ label: _t('ws.use_scene', '用此场景创建'), role: 'ghost', size: 'sm', iconEnd: 'chevron-right', className: 'ws-card-action', attrs: { 'data-ws': 'use-scene', 'data-scene': sc.scenarioId } })}
      </div>
    </article>`;
  }

  // ── S5：Hub 空间模板 ──────────────────────────────────────────────────────

  function _loadHubTemplates({ force = false } = {}) {
    if (_hubTemplatesRequest && !force) return _hubTemplatesRequest;
    const request = (async () => {
      const res = await _invoke('templates.catalog.list', { type: 'workspace' });
      if (request !== _hubTemplatesRequest) return;
      _hubTemplates = res.error
        ? { loaded: true, items: [], signedOut: false, hidden: false, fromCache: false, error: 'server_error' }
        : {
          loaded: true,
          items: Array.isArray(res.items) ? res.items : [],
          signedOut: !!res.signed_out,
          hidden: !!res.hidden,
          fromCache: !!res.from_cache,
          error: res.ok === false ? (res.error || 'server_error') : null,
        };
    })().finally(() => {
      if (_hubTemplatesRequest === request) { _hubTemplatesRequest = null; _reRender(); }
    });
    _hubTemplatesRequest = request;
    return request;
  }

  /** 模板目录的错误码 → 提示文案（contracts/client-hub-templates.md §3）。 */
  function _hubErrorText(code) {
    switch (code) {
      case 'signed_out': return _t('ws.hub_login_hint', '登录后查看更多平台模板；内置场景照常可用。');
      case 'offline': return _t('ws.hub_offline', '网络不可用，暂时无法获取平台模板。');
      case 'forbidden': return _t('ws.hub_forbidden', '没有权限获取平台模板。');
      case 'not_found':
      case 'disabled': return _t('ws.hub_tpl_gone', '该模板已下架。');
      case 'invalid_template': return _t('ws.hub_tpl_invalid', '当前客户端无法使用这个模板，请更新客户端。');
      default: return _t('ws.hub_unavailable', '暂时无法获取平台模板。');
    }
  }

  function _hubTemplatesNoteHtml() {
    const h = _hubTemplates;
    if (!h.loaded || h.hidden) return '';
    let text = '';
    if (h.signedOut) text = _hubErrorText('signed_out');
    else if (h.error && h.fromCache) text = _t('ws.hub_cached', '{reason} 下面是上次获取到的平台模板。', { reason: _hubErrorText(h.error) });
    else if (h.error) text = _hubErrorText(h.error);
    return text ? `<p class="ws-hub-note" data-ws-hub-note="${escapeHtml(h.signedOut ? 'signed_out' : h.error || '')}">${escapeHtml(text)}</p>` : '';
  }

  function _hubTemplateCardHtml(tpl) {
    const blocked = tpl.creatable === false;
    return `
    <article class="ws-template-card ws-scene-card${blocked ? ' is-blocked' : ''}" data-ws="create-from-hub" data-hub-tpl="${escapeHtml(tpl.template_id)}">
      <div class="ws-template-mark">${_icon('sparkles', 'ui-icon')}</div>
      <h3>${escapeHtml(tpl.name)}</h3>
      <p>${escapeHtml(tpl.summary || '')}</p>
      <div class="ws-template-bottom">
        <span>${escapeHtml(blocked
          ? (tpl.blocked_reason === 'disabled' ? _t('ws.hub_tpl_gone', '该模板已下架。') : _t('ws.hub_tpl_needs_update', '需要更新客户端'))
          : _t('ws.scene_tag', '场景'))}</span>
        ${window.uiButton({ label: _t('ws.use_scene', '用此场景创建'), role: 'ghost', size: 'sm', iconEnd: 'chevron-right', className: 'ws-card-action', disabled: blocked, attrs: { 'data-ws': 'use-hub-tpl', 'data-hub-tpl': tpl.template_id } })}
      </div>
    </article>`;
  }

  /** Hub 的 `{{id}}` 占位在正文里显示为【标签】，用户直接在指令里改（评审会 10-26 定）。 */
  function _hubFillLabel(tpl, id) {
    const f = (tpl.fill_ins || []).find((x) => x.id === id);
    if (!f) return id;
    const lang = typeof getLang === 'function' ? getLang() : 'zh';
    return (lang.startsWith('en') && f.label_en) || f.label_zh || id;
  }

  function _hubDisplayText(tpl, value) {
    return String(value || '').replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (_, id) => `【${_hubFillLabel(tpl, id)}】`);
  }

  function _hubRemainingFills() {
    if (!_createHub) return [];
    const text = `${String(_createName || '')}\n${String(_createInstruction || '')}`;
    return (_createHub.template.fill_ins || [])
      .map((f) => _hubFillLabel(_createHub.template, f.id))
      .filter((label, i, arr) => arr.indexOf(label) === i && text.includes(`【${label}】`));
  }

  function _hubFillHintInner() {
    const left = _hubRemainingFills();
    const risk = (_createHub && _createHub.risk) || [];
    const parts = [];
    if (left.length) {
      parts.push(`<span>${escapeHtml(_t('ws.hub_fill_left', '还有 {count} 处待补充：', { count: left.length }))}${left.map((label) => window.uiButton({ label, role: 'ghost', size: 'sm', className: 'ws-fill-link', attrs: { 'data-ws': 'locate-fill', 'data-fill': label } })).join('、')}<small>${escapeHtml(_t('ws.hub_fill_note', '点名称定位；可先创建，进入空间后继续补充'))}</small></span>`);
    }
    if (risk.length) {
      parts.push(`<span class="ws-hub-risk">${escapeHtml(_t('ws.hub_risk', '模板里有 {count} 处内容需要留意，请确认后再创建：', { count: risk.length }))}${risk.slice(0, 3).map((r) => `<q>${escapeHtml(r.text)}</q>`).join('')}</span>`);
    }
    return parts.join('');
  }

  function _hubChipTag(kind, id) {
    if (!_createHub) return '';
    const key = `${kind === 'task' ? 'agent' : kind === 'role' ? 'role_template' : 'skill'}:${id}`;
    if (_createHub.missing.has(key)) return `<small class="ws-chip-state">${escapeHtml(_t('ws.not_installed', '未安装'))}</small>`;
    if (_createHub.unavailable.has(key)) return `<small class="ws-chip-state is-bad">${escapeHtml(_t('ws.unavailable', '暂不可用'))}</small>`;
    return '';
  }

  /** 模板引用里仍留在已选能力中的那些（用户在「调整」里删掉的不再检查，P8-A）。 */
  function _hubRefsForPicks() {
    if (!_createHub) return { role: [], agents: [], skills: [], all: [] };
    const tpl = _createHub.template;
    const roles = _abilityPicks.role || [];
    const tasks = _abilityPicks.task || [];
    const skills = _abilityPicks.skill || [];
    const role = (tpl.role_templates || []).filter((r) => r.kind !== 'role_template' || roles.includes(r.id));
    const agents = (tpl.extra_agents || []).filter((r) => tasks.includes(r.id));
    // 客户端不认识的引用（kind 不是 agent / skill）始终保留，让解析报 unknown，不悄悄丢掉。
    const skillRefs = (tpl.extra_skills || []).filter((r) => r.kind !== 'skill' || skills.includes(r.id));
    return { role, agents, skills: skillRefs, all: [...role, ...agents, ...skillRefs] };
  }

  async function _refreshHubResolution() {
    const ctx = _createHub;
    if (!ctx) return null;
    const res = await _invoke('templates.refs.resolve', {
      refs: _hubRefsForPicks().all,
      connector_types: ctx.template.connector_types || [],
    });
    if (ctx !== _createHub || res.error || !Array.isArray(res.items)) return null;
    const key = (r) => `${r.ref.kind}:${r.ref.id}`;
    ctx.missing = new Set(res.items.filter((r) => r.state === 'needs_fetch').map(key));
    ctx.unavailable = new Map(res.items.filter((r) => r.state !== 'ready' && r.state !== 'needs_fetch').map((r) => [key(r), r.state]));
    _reRender();
    return { items: res.items, connectors: Array.isArray(res.connectors) ? res.connectors : [] };
  }

  function _newRequestId() {
    const rand = Math.random().toString(36).slice(2, 10);
    return `ws_${Date.now().toString(36)}_${rand}`;
  }

  async function _openCreateFromHub(templateId) {
    const summary = _hubTemplates.items.find((x) => x.template_id === templateId);
    if (summary && summary.creatable === false) {
      _stub(summary.blocked_reason === 'disabled'
        ? _t('ws.hub_tpl_gone', '该模板已下架。')
        : _t('ws.hub_tpl_client_too_old', '这个模板需要更新的客户端，请先更新 CogSeed。'));
      return;
    }
    const res = await _invoke('templates.catalog.detail', { type: 'workspace', template_id: templateId });
    if (res.error || res.ok === false || !res.template) {
      const code = res.ok === false ? res.error : 'server_error';
      _stub(_hubErrorText(code));
      if (code === 'not_found' || code === 'disabled') void _loadHubTemplates({ force: true });
      return;
    }
    if (res.creatable === false) {
      if (res.blocked_reason === 'disabled') {
        _stub(_t('ws.hub_tpl_gone', '该模板已下架。'));
        void _loadHubTemplates({ force: true });
      } else {
        _stub(res.blocked_reason === 'client_too_old'
          ? _t('ws.hub_tpl_client_too_old', '这个模板需要更新的客户端，请先更新 CogSeed。')
          : _hubErrorText('invalid_template'));
      }
      return;
    }
    const tpl = res.template;
    const body = _hubDisplayText(tpl, [tpl.goal, tpl.instructions].filter(Boolean).join('\n\n'));
    _createTemplate = null;
    _createScenario = null;
    _createHub = { template: tpl, risk: Array.isArray(res.risk) ? res.risk : [], requestId: _newRequestId(), missing: new Set(), unavailable: new Map() };
    // 预填名称用 suggested_name（映射层已把 {{id}} 转成【…】）；tpl.name 是模板名，只进来源记录。
    _createName = _hubDisplayText(tpl, tpl.suggested_name || tpl.name || '');
    _createInstruction = body;
    _createProjectDir = null;
    _abilityPicks = {
      role: (tpl.role_templates || []).filter((r) => r.kind === 'role_template').map((r) => r.id).slice(0, 3),
      task: (tpl.extra_agents || []).map((r) => r.id),
      skill: (tpl.extra_skills || []).filter((r) => r.kind === 'skill').map((r) => r.id),
    };
    _createOpen = true;
    _abilityOpen = false;
    _createAgentOpen = false;
    _createAgentTouched = false;
    _ensureConfigurationCatalogs();
    _reRender();
    void _refreshHubResolution();
  }

  /** Hub 模板的创建：严格解析 → 不可用的让用户选 → 缺的一键安装 → 主进程一次建好（FR-020/021/062）。 */
  async function _createSpaceFromHub() {
    const ctx = _createHub;
    const tpl = ctx.template;
    const name = String(_createName || '').trim();
    if (!name) { _stub(_t('ws.name_required', '请填写空间名称')); return; }
    if (!window.TemplateInstall) { _stub(_hubErrorText('server_error')); return; }
    const resolution = await _refreshHubResolution();
    if (!resolution) { _stub(_hubErrorText('server_error')); return; }
    const { items, connectors } = resolution;
    if (connectors.some((connector) => connector.state !== 'ready')) {
      _stub(_t('ws.hub_connector_needed', '模板需要的连接器还没连接，请先去连接或重新授权。'));
      return;
    }
    const { toInstall, unavailable } = window.TemplateInstall.splitResolution(items);
    if (unavailable.length) {
      const choice = await window.TemplateInstall.confirmDropUnavailable(unavailable, { what: _t('ws.what_space', '空间') });
      if (choice !== 'drop') return;
      // 去掉不可用的项：展开出来的（角色模板附带 / Agent 依赖）去掉其来源引用本身。
      const drop = new Set(unavailable.map((u) => (u.via ? u.via.id : u.ref.id)));
      _abilityPicks = {
        role: (_abilityPicks.role || []).filter((id) => !drop.has(id)),
        task: (_abilityPicks.task || []).filter((id) => !drop.has(id)),
        skill: (_abilityPicks.skill || []).filter((id) => !drop.has(id)),
      };
      ctx.template = {
        ...tpl,
        role_templates: (tpl.role_templates || []).filter((r) => !drop.has(r.id)),
        extra_agents: (tpl.extra_agents || []).filter((r) => !drop.has(r.id)),
        extra_skills: (tpl.extra_skills || []).filter((r) => !drop.has(r.id)),
      };
      _reRender();
    }
    const doCreate = async () => {
      const refs = _hubRefsForPicks();
      const templateIds = new Set(refs.all.map((r) => r.id));
      let name0 = name;
      for (let i = 0; i < 50; i++) {
        const res = await _invoke('spaces.createFromTemplate', {
          request_id: ctx.requestId,
          template: { template_id: tpl.template_id, name: _hubDisplayText(tpl, tpl.name), version: tpl.version, project_dir: tpl.project_dir },
          name: name0,
          instructions: String(_createInstruction || '').trim(),
          ...(_createProjectDir ? { project_dir: _createProjectDir } : {}),
          ...(_createBaseAgents && _createBaseAgents.length ? { base_agents: _createBaseAgents } : {}),
          role_templates: refs.role,
          extra_agents: refs.agents,
          extra_skills: refs.skills,
        });
        if (res.ok && res.space) {
          // 用户自己在「调整」里加的本机能力不属于模板引用，沿用普通新建的绑定方式；
          // 角色模板自带的能力由后端按模板派生，不写进 extra（与 _createSpace 一致）。
          const roleTmpls = _templates.filter((t) => (_abilityPicks.role || []).includes(t.templateId));
          const bundled = new Set(roleTmpls.flatMap((t) => (t.bundle ? [...t.bundle.skillIds, ...t.bundle.agentIds] : [])));
          const manual = (ids) => (ids || []).filter((x) => !templateIds.has(x) && !bundled.has(x));
          for (const id of manual(_abilityPicks.skill)) await _invoke('spaces.resources.add', { spaceId: res.space.space_id, kind: 'skill', id });
          for (const id of manual(_abilityPicks.task)) await _invoke('spaces.resources.add', { spaceId: res.space.space_id, kind: 'agent', id });
          await _finishCreate(res.space);
          return true;
        }
        if (res.code === 'name_dup') { name0 = `${name} ${i + 2}`; continue; }
        const projectDirError = _projectDirErrorMessage(res.code);
        if (projectDirError) { _stub(projectDirError); return false; }
        if (res.code === 'refs_not_ready') { _stub(_t('ws.hub_refs_not_ready', '还有能力没有准备好：{items}', { items: (res.items || []).map((x) => x.ref && x.ref.id).join('、') })); return false; }
        _stub(_t('ws.create_failed', '创建空间失败：{reason}', { reason: res.code || res.error || _t('ws.unknown_error', '未知错误') }));
        return false;
      }
      _stub(_t('ws.duplicate_retry_exhausted', '创建空间失败：多次重名'));
      return false;
    };
    if (toInstall.length) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        // 需要下载依赖但已经断网：直接说清楚要联网，不进安装框。
        _stub(_t('ws.need_online', '这一步要下载缺少的智能体或技能，请先联网。'));
        return;
      }
      await window.TemplateInstall.installAndCreate({ toInstall, what: _t('ws.what_space', '空间'), onCreate: doCreate });
      if (_createHub === ctx) void _refreshHubResolution();
    } else {
      await doCreate();
    }
  }

  async function _finishCreate(space) {
    _createProjectDir = null;
    _createOpen = false;
    _abilityOpen = false;
    _createAgentOpen = false;
    _createHub = null;
    await _loadData();
    // 新空间进侧栏缓存（否则该空间建了会话后侧栏组名显示不了）
    if (typeof window.invalidateSidebarSpaces === 'function') window.invalidateSidebarSpaces();
    _go('space', { spaceId: space.space_id });
  }

  async function _loadSpaceOrigin(spaceId) {
    if (!spaceId || _spaceOrigins.has(spaceId)) return;
    _spaceOrigins.set(spaceId, null);
    const res = await _invoke('spaces.get', { spaceId });
    if (!res.error && res.origin) { _spaceOrigins.set(spaceId, res.origin); _reRender(); }
  }

  // ── 空间详情 ──────────────────────────────────────────────────────────────

  function _renderSpace() {
    const sp = _space();
    if (!sp) {
      if (_entryLoading) return `${_statusPageHeader()}${_loadingHtml()}`;
      if (_loadError) return _renderLoadError();
      return `${_statusPageHeader()}<div class="ws-view ws-recovery-page" data-ws-space-unavailable>${window.uiEmptyState({
        kind: 'actionable', title: _t('ws.space_unavailable', '该工作空间已删除或不可用'),
        hint: _t('ws.space_unavailable_hint', '请返回空间中心选择其他空间。'),
        action: { label: _t('ws.back_to_center', '返回空间中心'), role: 'secondary', attrs: { 'data-ws': 'back-to-center' } },
      })}</div>`;
    }
    const tabMeta = { tasks: { label: _t('ws.tab_tasks', '会话'), count: _sessions.length },
      artifacts: { label: _t('ws.tab_artifacts', '产物'), count: _artifacts.length },
      assets: { label: _t('ws.tab_assets', '资产'), count: _assets.length } };

    return `
    <div class="ws-view ws-space-page ${_configOpen ? 'ws-config-open' : ''}">
      <div class="ws-space-main">
        ${_refreshNotice()}
        <header class="ws-space-head">
          <div class="ws-space-head-row">
            <div class="ws-space-titlebar">
              ${typeof window.uiShellHeaderSlot === 'function' ? window.uiShellHeaderSlot() : ''}
              ${window.uiIconButton({ label: _t('ws.back_to_center', '返回空间中心'), icon: 'chevron-left', className: 'ws-back', attrs: { 'data-ws': 'back-to-center' } })}
              <h1>${escapeHtml(_spaceDisplayName(sp))}</h1>
            </div>
            <div class="ws-space-head-actions">
              ${window.uiButton({ label: _t('ws.space_settings', '空间设置'), size: 'sm', attrs: { 'data-ws': 'space-settings' } })}
              ${window.uiButton({ label: _t('ws.new_task', '新建会话'), role: 'primary', size: 'sm', icon: 'plus', attrs: { 'data-ws': 'new-task' } })}
            </div>
          </div>
          <nav class="ws-space-tabs" role="tablist" aria-orientation="horizontal" aria-label="${escapeHtml(_spaceDisplayName(sp))}">
            ${Object.keys(tabMeta).map((k) => `
              <button type="button" id="ws-space-tab-${k}" class="${_spaceTab === k ? 'active' : ''}" role="tab" aria-controls="ws-space-panel" aria-selected="${_spaceTab === k ? 'true' : 'false'}" tabindex="${_spaceTab === k ? '0' : '-1'}" data-ws="space-tab" data-tab="${k}">
                ${tabMeta[k].label}<span>${tabMeta[k].count}</span>
              </button>`).join('')}
          </nav>
        </header>
        <div id="ws-space-panel" class="ws-space-pane ${_spaceTab === 'artifacts' ? 'ws-space-pane--artifacts' : ''}" role="tabpanel" aria-labelledby="ws-space-tab-${_spaceTab}">
          ${_renderSpacePane(sp)}
        </div>
      </div>
      ${_configOpen ? _renderConfigDrawer(sp) : ''}
    </div>`;
  }

  function _renderSpacePane(sp) {
    const items = _spaceTab === 'artifacts' ? _artifacts : _spaceTab === 'assets' ? _assets : _sessions;
    const pending = _detailPending[_spaceTab] || (_entryLoading && _detailLoadedFor !== sp.space_id);
    if (pending && !items.length) return _loadingHtml(true);
    const error = _detailErrors[_spaceTab];
    const retry = error ? _retryState('retry-detail', _t('ws.detail_load_failed', '无法刷新此空间的内容，请重试。')) : '';
    if (error && !items.length) return retry;
    const notice = pending ? `<p class="ws-refresh-notice" role="status">${escapeHtml(_t('ws.refreshing', '正在刷新…'))}</p>` : '';
    return notice + retry + (_spaceTab === 'artifacts' ? _renderArtifactsPane() : _spaceTab === 'assets' ? _renderAssetsPane() : _renderTasksPane());
  }

  function _activateSpaceTab(tab, { restoreFocus = false } = {}) {
    if (!['tasks', 'artifacts', 'assets'].includes(tab)) return;
    _spaceTab = tab;
    _pendingSpaceTabFocus = restoreFocus ? tab : null;
    if (tab === 'artifacts') void _loadCatalog('agents');
    // 产物/资产 tab：切到时强制重载（对话里新产出/新确认立即可见，避免缓存旧数据）
    if ((tab === 'artifacts' || tab === 'assets') && _detailSpaceId) {
      _detailLoadedFor = null;
      _loadSpaceDetail(_detailSpaceId).then(() => _reRender());
      return;
    }
    _reRender();
  }

  function _handleSpaceTabKey(event, current, buttons) {
    if (event.isComposing || event.keyCode === 229) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const enabled = buttons.filter((button) => !button.disabled && !button.hidden && button.getAttribute('aria-disabled') !== 'true');
    const currentIndex = enabled.indexOf(current);
    if (currentIndex < 0 || !enabled.length) return;
    event.preventDefault();
    const nextIndex = event.key === 'Home' ? 0
      : event.key === 'End' ? enabled.length - 1
        : (currentIndex + (event.key === 'ArrowLeft' ? -1 : 1) + enabled.length) % enabled.length;
    const next = enabled[nextIndex];
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    _activateSpaceTab(next.dataset.tab, { restoreFocus: true });
  }

  function _renderTasksPane() {
    const list = _sessions.length
      ? `
    <div class="ws-toolbar"><span>${escapeHtml(_t('ws.tasks_summary', '{count} 个会话 · 按最近更新时间排序', { count: _sessions.length }))}</span></div>
    <div class="ws-session-list">
      ${_sessions.map((s) => `
        <div class="ws-session-row">
          <span class="ws-session-icon">${_icon('file-text', 'ui-icon')}</span>
          <button type="button" class="ws-session-open" data-ws="open-task" data-session="${escapeHtml(s.id)}">
            <strong>${escapeHtml(s.title)}</strong>
            <small>${escapeHtml([s.desc, s.time].filter(Boolean).join(' · '))}</small>
          </button>
          ${window.uiButton({ label: _t('ws.task_unbind_btn', '移出空间'), role: 'ghost', size: 'sm', className: 'ws-task-remove', attrs: { 'data-ws': 'task-more', 'data-cid': s.id } })}
        </div>`).join('')}
    </div>`
      : window.uiEmptyState({ kind: 'actionable', title: _t('ws.tasks_empty', '该空间暂无会话。'), hint: _t('ws.tasks_empty_hint', '新建会话并选择负责助手，即可在此空间开始工作。'), action: { label: _t('ws.new_task', '新建会话'), attrs: { 'data-ws': 'new-task' } } });
    return list;
  }

  // Every space entry (including artifact reuse) creates an explicitly bound
  // assistant conversation. Membership is not ownership; never infer an owner
  // from CLI tool selections or fall back to the reserved Commander identity.
  let _spaceConversationRequest = null;
  function _cancelSpaceConversationRequest() {
    const request = _spaceConversationRequest;
    _spaceConversationRequest = null;
    request?.cancel?.();
  }
  async function _startNewTask(spaceId, reference = null) {
    if (!spaceId || _spaceConversationRequest) return;
    const revision = _entryRevision;
    const trigger = document.activeElement;
    const account = typeof currentUserId === 'undefined' ? null : currentUserId;
    const selectedId = window.getPersonalBotShellContext?.().selected?.agent_id;
    const request = { cancel: null };
    _spaceConversationRequest = request;
    const sameAccount = () => account === (typeof currentUserId === 'undefined' ? null : currentUserId);
    const current = () => _spaceConversationRequest === request && _workspaceActive
      && revision === _entryRevision && _detailSpaceId === spaceId
      && sameAccount();
    const read = async (channel, payload) => {
      const result = await _invoke(channel, payload);
      if (result.error || result.ok === false) throw new Error(result.error || _t('ws.unknown_error', '未知错误'));
      return result;
    };
    const create = async (agentId, admit = false) => {
      if (!current()) return null;
      // Re-read current scope at confirmation; the chooser is only advisory.
      const { scope } = await read('spaces.scope.resolve', { spaceId });
      if (!current()) return null;
      if (scope && !scope.agents.includes(agentId)) {
        if (!admit) return { needsAdmission: true, agentId };
        await read('spaces.resources.add', { spaceId, kind: 'agent', id: agentId });
        if (!current()) return null;
        _invalidateSpaceData();
      }
      const result = await read('personal_bot.open', { agentId, mode: 'new', spaceId });
      if (!result.conversation_id) throw new Error(_t('ws.owner_create_failed', '未能创建助手会话，请重试。'));
      const cid = result.conversation_id;
      if (!sameAccount()) return cid;
      // Accepted reference work belongs to the returned original conversation,
      // even when navigation changes while creation is in flight.
      if (reference) {
        const added = await _invoke('conversations.taskRefs.add', { cid, reference });
        if (!sameAccount()) return cid;
        if (added.error) window.uiToast?.(_t('ws.art_ref_failed', '引用失败：{reason}', { reason: added.error }), { variant: 'warning' });
      }
      _invalidateSpaceData();
      if (typeof conversations !== 'undefined' && Array.isArray(conversations)
        && !conversations.some(row => row.conversation_id === cid)) {
        conversations.unshift({ conversation_id: cid, space_id: spaceId, personal_bot_agent_id: agentId,
          agent_id: agentId, title: _t('ws.new_conversation_title', '新对话'), last_active_at: new Date().toISOString() });
      }
      if (typeof renderConversationList === 'function') renderConversationList();
      // A -> B -> A may have already loaded A without this accepted creation.
      // Refresh its own list without taking navigation back from the user.
      if (!current()) {
        if (_workspaceActive && _view === 'space' && _detailSpaceId === spaceId) {
          _detailLoadedFor = null;
          void _loadSpaceDetail(spaceId);
        }
        return cid;
      }
      _artDrawerId = null;
      _revokeArtPreviewBlob();
      _detailLoadedFor = null;
      return cid;
    };
    let bots = [];
    try {
      document.querySelectorAll('[data-ws="new-task"]').forEach(button => { button.disabled = true; button.setAttribute('aria-busy', 'true'); });
      const [catalog, scopeResult] = await Promise.all([
        read('personal_bot.list_bots'), read('spaces.scope.resolve', { spaceId }),
      ]);
      if (!current()) return;
      bots = (catalog.bots || []).filter(bot => bot.enabled && bot.agent_id !== 'commander');
      const inherited = bots.find(bot => bot.agent_id === selectedId);
      let cid = null;
      if (inherited && (!scopeResult.scope || scopeResult.scope.agents.includes(inherited.agent_id))) {
        cid = await create(inherited.agent_id);
      }
      if (typeof cid !== 'string' && current()) {
        let admissionId = cid?.needsAdmission ? cid.agentId : '';
        const title = _t('ws.owner_choose_title', '选择负责的助手');
        let closed = false;
        let submitting = false;
        const ownerForm = value => window.uiForm({ ariaLabel: _t('ws.owner_choose_title', '选择负责的助手'), fields: [
            window.uiField({ id: 'ws-conversation-owner', label: _t('ws.owner_choose_title', '选择负责的助手'), required: true, showRequirement: false,
              hint: admissionId ? _t('ws.owner_admit_message', '将「{name}」加入此空间可用助手，并由它负责新会话的协调与交付？现有资源保留。', { name: bots.find(bot => bot.agent_id === admissionId)?.name || admissionId }) : _t('ws.owner_choose_hint', '此助手负责本会话的执行、协作安排与最终交付。空间可以有不同助手的会话。'),
              control: { kind: 'select', native: true, className: 'form-input ui-control', value,
                options: [{ value: '', label: _t('ws.owner_placeholder', '请选择助手') }, ...bots.map(bot => ({ value: bot.agent_id, label: bot.name }))] } }),
            !bots.length ? window.uiEmptyState({ kind: 'actionable', title: _t('ws.owner_empty', '暂无可用助手，请先添加或启用助手。'),
              action: { label: _t('ws.owner_manage', '管理助手'), attrs: { 'data-ws-owner-manage': '' } } }) : '',
          ] });
        // The shared modal captures this live trigger for focus return. Loading
        // must not leave it disabled when the chooser opens.
        document.querySelectorAll('[data-ws="new-task"]').forEach(button => { button.disabled = false; button.removeAttribute('aria-busy'); });
        trigger?.focus?.();
        const modal = window.uiFormModal({
          title, size: 'sm', closeLabel: _t('ws.close', '关闭'), cancelLabel: _t('ws.cancel', '取消'),
          submitLabel: _t('ws.new_task', '新建会话'), busyLabel: _t('ws.owner_creating', '正在新建…'),
          initialFocus: '#ws-conversation-owner',
          bodyHtml: ownerForm(inherited?.agent_id || ''),
          async onSubmit(event) {
            if (closed || submitting) return;
            if (!current()) { modal.close(null); return; }
            const agentId = event.currentTarget.querySelector('#ws-conversation-owner')?.value;
            if (!bots.some(bot => bot.agent_id === agentId)) { modal.setFeedback(_t('ws.owner_placeholder', '请选择助手')); return; }
            submitting = true;
            modal.setBusy(true);
            modal.setFeedback('');
            try {
              const created = await create(agentId, admissionId === agentId);
              if (!closed && current() && created?.needsAdmission) {
                admissionId = agentId;
                refresh(agentId);
              } else if (!closed && typeof created === 'string') modal.close(created);
            } catch (error) {
              if (!closed && current()) modal.setFeedback(_t('ws.task_create_failed', '新建会话失败：{reason}', { reason: error.message }));
            } finally { submitting = false; if (!closed) modal.setBusy(false); }
          },
        });
        const bind = () => {
          modal.dialog.querySelector('#ws-conversation-owner')?.addEventListener('change', () => {
            admissionId = '';
            refresh();
          });
          modal.dialog.querySelector('[data-ws-owner-manage]')?.addEventListener('click', () => {
            if (!current()) { modal.close(null); return; }
            modal.close(null);
            window.openPersonalAssistantCreator?.();
          });
        };
        const refresh = (value = modal.dialog.querySelector('#ws-conversation-owner')?.value || '') => {
          if (closed) return;
          modal.update({ title: _t('ws.owner_choose_title', '选择负责的助手'),
            closeLabel: _t('ws.close', '关闭'), cancelLabel: _t('ws.cancel', '取消'),
            submitLabel: admissionId ? _t('ws.owner_admit_confirm', '加入并新建会话') : _t('ws.new_task', '新建会话'),
            busyLabel: _t('ws.owner_creating', '正在新建…'), bodyHtml: ownerForm(value) });
          bind();
        };
        bind();
        request.cancel = () => modal.close(null);
        request.refresh = refresh;
        modal.then(() => { closed = true; });
        const receipt = await modal;
        cid = typeof receipt?.value === 'string' ? receipt.value : null;
      }
      if (cid && current() && typeof setView === 'function') setView('conversation', cid, { skipLoad: true });
    } catch (error) {
      if (current()) window.uiToast?.(_t('ws.task_create_failed', '新建会话失败：{reason}', { reason: error.message }), { variant: 'error' });
    } finally {
      if (_spaceConversationRequest === request) _spaceConversationRequest = null;
      if (_workspaceActive && revision === _entryRevision) {
        document.querySelectorAll('[data-ws="new-task"]').forEach(button => { button.disabled = false; button.removeAttribute('aria-busy'); });
      }
    }
  }

  /** 任务行「移出空间」= 解绑会话（conversations.setSpace 传空 spaceId）。 */
  async function _unbindTaskFromSpace(cid, spaceId) {
    const res = await _invoke('conversations.setSpace', { cid, spaceId: '', project_id: null });
    if (res.error || !res.conversation) {
      _stub(_t('ws.task_unbind_failed', '移出空间失败：{reason}', { reason: res.error || _t('ws.unknown_error', '未知错误') }));
      return;
    }
    _invalidateSpaceData();
    // 同步侧栏：本地 conversations 里该会话 space_id 清掉（回「最近任务」，空间组消失）
    if (typeof conversations !== 'undefined' && Array.isArray(conversations)) {
      const idx = conversations.findIndex((c) => c && c.conversation_id === cid);
      if (idx >= 0) {
        const updated = { ...conversations[idx], ...res.conversation };
        delete updated.space_id;
        conversations[idx] = updated;
      }
    }
    if (typeof renderConversationList === 'function') renderConversationList();
    _detailLoadedFor = null; // 强制重载三 tab 数据（任务数/最近任务更新）
    await _loadSpaceDetail(spaceId);
    _reRender();
    if (typeof uiToast === 'function') uiToast(_t('ws.task_unbound', '已移出空间'), { variant: 'success' });
  }

  // ── 任务引用选择器（@ 引用空间产物与资产）──────────────────────────────────

  function _sessionTitleById(cid) {
    const s = _sessions.find((x) => x.id === cid);
    return s ? s.title : '';
  }

  function _sameRefKey(r) {
    return r && r.kind === 'asset'
      ? `asset:${r.asset_id || ''}`
      : `artifact:${r.source_cid || ''}:${r.file_name || ''}`;
  }

  function _sameRef(a, b) { return !!a && !!b && _sameRefKey(a) === _sameRefKey(b); }

  async function _openRefPicker(spaceId, targetCid) {
    _refPickerSpaceId = spaceId;
    _refPickerTargetCid = targetCid || null;
    _refSearch = '';
    if (!targetCid) _pendingRefs = _pendingRefs || []; // 新建任务：保留已选
    const [artRes, assetRes] = await Promise.all([
      _invoke('spaces.artifacts.list', { spaceId }),
      _invoke('cognition.assets.list', { spaceId }),
    ]);
    _artifactCatalog = Array.isArray(artRes.artifacts) ? artRes.artifacts : [];
    // 引用资产 = 本空间沉淀资产（cognition.assets.list，与空间资产 tab / @ 选择器同源）
    _assetCatalog = Array.isArray(assetRes.assets)
      ? assetRes.assets.map((a) => ({ asset_id: a.id, title: a.title, asset_type: a.type }))
      : [];
    if (targetCid) {
      const tRes = await _invoke('conversations.taskRefs.list', { cid: targetCid });
      _pendingRefs = Array.isArray(tRes.references) ? tRes.references : [];
      _refBeforeRefs = _pendingRefs.slice();
    }
    _refPickerOpen = true;
    _reRender();
  }

  function _toggleRef(kind, id) {
    if (kind === 'asset') {
      const idx = _pendingRefs.findIndex((r) => r.kind === 'asset' && r.asset_id === id);
      if (idx >= 0) { _pendingRefs.splice(idx, 1); }
      else {
        const it = _assetCatalog.find((a) => a.asset_id === id);
        if (it) _pendingRefs.push({ kind: 'asset', name: it.title || id, asset_id: it.asset_id, asset_type: it.asset_type || '' });
      }
    } else {
      const idx = _pendingRefs.findIndex((r) => r.kind === 'artifact' && r.file_name === id);
      if (idx >= 0) { _pendingRefs.splice(idx, 1); }
      else {
        const it = _artifactCatalog.find((a) => a.name === id);
        if (it) _pendingRefs.push({
          kind: 'artifact', name: it.name, source_cid: it.sourceSessionId,
          source_title: _sessionTitleById(it.sourceSessionId) || it.sourceSessionId,
          file_name: it.name,
          source_ts: it.time ? new Date(it.time * 1000).toISOString() : '',
        });
      }
    }
    _reRender();
  }

  async function _saveRefPicker() {
    const cid = _refPickerTargetCid;
    if (cid) {
      const before = _refBeforeRefs || [];
      const now = _pendingRefs || [];
      for (let i = before.length - 1; i >= 0; i--) {
        if (!now.some((r) => _sameRef(r, before[i]))) {
          await _invoke('conversations.taskRefs.remove', { cid, index: i });
        }
      }
      for (const r of now) {
        if (!before.some((b) => _sameRef(b, r))) {
          await _invoke('conversations.taskRefs.add', { cid, reference: r });
        }
      }
    }
    _refPickerOpen = false;
    _reRender();
    if (cid && _detailSpaceId) {
      _detailLoadedFor = null;
      _loadSpaceDetail(_detailSpaceId).then(() => _reRender());
    }
  }

  function _renderRefPicker() {
    if (!_refPickerOpen) return '';
    const kind = _refPickerKind;
    const arts = _artifactCatalog || [];
    const assets = _assetCatalog || [];
    const q = _refSearch.toLowerCase();
    const items = kind === 'asset' ? assets : arts;
    const filtered = q ? items.filter((it) => String(kind === 'asset' ? it.title : it.name).toLowerCase().includes(q)) : items;
    const isPicked = (it) => kind === 'asset'
      ? _pendingRefs.some((r) => r.kind === 'asset' && r.asset_id === it.asset_id)
      : _pendingRefs.some((r) => r.kind === 'artifact' && r.file_name === it.name);
    return `
    <div class="ws-ref-scrim" data-ws="close-ref">
      <section class="ws-ref-picker" data-ws="noop">
        <header class="ws-ref-head">
          ${_segmentedControl({
            ariaLabel: `${_t('ws.ref_artifacts', '产物')} / ${_t('ws.ref_assets', '资产')}`,
            className: 'ws-ref-tabs',
            value: kind,
            items: [
              { value: 'artifact', label: _t('ws.ref_artifacts', '产物'), count: arts.length, attrs: { 'data-ws': 'ref-tab', 'data-kind': 'artifact' } },
              { value: 'asset', label: _t('ws.ref_assets', '资产'), count: assets.length, attrs: { 'data-ws': 'ref-tab', 'data-kind': 'asset' } },
            ],
          })}
          ${_formInput({
            id: 'ws-ref-search',
            type: 'search',
            value: _refSearch,
            placeholder: _t('ws.ref_search', '搜索…'),
            attrs: { 'data-ws': 'ref-search', autocomplete: 'off', 'aria-label': _t('ws.ref_search', '搜索…') },
          })}
          ${window.uiIconButton({ label: _t('ws.close', '关闭'), icon: 'x', className: 'ws-ref-close', attrs: { 'data-ws': 'close-ref' } })}
        </header>
        <div class="ws-ref-list">
          ${filtered.length ? filtered.map((it) => {
            const name = kind === 'asset' ? it.title : it.name;
            const sub = kind === 'asset'
              ? (it.asset_type ? _assetTypeLabel(it.asset_type) : _t('ws.space_asset', '空间资产'))
              : `${it.type === 'artifact' ? _t('ws.artifact_label', '产物') : _t('ws.attachment', '附件')} · ${it.ext}`;
            const picked = isPicked(it);
            const id = kind === 'asset' ? it.asset_id : it.name;
            return `
            <div class="ws-ref-item ${picked ? 'picked' : ''}" data-ws="toggle-ref" data-kind="${kind}" data-id="${escapeHtml(id)}">
              <span class="ws-ref-check">${picked ? '✓' : ''}</span>
              <div><strong>${escapeHtml(name)}</strong><small>${escapeHtml(sub)}</small></div>
            </div>`;
          }).join('') : `<div class="ws-ref-empty">${window.uiEmptyState({ kind: 'quiet', title: _t('ws.ref_empty', '没有可引用的内容。') })}</div>`}
        </div>
        <footer class="ws-ref-foot">
          <span>${_t('ws.ref_selected', '已选')} ${_pendingRefs.length} ${_t('ws.ref_items', '项')}</span>
          ${window.uiButton({ label: _t('ws.save_ref', '保存引用'), role: 'primary', attrs: { 'data-ws': 'save-ref' } })}
        </footer>
      </section>
    </div>`;
  }

  // ── 产物页（原型 v0.1：紧凑列表 + 查找工具栏 + 预览抽屉）────────────────

  /** 产物定位（key = 绝对路径，唯一）。 */
  function _artifactById(id) {
    return _artifacts.find((a) => a && a.id === id) || null;
  }

  /** 来源任务筛选候选：空间下产物来源（cid）+ 本地导入。 */
  function _artifactSourceOptions() {
    const seen = new Set();
    const rows = [];
    for (const a of _artifacts) {
      if (a.sourceKind === 'import') {
        if (!seen.has('import')) { seen.add('import'); rows.push({ value: 'import', label: _t('ws.art_source_import', '本地导入') }); }
      } else if (a.source && !seen.has(a.source)) {
        seen.add(a.source);
        rows.push({ value: a.source, label: a.sourceTitle || a.source });
      }
    }
    return rows;
  }

  /** 组合过滤：类型 + 来源 + 搜索（名称/来源任务/Agent）→ 排序。 */
  function _filteredArtifacts() {
    const q = String(_artifactSearch || '').trim().toLowerCase();
    const items = _artifacts.filter((a) => {
      const matchType = _artifactFilter === 'all' || a.typeId === _artifactFilter;
      const matchSource = _artifactSource === 'all'
        || (_artifactSource === 'import' ? a.sourceKind === 'import' : a.source === _artifactSource);
      const haystack = `${a.name} ${a.sourceTitle} ${a.agents}`.toLowerCase();
      return matchType && matchSource && (!q || haystack.includes(q));
    });
    items.sort((a, b) => {
      if (_artifactSort === 'name') return a.name.localeCompare(b.name, typeof getLang === 'function' && getLang() === 'en' ? 'en' : 'zh');
      if (_artifactSort === 'oldest') return (a.time || 0) - (b.time || 0);
      return (b.time || 0) - (a.time || 0);
    });
    return items;
  }

  /** 分组：按时间（今天/昨天/本周/更早）或按来源任务（含本地导入）。 */
  function _groupedArtifacts(items) {
    if (_artifactGroup === 'source') {
      const order = [];
      const map = new Map();
      for (const it of items) {
        const key = it.sourceKind === 'import'
          ? _t('ws.art_source_import', '本地导入')
          : (it.sourceTitle || _t('ws.art_source_deleted', '原任务已删除'));
        if (!map.has(key)) { map.set(key, []); order.push(key); }
        map.get(key).push(it);
      }
      return order.map((k) => [k, map.get(k)]);
    }
    const labels = {
      today: _t('ws.art_group_today', '今天'),
      yesterday: _t('ws.art_group_yesterday', '昨天'),
      week: _t('ws.art_group_week', '本周'),
      earlier: _t('ws.art_group_earlier', '更早'),
    };
    return ['today', 'yesterday', 'week', 'earlier']
      .map((k) => [labels[k], items.filter((it) => it.timeGroup === k)])
      .filter(([, values]) => values.length);
  }

  function _artifactExtBadge(ext) {
    const raw = String(ext || '').replace(/^\./, '').toUpperCase();
    return raw || 'FILE';
  }

  // ── 虚拟滚动核心（列表视图：只渲染可视窗口 ± overscan）──────────────────

  /** 分组结果拍平成虚拟行（分组标题行 + 产物行），并预计算每行 top。 */
  function _buildArtVRows(items) {
    const groups = _groupedArtifacts(items);
    const rows = [];
    let top = 0;
    for (const [label, values] of groups) {
      rows.push({ k: 'head', label, count: values.length, top });
      top += _ART_HEAD_H;
      for (const a of values) {
        rows.push({ k: 'row', a, top });
        top += _ART_ROW_H;
      }
    }
    _artVRows = rows;
    _artVRowTops = rows.map((r) => r.top);
    return top; // 总高度
  }

  /** 二分：最后一个 top <= rel 的行下标。 */
  function _artVRowIndexAt(rel) {
    const tops = _artVRowTops;
    let lo = 0;
    let hi = tops.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (tops[mid] <= rel) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }

  /** idx 之前最近的分组标题行（含 idx 本身）。 */
  function _artVHeadRowFor(idx) {
    for (let i = idx; i >= 0; i--) {
      if (_artVRows[i].k === 'head') return _artVRows[i];
    }
    return null;
  }

  /** idx 之后最近的分组标题行 top（浮动头被下一组「顶走」的边界）。 */
  function _artVNextHeadTop(idx) {
    for (let i = idx + 1; i < _artVRows.length; i++) {
      if (_artVRows[i].k === 'head') return _artVRows[i].top;
    }
    return Number.POSITIVE_INFINITY;
  }

  function _renderArtVRowHtml(r) {
    if (r.k === 'head') {
      return `<div class="ws-art-vhead" style="top:${r.top}px"><h2 class="ws-art-group-title">${escapeHtml(r.label)} <span>${r.count}</span></h2></div>`;
    }
    return `<div class="ws-art-vrow" style="top:${r.top}px">${_artifactRowHtml(r.a)}</div>`;
  }

  /** 浮动分组头：贴住视口顶部，接近下一分组时被自然顶走。 */
  function _updateArtVSticky(rel, startIdx, stickyEl) {
    if (!stickyEl) return;
    const first = _artVRows[startIdx];
    if (!first || first.k === 'head') { stickyEl.style.display = 'none'; return; }
    const head = _artVHeadRowFor(startIdx);
    if (!head) { stickyEl.style.display = 'none'; return; }
    const nextHeadTop = _artVNextHeadTop(startIdx);
    stickyEl.style.top = `${Math.min(Math.max(rel, 0), nextHeadTop)}px`;
    stickyEl.style.display = 'block';
    stickyEl.innerHTML = `<h2 class="ws-art-group-title">${escapeHtml(head.label)} <span>${head.count}</span></h2>`;
  }

  /** 更新可视窗口：窗口范围变化才重建 DOM；否则只挪浮动头。 */
  function _updateArtVWindow() {
    const viewEl = document.getElementById('ws-view');
    const vlist = document.querySelector('[data-ws="art-vlist"]');
    const win = document.querySelector('[data-ws="art-vwindow"]');
    const stickyEl = document.querySelector('[data-ws="art-vsticky"]');
    if (!viewEl || !vlist || !win || !_artVRows.length) return;
    const vlistTop = vlist.getBoundingClientRect().top - viewEl.getBoundingClientRect().top + viewEl.scrollTop;
    const rel = viewEl.scrollTop - vlistTop;
    const startIdx = Math.max(0, _artVRowIndexAt(Math.max(0, rel) - _ART_OVERSCAN * _ART_ROW_H));
    const endIdx = Math.min(_artVRows.length - 1, _artVRowIndexAt(rel + viewEl.clientHeight + _ART_OVERSCAN * _ART_ROW_H));
    if (!(_artVWinRange && _artVWinRange.s === startIdx && _artVWinRange.e === endIdx)) {
      _artVWinRange = { s: startIdx, e: endIdx };
      let html = '';
      for (let i = startIdx; i <= endIdx; i++) html += _renderArtVRowHtml(_artVRows[i]);
      win.innerHTML = html;
    }
    _updateArtVSticky(rel, startIdx, stickyEl);
  }

  /** 滚动监听（rAF 节流；只挂一次）。 */
  function _bindArtScroll() {
    if (_artScrollBound) return;
    _artScrollBound = true;
    const viewEl = document.getElementById('ws-view');
    if (!viewEl || typeof requestAnimationFrame !== 'function') return;
    viewEl.addEventListener('scroll', () => {
      if (_artScrollRaf) return;
      _artScrollRaf = requestAnimationFrame(() => {
        _artScrollRaf = 0;
        if (_view === 'space' && _spaceTab === 'artifacts' && _artifactView === 'list') _updateArtVWindow();
      });
    }, { passive: true });
  }

  /** 筛选/排序/分组/视图变化 → 回顶重渲染（窗口缓存作废）。 */
  function _resetArtScroll() {
    const viewEl = document.getElementById('ws-view');
    if (viewEl) viewEl.scrollTop = 0;
    _artVWinRange = null;
  }

  // ── 卡片视图分批渲染（每批 60 张 + 底部哨兵）───────────────────────────

  function _expandArtGrid() {
    if (!_artGridGroups.length) return;
    const total = _artGridGroups.reduce((n, [, v]) => n + v.length, 0);
    if (_artGridRendered >= total) return;
    const next = _artGridRendered + _ART_CARD_BATCH;
    let gi = 0;
    for (const shell of document.querySelectorAll('.ws-art-grid-shell[data-art-group-from]')) {
      const groupItems = _artGridGroups[gi] ? _artGridGroups[gi][1] : [];
      const from = Number(shell.dataset.artGroupFrom || 0);
      const addFrom = Math.max(Number(shell.dataset.artGroupShown || 0), 0);
      const addTo = Math.max(0, Math.min(groupItems.length, next - from));
      if (addTo > addFrom) {
        shell.insertAdjacentHTML('beforeend', groupItems.slice(addFrom, addTo).map(_artifactCardHtml).join(''));
        shell.dataset.artGroupShown = String(addTo);
      }
      gi++;
    }
    _artGridRendered = next;
    _initArtCardPreviews(); // 新卡片接入缩略图懒加载
    if (_artGridRendered >= total) {
      const sentinel = document.querySelector('[data-ws="art-grid-sentinel"]');
      if (sentinel) sentinel.remove();
    }
  }

  function _initArtGridSentinel() {
    const sentinel = document.querySelector('[data-ws="art-grid-sentinel"]');
    if (!sentinel) return;
    if (!_artGridSentinel) {
      if (typeof IntersectionObserver === 'undefined') return;
      _artGridSentinel = new IntersectionObserver((entries) => {
        if (entries.some((en) => en.isIntersecting)) _expandArtGrid();
      }, { rootMargin: '600px 0px' });
    }
    _artGridSentinel.observe(sentinel);
  }

  /** chat-media://local 直构（与 chat-file-viewer 同规则；图片缩略图用）。 */
  function _chatMediaUrlFor(absPath) {
    let p = String(absPath || '');
    if (p.includes('\\')) p = p.replace(/\\/g, '/');
    if (p.startsWith('/')) p = p.slice(1);
    try {
      const encoded = p.split('/').map((segment, index) => (
        index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)
      )).join('/');
      return `chat-media://local/${encoded}`;
    } catch (_) { return ''; }
  }

  /** 产物行「打开 + 更多」操作区（列表/卡片共用）。 */
  function _artifactActionsHtml(a) {
    return `
      <div class="ws-art-row-actions">
        ${window.uiButton({ label: _t('ws.art_open', '打开'), role: 'ghost', size: 'sm', className: 'ws-art-open', attrs: { 'data-ws': 'art-open', 'data-id': a.id } })}
        ${window.uiIconButton({ label: _t('ws.art_more', '更多操作'), icon: 'more-horizontal', className: 'ws-art-more', attrs: { 'data-ws': 'art-more', 'data-id': a.id, 'aria-expanded': 'false' } })}
        <div class="ws-art-more-menu" role="menu" data-art-menu="${escapeHtml(a.id)}" hidden>${_artifactMenuItemsHtml(a)}</div>
      </div>`;
  }

  function _artifactMenuItemsHtml(a) {
    const items = [
      window.uiButton({ label: _t('ws.art_action_ref', '引用到新任务'), role: 'ghost', size: 'sm', className: 'ws-art-menu-action', attrs: { role: 'menuitem', 'data-ws': 'art-action', 'data-action': 'ref', 'data-id': a.id } }),
    ];
    if (a.source) items.push(window.uiButton({ label: _t('ws.art_action_view_in_task', '在原任务中查看'), role: 'ghost', size: 'sm', className: 'ws-art-menu-action', attrs: { role: 'menuitem', 'data-ws': 'art-action', 'data-action': 'source', 'data-id': a.id } }));
    if (a.path) {
      const revealLabel = a.broken ? _t('ws.art_relocate', '重新定位') : _t('ws.art_action_reveal', '在文件夹中显示');
      items.push(window.uiButton({ label: revealLabel, role: 'ghost', size: 'sm', className: 'ws-art-menu-action', attrs: { role: 'menuitem', 'data-ws': 'art-action', 'data-action': 'reveal', 'data-id': a.id } }));
    }
    items.push(window.uiButton({ label: _t('ws.art_action_delete', '删除产物'), role: 'danger', size: 'sm', className: 'ws-art-menu-action ws-art-danger', attrs: { role: 'menuitem', 'data-ws': 'art-action', 'data-action': 'delete', 'data-id': a.id } }));
    return items.join('');
  }

  /** 列表行模板（64-72px 紧凑行，整行可点开；失效文件行内标红提示）。 */
  function _artifactRowHtml(a) {
    return `
      <article class="ws-artifact-row${a.broken ? ' is-broken' : ''}" data-ws="art-row-open" data-id="${escapeHtml(a.id)}" tabindex="0" role="button" aria-label="${escapeHtml(_t('ws.art_open_named', '打开 {name}', { name: a.name }))}">
        <div class="ws-art-file-main">
          <div class="ws-art-file-icon ext-${escapeHtml(a.ext.replace(/^\./, '').toLowerCase())}">${escapeHtml(_artifactExtBadge(a.ext))}</div>
          <div class="ws-art-file-namewrap">
            <div class="ws-art-file-name" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}${a.broken ? `<span class="ws-art-broken-tag">${escapeHtml(_t('ws.art_broken_tag', '文件已失效'))}</span>` : ''}</div>
            <div class="ws-art-file-meta">${a.broken ? escapeHtml(_t('ws.art_broken_meta', '文件已移动或失效')) : `${escapeHtml(_t('ws.art_generated_by', '由 {agent} 生成', { agent: a.agents }))} · ${escapeHtml(a.timeLabel)}`}</div>
          </div>
        </div>
        <div class="ws-art-source">
          <div class="ws-art-source-label">${escapeHtml(_artifactSourceLabel(a))}</div>
          <div class="ws-art-source-meta">${escapeHtml(_t('ws.art_traceable', '可追溯至原任务'))}</div>
        </div>
        <div class="ws-art-type-size"><strong>${escapeHtml(_artifactExtBadge(a.ext))}</strong>${escapeHtml(a.sizeLabel)}</div>
        ${_artifactActionsHtml(a)}
      </article>`;
  }

  /** 卡片视图模板（P2：图片直接真图；PDF/网页/Office/MD文本先纸张示意，
   *  滚入视口后懒加载真实预览，带全局预算防止大空间把渲染器拖垮）。 */
  function _artifactCardHtml(a) {
    const kind = typeof window.previewKindOf === 'function' ? window.previewKindOf(a.name) : '';
    const liveKind = kind === 'pdf' || kind === 'html' || kind === 'office'
      ? kind
      : (kind === 'markdown' || kind === 'text' ? 'text' : '');
    const previewBody = kind === 'image' && a.path
      ? `<img class="ws-art-card-thumb" src="${_chatMediaUrlFor(a.path)}" alt="" loading="lazy" />`
      : `<div class="ws-art-card-preview-box${liveKind ? ' is-liveable' : ''}" data-art-preview="${liveKind}" data-id="${escapeHtml(a.id)}"><div class="ws-art-paper"><div class="ws-art-paper-title"></div><div class="ws-art-paper-line"></div><div class="ws-art-paper-line"></div><div class="ws-art-paper-line short"></div><div class="ws-art-paper-line"></div></div></div>`;
    return `
      <article class="ws-artifact-card${a.broken ? ' is-broken' : ''}" data-ws="art-row-open" data-id="${escapeHtml(a.id)}" tabindex="0" role="button" aria-label="${escapeHtml(_t('ws.art_open_named', '打开 {name}', { name: a.name }))}">
        <div class="ws-art-card-preview">${previewBody}</div>
        <div class="ws-art-card-body">
          <div class="ws-art-card-head">
            <div class="ws-art-file-icon ext-${escapeHtml(a.ext.replace(/^\./, '').toLowerCase())}">${escapeHtml(_artifactExtBadge(a.ext))}</div>
            <div class="ws-art-file-namewrap">
              <div class="ws-art-file-name" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}${a.broken ? `<span class="ws-art-broken-tag">${escapeHtml(_t('ws.art_broken_tag', '文件已失效'))}</span>` : ''}</div>
              <div class="ws-art-file-meta">${a.broken ? escapeHtml(_t('ws.art_broken_meta', '文件已移动或失效')) : `${escapeHtml(_artifactExtBadge(a.ext))} · ${escapeHtml(a.sizeLabel)}`}</div>
            </div>
          </div>
          <div class="ws-art-source-label">${escapeHtml(_artifactSourceLabel(a))}</div>
          <div class="ws-art-source-meta">${a.broken ? escapeHtml(_t('ws.art_broken_meta', '文件已移动或失效')) : `${escapeHtml(_t('ws.art_generated_by', '由 {agent} 生成', { agent: a.agents }))} · ${escapeHtml(a.timeLabel)}`}</div>
          <div class="ws-art-card-foot"><span class="ws-art-file-meta">${escapeHtml(_t('ws.art_traceable', '可追溯至原任务'))}</span>${_artifactActionsHtml(a)}</div>
        </div>
      </article>`;
  }

  // ── P2 卡片懒加载预览（可视才加载 + 全局预算）───────────────────────────
  let _artCardObserver = null;
  let _artCardBudget = 0;
  const _ART_CARD_PREVIEW_MAX = 24;
  let _artCardBlobUrls = [];

  function _revokeArtCardBlobs() {
    for (const url of _artCardBlobUrls) { try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ } }
    _artCardBlobUrls = [];
  }

  /** 网格渲染后接入视口观察器：卡片进入可视区才装载真实预览。 */
  function _initArtCardPreviews() {
    const cards = document.querySelectorAll('[data-art-preview]');
    if (!cards.length) return;
    _artCardBudget = 0;
    if (!_artCardObserver) {
      if (typeof IntersectionObserver === 'undefined') return;
      _artCardObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          _artCardObserver.unobserve(entry.target);
          if (typeof entry.target.isConnected === 'boolean' && !entry.target.isConnected) continue; // 旧 DOM 残留回调
          void _loadArtCardPreview(entry.target);
        }
      }, { rootMargin: '160px 0px' });
    }
    cards.forEach((el) => _artCardObserver.observe(el));
  }

  /** 单卡真实预览：Office 走服务端紧凑卡片版 HTML（LRU 缓存）；PDF 整页缩略；
   *  网页走 chat-media；MD/文本走读文本取前几行。 */
  async function _loadArtCardPreview(el) {
    const kind = el.dataset.artPreview;
    const id = el.dataset.id;
    if (!kind || !id) return;
    if (_artCardBudget >= _ART_CARD_PREVIEW_MAX) return;
    const a = _artifactById(id);
    if (!a || !a.path) return;
    _artCardBudget++;
    if (kind === 'office') {
      try {
        const res = await _invoke('produced.officePreviewHtml', { ..._artPathPayload(a), mode: 'card' });
        if (!res || !res.ok) return; // 预览失败 → 保留纸张示意
        const blob = new Blob([String(res.html || '')], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        _artCardBlobUrls.push(url);
        el.innerHTML = `<iframe class="ws-art-card-frame" sandbox="" src="${url}" title="${escapeHtml(a.name)}"></iframe>`;
        el.classList.add('is-live');
      } catch (_) { /* 保留纸张示意 */ }
      return;
    }
    if (kind === 'pdf') {
      const url = _chatMediaUrlFor(a.path);
      if (!url) return;
      // view=Fit：整页缩略——卡片里一页完整可见（小而全）
      el.innerHTML = `<iframe class="ws-art-card-frame" sandbox="" src="${url}#toolbar=0&navpanes=0&view=Fit" title="${escapeHtml(a.name)}"></iframe>`;
      el.classList.add('is-live');
      return;
    }
    if (kind === 'html') {
      const url = _chatMediaUrlFor(a.path);
      if (!url) return;
      el.innerHTML = `<iframe class="ws-art-card-frame" sandbox="allow-scripts" src="${url}" title="${escapeHtml(a.name)}"></iframe>`;
      el.classList.add('is-live');
      return;
    }
    if (kind === 'text') {
      try {
        let text = _artTextMemo ? _artTextMemo.get(a.path) : undefined;
        if (typeof text !== 'string') {
          const res = await _invoke('produced.readText', _artPathPayload(a));
          text = res && res.ok ? String(res.text || '') : '';
          if (!_artTextMemo) _artTextMemo = new Map();
          if (_artTextMemo.size > 60) _artTextMemo.clear();
          _artTextMemo.set(a.path, text.slice(0, 2000));
        }
        if (!String(text || '').trim()) return;
        const lines = String(text).split(/\r?\n/).slice(0, 7)
          .map((l) => l.trimEnd()).filter((l) => l.trim())
          .map((l) => escapeHtml(l.length > 60 ? `${l.slice(0, 60)}…` : l));
        if (!lines.length) return;
        el.innerHTML = `<div class="ws-art-card-text">${lines.map((l) => `<span>${l}</span>`).join('')}</div>`;
        el.classList.add('is-live');
      } catch (_) { /* 保留纸张示意 */ }
    }
  }

  /** 预览抽屉（右侧滑出，保留当前上下文；正文展示真实预览或摘要）。 */
  function _renderArtifactDrawer() {
    if (!_artDrawerId) return '';
    const a = _artifactById(_artDrawerId);
    if (!a) return '';
    const meta = a.sourceKind === 'import'
      ? `${escapeHtml(_t('ws.art_source_import', '本地导入'))} · ${escapeHtml(a.timeLabel)}`
      : `${escapeHtml(_t('ws.art_from_task', '来自「{title}」', { title: a.sourceTitle || _t('ws.art_source_deleted', '原任务已删除') }))} · ${escapeHtml(a.agents)} · ${escapeHtml(a.timeLabel)}`;
    const brokenHint = a.broken ? `<p class="ws-art-drawer-broken">${escapeHtml(_t('ws.art_broken_meta', '文件已移动或失效'))}</p>` : '';
    return `
    <div class="ws-art-drawer-backdrop open">
      <aside class="ws-art-drawer" data-ws="noop" role="dialog" aria-modal="true" aria-labelledby="ws-art-drawer-name">
        <div class="ws-art-drawer-head">
          <div class="ws-art-file-icon ext-${escapeHtml(a.ext.replace(/^\./, '').toLowerCase())}">${escapeHtml(_artifactExtBadge(a.ext))}</div>
          <div class="ws-art-drawer-title">
            <h2 id="ws-art-drawer-name">${escapeHtml(a.name)}</h2>
            <p>${meta}</p>
            ${brokenHint}
          </div>
          ${window.uiIconButton({ label: _t('ws.close', '关闭'), icon: 'x', className: 'ws-art-drawer-close', attrs: { 'data-ws': 'art-drawer-close' } })}
        </div>
        <div class="ws-art-drawer-content">
          <div class="ws-art-preview" id="ws-art-preview-body"></div>
        </div>
        <div class="ws-art-drawer-foot">
          ${window.uiButton({ label: _t('ws.art_action_ref', '引用到新任务'), size: 'sm', attrs: { 'data-ws': 'art-drawer-action', 'data-action': 'ref', 'data-id': a.id } })}
          ${window.uiButton({ label: _t('ws.art_open_full', '打开完整文件'), role: 'primary', size: 'sm', attrs: { 'data-ws': 'art-drawer-action', 'data-action': 'open', 'data-id': a.id } })}
        </div>
      </aside>
    </div>`;
  }

  function _renderArtifactsPane() {
    const typeCounts = Object.fromEntries(_ARTIFACT_FILTERS.map((id) => [
      id, id === 'all' ? _artifacts.length : _artifacts.filter((a) => a.typeId === id).length,
    ]));
    const sourceOptions = _artifactSourceOptions();
    const items = _filteredArtifacts();
    const sourceSelect = _formSelect({
      id: 'ws-art-source-filter',
      ariaLabel: _t('ws.art_filter_source', '按来源任务筛选'),
      value: _artifactSource,
      options: [
        { value: 'all', label: _t('ws.art_all_sources', '全部来源任务') },
        ...sourceOptions,
      ],
      attrs: { 'data-ws': 'art-source-filter' },
    });
    const groupSelect = _formSelect({
      id: 'ws-art-group-mode',
      ariaLabel: _t('ws.art_group_label', '分组方式'),
      value: _artifactGroup,
      options: [
        { value: 'time', label: _t('ws.art_group_time', '按时间分组') },
        { value: 'source', label: _t('ws.art_group_source', '按任务分组') },
      ],
      attrs: { 'data-ws': 'art-group-mode' },
    });
    const sortSelect = _formSelect({
      id: 'ws-art-sort-mode',
      ariaLabel: _t('ws.art_sort_label', '排序方式'),
      value: _artifactSort,
      options: [
        { value: 'newest', label: _t('ws.art_sort_newest', '最近更新') },
        { value: 'oldest', label: _t('ws.art_sort_oldest', '最早更新') },
        { value: 'name', label: _t('ws.art_sort_name', '按名称排序') },
      ],
      attrs: { 'data-ws': 'art-sort-mode' },
    });
    const viewListLabel = _t('ws.art_view_list', '列表视图');
    const viewGridLabel = _t('ws.art_view_grid', '卡片视图');
    const toolbarHtml = `
    <div class="ws-art-toolbar">
      <div class="ws-art-toolbar-main">
        <label class="ws-art-search-wrap">
          <span class="ws-art-search-icon">${_icon('search', 'ui-icon')}</span>
          ${_formInput({
            id: 'ws-art-search',
            type: 'search',
            value: _artifactSearch,
            placeholder: _t('ws.art_search_ph', '搜索产物名称、来源任务或 Agent'),
            attrs: { 'data-ws': 'art-search', autocomplete: 'off', 'aria-label': _t('ws.art_search_ph', '搜索产物名称、来源任务或 Agent') },
          })}
        </label>
        <div class="ws-art-toolbar-controls">
          <div class="ws-art-select ws-art-select--source">${sourceSelect}</div>
          <div class="ws-art-select">${groupSelect}</div>
          <div class="ws-art-select">${sortSelect}</div>
          <div class="ws-art-view-toggle" role="group" aria-label="${escapeHtml(_t('ws.art_view_label', '显示方式'))}">
            ${window.uiIconButton({ label: viewListLabel, icon: 'list', className: `ws-art-view-button${_artifactView === 'list' ? ' is-active' : ''}`, attrs: { 'data-ws': 'art-view', 'data-view': 'list', 'aria-pressed': _artifactView === 'list' ? 'true' : 'false' } })}
            ${window.uiIconButton({ label: viewGridLabel, icon: 'layout-grid', className: `ws-art-view-button${_artifactView === 'grid' ? ' is-active' : ''}`, attrs: { 'data-ws': 'art-view', 'data-view': 'grid', 'aria-pressed': _artifactView === 'grid' ? 'true' : 'false' } })}
          </div>
        </div>
      </div>
      <div class="ws-art-toolbar-secondary">
        ${_segmentedControl({
          ariaLabel: _t('ws.art_filter_type', '按类型筛选'),
          className: 'ws-art-chips',
          value: _artifactFilter,
          items: _ARTIFACT_FILTERS.map((id) => {
            const label = id === 'all' ? _t('ws.all', '全部') : _artifactCategoryLabel(id);
            return { label, value: id, count: typeCounts[id], attrs: { 'data-ws': 'artifact-filter', 'data-type': id } };
          }),
        })}
        <div class="ws-art-summary">${_artifactsLoading ? '' : (items.length === _artifacts.length
          ? _t('ws.art_summary_total', '共 {count} 个产物', { count: items.length })
          : _t('ws.art_summary_found', '找到 {count} 个产物', { count: items.length }))}</div>
      </div>
    </div>`;
    // 结果区独立容器：搜索输入走增量刷新，toolbar 与输入框不被销毁
    return `
    ${toolbarHtml}
    <div class="ws-art-results" data-ws="art-results">${_renderArtifactResultsHtml()}</div>
    ${_renderArtifactDrawer()}`;
  }

  /** 结果区 HTML（加载骨架 / 空态 / 无结果 / 虚拟列表 / 分批网格）。 */
  function _renderArtifactResultsHtml() {
    const items = _filteredArtifacts();
    if (_artifactsLoading) {
      return `<div class="ws-art-list-shell" aria-hidden="true">${Array.from({ length: 6 }, () => `
        <div class="ws-art-skeleton"><div class="ws-art-skeleton-icon"></div><div class="ws-art-skeleton-lines"><div class="ws-art-skeleton-line w60"></div><div class="ws-art-skeleton-line w40"></div></div></div>`).join('')}</div>`;
    }
    if (!_artifacts.length) {
      return `<div class="ws-art-empty"><h3>${escapeHtml(_t('ws.artifacts_empty', '该空间暂无产物。'))}</h3><p>${escapeHtml(_t('ws.artifacts_empty_hint', '在任务对话中生成的成果会自动沉淀到这里，也可在新建空间时导入本地文件夹。'))}</p></div>`;
    }
    if (!items.length) {
      return `<div class="ws-art-empty"><h3>${escapeHtml(_t('ws.art_none_found', '没有找到匹配的产物'))}</h3><p>${escapeHtml(_t('ws.art_none_found_hint', '可以尝试更换关键词或清除筛选条件。'))}</p></div>`;
    }
    const groups = _groupedArtifacts(items);
    if (_artifactView === 'list') {
      // 虚拟滚动：总高撑杆 + 浮动分组头 + 可视窗口（滚动时增量更新）
      const totalH = _buildArtVRows(items);
      return `
    <div class="ws-art-content">
      <div class="ws-art-vlist" data-ws="art-vlist">
        <div class="ws-art-vspacer" style="height:${totalH}px"></div>
        <div class="ws-art-vsticky" data-ws="art-vsticky" style="display:none"></div>
        <div class="ws-art-vwindow" data-ws="art-vwindow"></div>
      </div>
    </div>`;
    }
    // 卡片视图：分批渲染（每批 60 张）+ 底部哨兵，跨组分批
    _artGridRendered = _ART_CARD_BATCH;
    _artGridGroups = groups;
    let from = 0;
    return `
    <div class="ws-art-content">
      ${groups.map(([label, values]) => {
        const groupFrom = from;
        from += values.length;
        const shown = Math.max(0, Math.min(values.length, _artGridRendered - groupFrom));
        return `
        <section class="ws-art-group">
          <h2 class="ws-art-group-title">${escapeHtml(label)} <span>${values.length}</span></h2>
          <div class="ws-art-grid-shell" data-art-group-from="${groupFrom}" data-art-group-shown="${shown}">
            ${values.slice(0, shown).map(_artifactCardHtml).join('')}
          </div>
        </section>`;
      }).join('')}
      ${_artGridRendered < items.length ? '<div class="ws-art-grid-sentinel" data-ws="art-grid-sentinel"></div>' : ''}
    </div>`;
  }

  /** 汇总文案（共 N / 找到 N）。 */
  function _artifactSummaryHtml() {
    const items = _filteredArtifacts();
    if (_artifactsLoading) return '';
    return items.length === _artifacts.length
      ? _t('ws.art_summary_total', '共 {count} 个产物', { count: items.length })
      : _t('ws.art_summary_found', '找到 {count} 个产物', { count: items.length });
  }

  /** 搜索输入/失效标记专用增量刷新：只重建结果区与汇总，工具栏/输入框原地不动
   *  （保住输入焦点、光标位置与中文输入法组合态；过滤是亚毫秒级）。 */
  function _refreshArtifactResults() {
    const box = document.querySelector('[data-ws="art-results"]');
    if (!box) { _reRender(); return; }
    _revokeArtCardBlobs();
    box.innerHTML = _renderArtifactResultsHtml();
    const summary = document.querySelector('.ws-art-summary');
    if (summary) summary.textContent = _artifactSummaryHtml();
    if (_artifactView === 'list') {
      // 结果区已整体重建（vlist/vwindow 是新元素）：作废窗口缓存强制填充，
      // 否则行数不变时（如失效标记）新窗口会因缓存命中而留白。
      _artVWinRange = null;
      _updateArtVWindow();
    } else {
      _initArtCardPreviews();
      _initArtGridSentinel();
    }
  }

  // ── 产物抽屉交互 / 预览 / 业务动作 ───────────────────────────────────────

  let _artPreviewBlobUrl = '';
  function _revokeArtPreviewBlob() {
    if (_artPreviewBlobUrl) { try { URL.revokeObjectURL(_artPreviewBlobUrl); } catch (_) { /* ignore */ } _artPreviewBlobUrl = ''; }
  }

  function _artifactEntry(id) {
    if (!id) return null;
    try {
      const escaped = CSS.escape(id);
      return document.querySelector(`[data-ws="art-open"][data-id="${escaped}"]`)
        || document.querySelector(`[data-ws="art-row-open"][data-id="${escaped}"]`);
    } catch (_) {
      return null;
    }
  }

  function _mountArtifactDrawer(trigger) {
    if (!_artDrawerId || typeof window.uiDrawerController !== 'function') return;
    const overlay = document.querySelector('.ws-art-drawer-backdrop');
    const drawer = overlay && overlay.querySelector('.ws-art-drawer');
    if (!overlay || !drawer) return;
    _artDrawerController = window.uiDrawerController({
      overlay,
      drawer,
      initialFocus: '.ws-art-drawer-close',
      fallbackFocus: () => _artifactEntry(_artDrawerId),
      onClose(reason) {
        const closedArtifactId = _artDrawerId;
        _artDrawerController = null;
        if (reason === 'rerender') return;
        _artDrawerId = null;
        _artDrawerTrigger = null;
        _revokeArtPreviewBlob();
        _reRender();
        const returnTarget = _artifactEntry(closedArtifactId);
        if (returnTarget && typeof returnTarget.focus === 'function') returnTarget.focus();
      },
    });
    _artDrawerController.open(trigger || _artDrawerTrigger);
    _artDrawerTrigger = null;
  }

  function _openArtifactDrawer(id) {
    const a = _artifactById(id);
    if (!a) return;
    _artDrawerTrigger = document.activeElement;
    _artDrawerId = id;
    _artMenuId = null;
    _reRender(); // _reRender 检测到抽屉开启会自动装载预览内容
  }

  function _closeArtifactDrawer() {
    if (!_artDrawerId) return;
    if (_artDrawerController) {
      _artDrawerController.close('business-action');
      return;
    }
    _artDrawerId = null;
    _artDrawerTrigger = null;
    _revokeArtPreviewBlob();
    _reRender();
  }

  function _closeArtMenus() {
    _artMenuId = null;
    _artMenuEl = null;
    document.querySelectorAll('.ws-art-more-menu').forEach((m) => { m.hidden = true; });
    document.querySelectorAll('[data-ws="art-more"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  }

  function _toggleArtMenu(btn) {
    const id = btn && btn.dataset.id;
    if (!id) return;
    const willOpen = _artMenuId !== id;
    _closeArtMenus();
    if (!willOpen) return;
    let menu = null;
    try { menu = document.querySelector(`[data-art-menu="${CSS.escape(id)}"]`); } catch (_) { /* 非法选择器忽略 */ }
    if (!menu) return;
    menu.hidden = false;
    _artMenuId = id;
    _artMenuEl = menu;
    btn.setAttribute('aria-expanded', 'true');
    // 键盘可达：菜单打开即聚焦首项（方向键循环、Enter 执行、Esc 关闭见全局委托）
    const first = menu.querySelector('[role="menuitem"]');
    if (first && typeof first.focus === 'function') first.focus();
  }

  /** 菜单键盘导航（↑↓ 循环、Home/End、Enter 原生触发聚焦项）。 */
  function _handleArtMenuKeys(e) {
    if (!_artMenuId || !_artMenuEl) return false;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return false;
    const items = Array.from(_artMenuEl.querySelectorAll('[role="menuitem"]')).filter((b) => typeof b.focus === 'function');
    if (!items.length) return true;
    const idx = items.indexOf(document.activeElement);
    let next = 0;
    if (e.key === 'ArrowDown') next = idx < 0 ? 0 : (idx + 1) % items.length;
    else if (e.key === 'ArrowUp') next = idx <= 0 ? items.length - 1 : idx - 1;
    else if (e.key === 'Home') next = 0;
    else next = items.length - 1;
    e.preventDefault();
    items[next].focus();
    return true;
  }

  /** IPC payload：路径 + 来源 cid / 空间（主进程放行校验用）。 */
  function _artPathPayload(a) {
    return {
      path: a.path,
      ...(a.source ? { cid: a.source } : {}),
      spaceId: _detailSpaceId || '',
    };
  }

  function _artPreviewFallbackHtml(message, hint) {
    return `<div class="ws-art-preview-fallback"><div class="ws-art-preview-fallback-icon">${_icon('file-text', 'ui-icon')}</div><strong>${escapeHtml(message)}</strong><p>${escapeHtml(hint)}</p></div>`;
  }

  /** 抽屉预览加载：html/pdf/image 走 chat-media；office 走服务端真预览；文本走读文本。 */
  async function _loadArtifactPreview(a) {
    const body = document.getElementById('ws-art-preview-body');
    if (!body || !a || !a.path) return;
    _revokeArtPreviewBlob();
    const kind = (typeof window.previewKindOf === 'function') ? window.previewKindOf(a.name) : '';
    if (kind === 'image' || kind === 'pdf' || kind === 'html') {
      if (typeof window.renderFilePreviewInto === 'function' && window.renderFilePreviewInto(body, a.path, a.name)) {
        body.classList.add('is-media');
        return;
      }
    }
    if (kind === 'office') {
      body.classList.remove('is-media');
      body.innerHTML = `<div class="ws-art-preview-loading">${escapeHtml(_t('ws.art_preview_loading', '正在加载预览…'))}</div>`;
      try {
        const res = await _invoke('produced.officePreviewHtml', _artPathPayload(a));
        if (!res || !res.ok) {
          const reason = res && res.error === 'too_large'
            ? _t('ws.art_preview_too_large', '文件过大，暂不支持预览')
            : _t('ws.art_preview_failed', '预览加载失败');
          body.innerHTML = _artPreviewFallbackHtml(reason, _t('ws.art_preview_failed_hint', '可打开完整文件查看。'));
          return;
        }
        const blob = new Blob([String(res.html || '')], { type: 'text/html;charset=utf-8' });
        _artPreviewBlobUrl = URL.createObjectURL(blob);
        body.innerHTML = `<iframe class="ws-art-preview-frame" sandbox="" src="${_artPreviewBlobUrl}" title="${escapeHtml(a.name)}"></iframe>`;
      } catch (_) {
        body.innerHTML = _artPreviewFallbackHtml(_t('ws.art_preview_failed', '预览加载失败'), _t('ws.art_preview_failed_hint', '可打开完整文件查看。'));
      }
      return;
    }
    if (kind === 'markdown' || kind === 'text') {
      body.classList.remove('is-media');
      body.innerHTML = `<div class="ws-art-preview-loading">${escapeHtml(_t('ws.art_preview_loading', '正在加载预览…'))}</div>`;
      try {
        const res = await _invoke('produced.readText', _artPathPayload(a));
        if (!res || !res.ok) {
          const reason = res && res.error === 'too_large'
            ? _t('ws.art_preview_too_large', '文件过大，暂不支持预览')
            : _t('ws.art_preview_failed', '预览加载失败');
          body.innerHTML = _artPreviewFallbackHtml(reason, _t('ws.art_preview_failed_hint', '可打开完整文件查看。'));
          return;
        }
        body.innerHTML = `<pre class="ws-art-preview-text">${escapeHtml(String(res.text || ''))}</pre>`;
      } catch (_) {
        body.innerHTML = _artPreviewFallbackHtml(_t('ws.art_preview_failed', '预览加载失败'), _t('ws.art_preview_failed_hint', '可打开完整文件查看。'));
      }
      return;
    }
    body.classList.remove('is-media');
    body.innerHTML = _artPreviewFallbackHtml(_t('ws.art_preview_unsupported', '暂不支持预览'), _t('ws.art_preview_unsupported_hint', '该格式暂不支持预览，可打开完整文件查看。'));
  }

  /** 打开完整文件（系统默认应用）；失败即标记失效并就近提示。 */
  async function _openArtifactFile(a) {
    if (!a || !a.path) return;
    const res = await _invoke('workspace.openFile', _artPathPayload(a));
    if (res.error) {
      _markArtifactBroken(a);
      if (typeof uiToast === 'function') {
        uiToast(_t('ws.open_failed', '打开失败：{reason}', { reason: res.error }), { variant: 'error' });
      }
    }
  }

  /** 引用到新任务：在当前空间建新任务 + 带上产物引用，随后进入新任务继续工作。 */
  async function _referenceArtifactToNewTask(a) {
    if (!a || !_detailSpaceId) return;
    const reference = {
      kind: 'artifact',
      name: a.name,
      file_name: a.name,
      ...(a.source ? { source_cid: a.source, source_title: a.sourceTitle || a.source } : {}),
      ...(a.time ? { source_ts: new Date(a.time * 1000).toISOString() } : {}),
    };
    // Avoid competing drawer and modal focus/keyboard controllers.
    _closeArtifactDrawer();
    await _startNewTask(_detailSpaceId, reference);
  }

  /** 删除产物（破坏性操作品牌化确认；web artifact 删除整个产物目录）。
   *
   *  确认文案**必须带完整路径**：空间绑定本地项目目录后，列表里的产物既可能是
   *  CogSeed 自家目录里的副本，也可能是用户磁盘上的真文件。用户看到
   *  `/Users/…/my-project/src/a.ts` 就知道那是什么，看到 CogSeed 数据目录下的
   *  路径也知道那只是一份副本——路径自己说明分量，不需要程序分两套文案。 */
  async function _deleteArtifact(a) {
    if (!a || !a.path) return;
    const ok = await _wsConfirmDanger({
      title: _t('ws.art_delete_confirm_title', '删除产物'),
      message: _t('ws.art_delete_confirm', '删除「{name}」？\n\n{path}\n\n文件会被移入废纸篓（可从废纸篓恢复；未纳入版本管理的文件清空废纸篓后无法找回）。', { name: a.name, path: a.path }),
      dangerLabel: _t('ws.art_delete_confirm_btn', '删除'),
    });
    if (!ok) return;
    const res = await _invoke('spaces.artifacts.delete', { spaceId: _detailSpaceId || '', path: a.path, artifactId: a.artifactId || '' });
    if (res && res.error) {
      if (typeof uiToast === 'function') uiToast(_t('ws.art_delete_failed', '删除失败：{reason}', { reason: res.error }), { variant: 'error' });
      return;
    }
    if (_artDrawerId === a.id) { _artDrawerId = null; _revokeArtPreviewBlob(); }
    if (_artMenuId === a.id) _artMenuId = null;
    _detailLoadedFor = null;
    _loadSpaceDetail(_detailSpaceId).then(() => _reRender());
    if (typeof uiToast === 'function') uiToast(_t('ws.art_deleted', '已删除产物'), { variant: 'success' });
  }

  /** 更多菜单 / 抽屉底部动作分发。 */
  async function _runArtifactAction(action, id) {
    const a = _artifactById(id);
    if (!a) return;
    if (action === 'open') { await _openArtifactFile(a); return; }
    if (action === 'ref') { await _referenceArtifactToNewTask(a); return; }
    if (action === 'source') {
      if (a.source && typeof setView === 'function') setView('conversation', a.source);
      return;
    }
    if (action === 'reveal') {
      const res = await _invoke('workspace.revealPath', _artPathPayload(a));
      if (res && res.error) {
        _markArtifactBroken(a);
        if (typeof uiToast === 'function') {
          uiToast(_t('ws.art_relocate_failed', '文件已不存在，刷新列表后记录会自动移除。'), { variant: 'warning', timeoutMs: 5000 });
        }
      } else if (a.broken && typeof uiToast === 'function') {
        uiToast(_t('ws.art_relocate_done', '已在文件夹中定位'), { variant: 'success' });
      }
      return;
    }
    if (action === 'delete') { await _deleteArtifact(a); }
  }

  function _renderAssetsPane() {
    if (!_assets.length) {
      return window.uiEmptyState({
        kind: 'explained',
        title: _t('ws.assets_empty_title', '暂无沉淀资产'),
        hint: _t('ws.assets_empty', '该空间暂无沉淀资产。空间内任务产出的认知确认后会沉淀到这里。'),
        icon: 'archive',
      });
    }
    const items = _assets.filter((a) => _assetFilter === 'all' || a.typeId === _assetFilter);
    return `
    <div class="ws-info-note"><span>i</span><div><strong>${_t('ws.assets_note', '资产仅包含四类经过确认、可持续复用的认知与能力。')}</strong></div></div>
    ${_segmentedControl({
      ariaLabel: _t('ws.space_asset', '空间资产'),
      className: 'ws-asset-filters',
      value: _assetFilter,
      items: _ASSET_FILTERS.map((id) => {
        const label = id === 'all' ? _t('ws.all', '全部') : _assetTypeLabel(id);
        const count = id === 'all' ? _assets.length : _assets.filter((a) => a.typeId === id).length;
        return { value: id, label, count: _t('ws.item_count', '{count} 项', { count }), attrs: { 'data-ws': 'asset-filter', 'data-type': id } };
      }),
    })}
    <div class="ws-asset-grid">
      ${items.map((a) => `
        <article class="ws-asset-card${a.revoked ? ' is-revoked' : ''}">
          <div class="ws-asset-mark mark-${escapeHtml(a.type)}">${escapeHtml(a.mark)}</div>
          <div>
            <h3>${escapeHtml(a.name)}</h3>
            <p>${escapeHtml(a.desc)}</p>
            <footer>${escapeHtml(a.type)}${a.revoked ? ` · ${_t('ws.revoked', '已撤销')}` : ''}</footer>
          </div>
          ${a.revoked ? '' : window.uiIconButton({ label: _t('ws.revoke_asset', '撤销资产'), icon: 'x', variant: 'danger', className: 'ws-unbind', attrs: { 'data-ws': 'revoke-asset', 'data-asset': a.id } })}
        </article>`).join('')}
    </div>`;
  }

  function _configAbilityChips(kind, names) {
    if (!names.length) return `<em>${_t('ws.not_selected', '未选择')}</em>`;
    const max = kind === 'role' ? 3 : kind === 'task' ? 1 : 2;
    const shown = names.slice(0, max);
    const rest = names.length - shown.length;
    return shown.map((name, i) => `<span>${kind === 'role' && i === 0 ? `<b class="ws-chip-tag">${_t('ws.primary_mark', '主')}</b>` : ''}${escapeHtml(name)}</span>`).join('')
      + (rest > 0 ? `<span class="ws-chip-more" aria-label="${escapeHtml(_t('ws.more_items', '还有 {count} 项', { count: rest }))}">+${rest}</span>` : '');
  }

  function _renderConfigDrawer(sp) {
    const cap = {
      role: { label: _t('ws.kind_role', '角色模板'), icon: 'users' },
      task: { label: _t('ws.kind_task_agent', '可用助手'), icon: 'terminal' },
      skill: { label: _t('ws.kind_skill', '可用技能'), icon: 'sparkles' },
    };
    // 角色 = 主/副模板名（主在前，副在后）；task/skill = 模板 bundle ∪ extra（与后端 resolveSpaceResources 并集语义一致）
    const tmpls = [sp.primary_template_id || sp.template_id, ...(sp.secondary_template_ids || [])]
      .filter(Boolean)
      .map((id) => _templates.find((t) => t.templateId === id))
      .filter((t) => !!t);
    const bundleSkills = new Set(tmpls.flatMap((t) => (t.bundle ? t.bundle.skillIds : [])));
    const bundleAgents = new Set(tmpls.flatMap((t) => (t.bundle ? t.bundle.agentIds : [])));
    const pick = {
      role: tmpls.map((t) => t.name).filter(Boolean),
      task: _resolveCatalog('task', [...bundleAgents, ...(sp.extra_agents || [])]).map((o) => o.name),
      skill: _resolveCatalog('skill', [...bundleSkills, ...(sp.extra_skills || [])]).map((o) => o.name),
    };
    const invalidCount = sp.invalid_count || 0;
    // 主技能（main_skill_ref → 名字）
    const mainSkill = sp.main_skill_ref ? _resolveCatalog('skill', [sp.main_skill_ref.asset_id])[0] : null;
    const instructionsValue = _configInstructionsDraft !== null ? _configInstructionsDraft : (sp.instructions || '');
    return `
    <aside class="ws-config-panel">
      <header><h2>${_t('ws.space_settings', '空间设置')}</h2>${window.uiIconButton({ label: _t('ws.close', '关闭'), icon: 'x', className: 'ws-drawer-close', attrs: { 'data-ws': 'config-close' } })}</header>
      <div class="ws-config-body">
        ${!_configurationReady() ? _catalogStatus('configuration') : `
        <section><label>${_t('ws.default_goal', '默认目标/指令')}</label>
          ${window.uiTextarea({ id: 'ws-config-instructions', value: instructionsValue, placeholder: _t('ws.instruction_ph', '填写空间的背景、目标、工作方式、输出要求等'), attrs: { 'data-ws': 'config-instructions', maxlength: '4000', 'aria-label': _t('ws.default_goal', '默认目标/指令') } })}
          <div class="ws-config-actions">${window.uiButton({ label: _t('ws.save', '保存'), role: 'primary', size: 'sm', attrs: { 'data-ws': 'save-instructions' } })}<span class="ws-config-hint">${_t('ws.config_footer', '配置更新后，从下一次交互开始生效。')}</span></div>
        </section>
        <section><label>${_t('ws.current_agent', '可用外接工具')}</label>
          <div class="ws-agent-row"><span>CX</span><div><strong>${_baseAgentNames(sp).length ? escapeHtml(_baseAgentNames(sp).join('、')) : escapeHtml(_t('ws.not_set', '未设置'))}</strong><small>${_t('ws.current_agent_hint', '供会话负责人按需调用')}</small></div>
            ${window.uiButton({ label: _t('ws.adjust', '调整'), size: 'sm', className: 'ws-ability-edit', attrs: { 'data-ws': 'edit-base-agent' } })}
          </div>
        </section>
        <section class="ws-config-ability">
          <label>${_t('ws.ability_config', '能力配置')}</label>
          ${Object.keys(cap).map((k) => `
            <div class="ws-config-ability-card ${k}">
              <div class="ws-config-ability-icon">${_icon(cap[k].icon, 'ui-icon')}</div>
              <div class="ws-config-ability-content">
                <div class="ws-config-ability-title"><strong>${cap[k].label}</strong><span>${pick[k].length}</span></div>
                <div class="ws-config-ability-chips">${_configAbilityChips(k, pick[k])}</div>
              </div>
              ${window.uiButton({ label: _t('ws.adjust', '调整'), size: 'sm', className: 'ws-ability-edit', attrs: { 'data-ws': k === 'role' ? 'edit-role' : 'edit-ability', 'data-kind': k } })}
            </div>`).join('')}
        </section>
        <section class="ws-config-inline"><label>${_t('ws.main_skill', '主 Skill')}</label>
          <div class="ws-config-row">
            <span class="ws-config-value">${mainSkill ? escapeHtml(mainSkill.name) : _t('ws.no_main_skill', '未设置')}</span>
            ${window.uiButton({ label: _t('ws.choose', '选择'), size: 'sm', attrs: { 'data-ws': 'pick-main-skill' } })}
          </div>
        </section>
        <section class="ws-config-inline"><label>${_t('ws.invalid_refs', '失效引用')}</label>
          <div class="ws-config-row">
            <span class="ws-config-value">${invalidCount ? `${invalidCount} ${_t('ws.invalid_items', '项')}` : _t('ws.no_invalid', '无失效引用')}</span>
            ${invalidCount ? window.uiButton({ label: _t('ws.prune', '清理'), size: 'sm', attrs: { 'data-ws': 'prune-invalid' } }) : ''}
          </div>
        </section>
        ${(() => {
          // S5 FR-033：来源只在这里留一行，不显示版本、不提示更新。
          const origin = _spaceOrigins.get(sp.space_id);
          if (!origin) return '';
          const date = String(origin.created_at || '').slice(0, 10);
          return `<section class="ws-config-inline"><label>${_t('ws.origin', '来源')}</label>
            <div class="ws-config-row"><span class="ws-config-value" data-ws-origin="${escapeHtml(origin.template_id)}">${escapeHtml(_t('ws.origin_value', '由「{name}」模板创建 · {date}', { name: origin.template_name || origin.template_id, date }))}</span></div>
          </section>`;
        })()}
        `}
      </div>
    </aside>`;
  }

  // ── 弹窗：新建空间 ────────────────────────────────────────────────────────

  /** 已选角色（主+副）模板 bundle 并集 + 手动 extra 的合并视图（task/skill）。
   *  与提交语义一致：内置项由后端 resolveSpaceResources 按模板派生（无需 extra），
   *  手动勾选项走 extra；显示层把两者并集展示，角色多选后 Task Agent/Skill
   *  自动带出每个角色的模板内置能力，不再只显示初始预填的单一模板。 */
  function _abilityPicksWithBundle(kind) {
    const roles = _abilityPicks.role || [];
    const roleTmpls = _templates.filter((t) => roles.includes(t.templateId));
    const bundle = new Set(roleTmpls.flatMap((t) => (t.bundle
      ? (kind === 'task' ? t.bundle.agentIds : kind === 'skill' ? t.bundle.skillIds : [])
      : [])));
    const manual = (_abilityPicks[kind] || []).filter((id) => !bundle.has(id));
    return [...bundle, ...manual];
  }

  function _createAbilityChips(kind, picked) {
    if (!picked.length) return `<i>${_t('ws.not_selected', '未选择')}</i>`;
    const max = kind === 'role' ? 3 : kind === 'task' ? 2 : 3;
    const shown = picked.slice(0, max);
    const rest = picked.length - shown.length;
    return shown.map((o, i) => `<i>${kind === 'role' && i === 0 ? `<b class="ws-chip-tag">${_t('ws.primary_mark', '主')}</b>` : ''}${escapeHtml(o.name)}${_hubChipTag(kind, o.id)}</i>`).join('')
      + (rest > 0 ? `<span class="ws-chip-more" aria-label="${escapeHtml(_t('ws.more_items', '还有 {count} 项', { count: rest }))}">+${rest}</span>` : '');
  }

  function _renderCreateModal() {
    const tpl = _templates.find((t) => t.templateId === _createTemplate) || null;
    const cap = {
      role: { label: _t('ws.kind_role', '角色模板'), picked: _resolveCatalog('role', _abilityPicks.role) },
      task: { label: _t('ws.kind_task_agent', '可用助手'), picked: _resolveCatalog('task', _abilityPicksWithBundle('task')) },
      skill: { label: _t('ws.kind_skill', '可用技能'), picked: _resolveCatalog('skill', _abilityPicksWithBundle('skill')) },
    };
    // 基础 Agent 已选即 _createBaseAgents（cli type 列表），由 _baseAgentToolRow 直接渲染工具卡
    return `
    <div class="ui-modal-overlay ws-scrim" data-ws="close-create">
      <section class="ui-modal ui-modal--lg ws-dialog" role="dialog" aria-modal="true" data-ws="noop">
        <header class="ui-modal__header ws-dialog-head">
          <div><h2>${_t('ws.new_space', '新建空间')}</h2>${tpl || _createHub ? `<span>${escapeHtml(_t('ws.template_suffix', '{name}模板', { name: tpl ? tpl.name : _hubDisplayText(_createHub.template, _createHub.template.name) }))}</span>` : ''}</div>
          ${window.uiIconButton({ label: _t('ws.close', '关闭'), icon: 'x', attrs: { 'data-ws': 'close-create' } })}
        </header>
        <div class="ui-modal__body ws-dialog-body">
          ${!_configurationReady() ? _catalogStatus('configuration') : `
          <div class="ws-form-grid">
            <label class="full"><span>${_t('ws.space_name', '空间名称')} <em>${_t('ws.required', '必填')}</em></span>
              ${_formInput({ id: 'ws-create-name', value: _createName, placeholder: _t('ws.space_name_ph', '请输入空间名称'), attrs: { 'data-ws': 'create-name', maxlength: '60', autocomplete: 'off', spellcheck: 'false', 'aria-label': _t('ws.space_name', '空间名称') } })}</label>
            <label class="full"><span>${_t('ws.project_dir_label', '本地项目目录（可选）')}</span>
              <div class="ws-import-picker" data-ws="pick-project-dir" role="button" tabindex="0"
                title="${escapeHtml(_t('ws.project_dir_pick', '选择本地项目目录'))}">
                <span class="ws-import-icon">${_icon('folder', 'ui-icon')}</span>
                <span class="ws-import-name${_createProjectDir ? '' : ' is-empty'}"${_createProjectDir ? ` title="${escapeHtml(_createProjectDir)}"` : ''}>${_createProjectDir ? escapeHtml(_dirBasename(_createProjectDir)) : escapeHtml(_t('ws.project_dir_none', '未选择'))}</span>
                ${_createProjectDir
                  ? `<span class="ws-import-clear" data-ws="clear-project-dir" role="button" tabindex="0" title="${escapeHtml(_t('ws.project_dir_clear', '清除'))}">${_icon('x', 'ui-icon')}</span>
                     <span class="ws-import-change">${escapeHtml(_t('ws.project_dir_change', '更换'))}</span>`
                  : `<span class="ws-import-pick">${escapeHtml(_t('ws.project_dir_pick_short', '选择文件夹'))}</span>`}
              </div>
              <small class="ws-project-dir-hint">${escapeHtml(_t('ws.project_dir_optional_hint', '不选择时，将使用 CogSeed 为该空间创建的内部工作目录。'))}</small>
            </label>
            <div class="ws-tool-strip">
              <div class="ws-tool-strip-head"><strong>${_t('ws.collaborating_agents', '可用外接工具')}</strong><small>${_t('ws.collaborating_agents_hint', '供助手按需协作使用，不决定会话负责人')}</small></div>
              ${_baseAgentToolRow(_createBaseAgents, {
                catalog: _baseAgentCatalog,
                toggleAction: 'toggle-create-tool',
                emptyText: _baseAgentProbeError
                  ? escapeHtml(_t('ws.probe_failed', '探测失败：{reason}', { reason: _baseAgentProbeError }))
                  : escapeHtml(_t('ws.no_local_agent', '未检测到本机 Agent')),
              })}
            </div>
            <label class="full instruction"><span>${_t('ws.default_goal', '默认目标/指令')} <em>${String(_createInstruction || '').length} / ${_createHub ? 4000 : 500}</em></span>
              ${_formTextarea({ id: 'ws-create-instruction', value: _createInstruction, placeholder: _t('ws.instruction_ph', '填写空间的背景、目标、工作方式、输出要求等'), attrs: { 'data-ws': 'create-instruction', maxlength: _createHub ? '4000' : '500', rows: _createHub ? '6' : '4', 'aria-label': _t('ws.default_goal', '默认目标/指令') } })}</label>
            ${_createHub ? `<div class="full ws-hub-fill-hint" data-ws="hub-fill-hint" aria-live="polite">${_hubFillHintInner()}</div>` : ''}
          </div>
          <div class="ws-dialog-capabilities">
            <div class="ws-cap-heading">
              <div><h3>${_t('ws.ability_config', '能力配置')}</h3><p>${tpl || _createHub ? _t('ws.template_synced_hint', '空间模板已同步预置指令与推荐能力，可按需调整。') : _t('ws.custom_ability_hint', '以下配置限定空间的可用资源；每段会话由明确选择的助手负责。')}</p></div>
            </div>
            <div class="ws-cap-list">
              ${Object.keys(cap).map((k) => `
                <div class="ws-cap-row">
                  <div class="ws-cap-icon">${_icon(k === 'role' ? 'users' : k === 'task' ? 'terminal' : 'sparkles', 'ui-icon')}</div>
                  <div class="ws-cap-main">
                    <div class="ws-cap-top"><strong>${cap[k].label}</strong><span>${cap[k].picked.length}</span></div>
                    <div class="ws-chips">${_createAbilityChips(k, cap[k].picked)}</div>
                  </div>
                  ${window.uiButton({ label: _t('ws.adjust', '调整'), size: 'sm', attrs: { 'data-ws': 'open-ability', 'data-kind': k } })}
                </div>`).join('')}
            </div>
          </div>
          `}
        </div>
        <footer class="ui-modal__footer ws-dialog-foot">
          <small>${_t('ws.create_footer', '创建后进入空间；新建会话时明确负责的助手。')}</small>
          <div>
            ${window.uiButton({ label: _t('ws.cancel', '取消'), attrs: { 'data-ws': 'close-create' } })}
            ${window.uiButton({ label: _t('ws.create_space', '创建空间'), role: 'primary', disabled: !_configurationReady(), attrs: { 'data-ws': 'confirm-create' } })}
          </div>
        </footer>
      </section>
    </div>`;
  }

  // ── 弹窗：基础 Agent 多选（新建空间内；与空间设置「当前对话 Agent」同款交互）──

  function _renderCreateAgentModal() {
    const list = _baseAgentCatalog || [];
    const picks = _createBaseAgents || [];
    return `
    <div class="ui-modal-overlay ws-scrim ws-ability-scrim" data-ws="close-create-agent">
      <section class="ui-modal ws-ability-dialog" role="dialog" aria-modal="true" data-ws="noop">
        <header class="ui-modal__header ws-ability-head">
          <div><h2>${_t('ws.pick_base_agent', '选择基础 Agent')}</h2><p>${_t('ws.pick_base_agent_hint', '可多选，供主助手按需协作；不会自动成为会话负责人。')}</p></div>
          ${window.uiIconButton({ label: _t('ws.close', '关闭'), icon: 'x', attrs: { 'data-ws': 'close-create-agent' } })}
        </header>
        <div class="ui-modal__body ws-ability-main ws-ability-main-solo">
          <div class="ws-ability-pane">
            <div class="ws-option-grid">
              ${list.length ? list.map((o) => {
                const selected = picks.includes(o.id);
                return `
                <button class="ws-option-card ${selected ? 'selected' : ''}" data-ws="toggle-create-agent" data-id="${escapeHtml(o.id)}">
                  <span class="ws-check">${selected ? '✓' : ''}</span>
                  <div><strong>${escapeHtml(o.name || o.id)}</strong><p>${_t('ws.current_agent_hint', '供会话负责人按需调用')}</p></div>
                </button>`;
              }).join('') : window.uiEmptyState({ kind: 'quiet', title: _t('ws.no_local_agent', '未检测到本机 Agent') })}
            </div>
          </div>
        </div>
        <footer class="ui-modal__footer ws-ability-foot">
          <div>${picks.length ? `<span class="ws-config-hint">${_t('ws.selected_agents', '已选 {count} 个', { count: picks.length })}</span>` : ''}</div>
          <div>${picks.length ? window.uiButton({ label: _t('ws.clear', '清除'), attrs: { 'data-ws': 'clear-create-agent' } }) : ''}${window.uiButton({ label: _t('ws.cancel', '取消'), attrs: { 'data-ws': 'close-create-agent' } })}${window.uiButton({ label: _t('ws.save_choice', '保存选择'), role: 'primary', attrs: { 'data-ws': 'save-create-agent' } })}</div>
        </footer>
      </section>
    </div>`;
  }

  // ── 弹窗：能力选择 ────────────────────────────────────────────────────────

  function _renderAbilityModal() {
    const kindLabels = { role: _t('ws.kind_role', '角色模板'), task: _t('ws.kind_task_agent', '可用助手'), skill: _t('ws.kind_skill', '可用技能') };
    const kind = _abilityKind;
    const list = _abilityCatalog(kind) || [];
    // 模板 bundle 内置项：全部已选角色（主+副）模板的 bundle 并集，固定开启、不可移除
    const roleTmpls = _templates.filter((t) => (_abilityPicks.role || []).includes(t.templateId));
    const bundleIds = new Set([
      ...roleTmpls.flatMap((t) => (t.bundle ? t.bundle.agentIds : [])),
      ...roleTmpls.flatMap((t) => (t.bundle ? t.bundle.skillIds : [])),
    ]);
    // 显示层合并视图：task/skill 的内置项（角色模板 bundle 并集）也显示为已选
    // （固定开启不可移除，data-bundled 拦截点击）；role 原样取 picks。
    const picked = kind === 'role' ? (_abilityPicks.role || []) : _abilityPicksWithBundle(kind);
    return `
    <div class="ui-modal-overlay ws-scrim ws-ability-scrim" data-ws="close-ability">
      <section class="ui-modal ws-ability-dialog" role="dialog" aria-modal="true" data-ws="noop">
        <header class="ui-modal__header ws-ability-head">
          <div><h2>${_t('ws.choose_ability', '选择空间能力')}</h2><p>${_t('ws.choose_ability_hint', '角色模板提供工作背景，助手与技能属于可用资源；不替代会话负责人。')}</p></div>
          ${window.uiIconButton({ label: _t('ws.close', '关闭'), icon: 'x', attrs: { 'data-ws': 'close-ability' } })}
        </header>
        <div class="ui-modal__body ws-ability-main">
          <nav>
            ${Object.keys(kindLabels).map((k) => `<button class="${_abilityKind === k ? 'active' : ''}" data-ws="ability-tab" data-kind="${k}">${kindLabels[k]}<span>${_abilityCatalog(k).length}</span></button>`).join('')}
          </nav>
          <div class="ws-ability-pane">
            ${kind === 'role' ? `<div class="ws-ability-limit-hint">${_t('ws.role_limit_hint', '最多选择 3 个角色模板（1 主 + 2 副），首个作为主角色。')}</div>` : ''}
            ${kind === 'role'
              ? _renderRoleOptionGrid(list, picked)
              : `<div class="ws-option-grid">
              ${list.map((o) => {
                const selected = picked.includes(o.id);
                const bundled = bundleIds.has(o.id);
                return `
                <button class="ws-option-card ${selected ? 'selected' : ''}" data-ws="toggle-ability" data-kind="${kind}" data-id="${escapeHtml(o.id)}" ${bundled ? 'data-bundled="1"' : ''}>
                  <span class="ws-check">${selected ? '✓' : ''}</span>
                  <div><strong>${escapeHtml(o.name)}</strong>${bundled ? `<em>${_t('ws.template_builtin', '模板内置')}</em>` : ''}<p>${escapeHtml(o.desc)}</p></div>
                </button>`;
              }).join('')}
            </div>`}
          </div>
        </div>
        <footer class="ui-modal__footer ws-ability-foot">
          <div></div>
          <div>${window.uiButton({ label: _t('ws.cancel', '取消'), attrs: { 'data-ws': 'close-ability' } })}${window.uiButton({ label: _t('ws.save_choice', '保存选择'), role: 'primary', attrs: { 'data-ws': 'save-ability' } })}</div>
        </footer>
      </section>
    </div>`;
  }

  /** 角色 tab 专用网格：始终保持目录顺序，勾选后只在原位标记主/副角色。
   *  picks 仍是有序的（第 1 个 = 主角色）；副角色可「设为主」。 */
  function _renderRoleOptionGrid(list, picked) {
    if (!list.length) {
      return window.uiEmptyState({ kind: 'quiet', title: _t('ws.no_role_templates', '暂无可用模板') });
    }
    const card = (o) => {
      const idx = picked.indexOf(o.id);
      const isPicked = idx >= 0;
      const isPrimary = isPicked && idx === 0;
      return `
      <div class="ws-option-card ${isPicked ? 'selected' : ''} ${isPrimary ? 'is-primary' : isPicked ? 'is-secondary' : ''}" data-ws="toggle-ability" data-kind="role" data-id="${escapeHtml(o.id)}">
        <span class="ws-check">${isPicked ? '✓' : ''}</span>
        <div><strong>${escapeHtml(o.name)}</strong>${isPicked ? `<em class="ws-role-badge${isPrimary ? ' is-primary' : ''}">${isPrimary ? _t('ws.primary_role', '主角色') : _t('ws.secondary_role', '副角色')}</em>` : ''}<p>${escapeHtml(o.desc)}</p></div>
        ${isPicked && !isPrimary ? window.uiButton({ label: _t('ws.make_primary', '设为主'), size: 'sm', className: 'ws-role-primary-btn', attrs: { 'data-ws': 'make-primary', 'data-id': o.id } }) : ''}
      </div>`;
    };
    return `<div class="ws-option-grid">${list.map(card).join('')}</div>`;
  }

  // ── 空间设置抽屉配套：能力调整 / 主技能 / 失效清理 / 重命名 ─────────────

  /**
   * 「调整能力」弹窗里的能力选项卡（task agent 与 skill 两个面板共用同一张卡）。
   *
   * 选中态与模板内置标记是这里唯一的差异，逐面板各写一份控件只会让两处外观漂移
   * （此前 skill 面板用文本 `✓`、agent 面板用共享 check 图标）。
   */
  function _abilityOptionCard(o, selected, bundled) {
    return `
      <button class="ws-option-card ${selected ? 'selected' : ''}" data-ws="toggle-edit-ability" data-id="${escapeHtml(o.id)}" ${bundled ? 'data-bundled="1"' : ''}>
        <span class="ws-check">${selected ? _icon('check', '') : ''}</span>
        <div><strong>${escapeHtml(o.name)}</strong>${bundled ? `<em>${_t('ws.template_builtin', '模板内置')}</em>` : ''}<p>${escapeHtml(o.desc)}</p></div>
      </button>`;
  }

  /** 详情页「调整」能力弹窗（task/skill；角色只读，新建时定）。模板 bundle 固定，extra 可勾选。 */
  function _renderEditAbilityModal() {
    const kind = _editAbilityKind;
    const list = _abilityCatalog(kind) || [];
    const sp = _space();
    const tmpls = _templates.filter((t) => t && sp && (t.templateId === sp.primary_template_id || t.templateId === sp.template_id
      || (sp.secondary_template_ids || []).includes(t.templateId)));
    const bundleIds = new Set(tmpls.flatMap((t) => (t.bundle
      ? (kind === 'task' ? t.bundle.agentIds : t.bundle.skillIds) : [])));
    const picked = _editAbilityPicks || [];
    const kindLabel = kind === 'task' ? _t('ws.kind_task_agent', '可用助手') : _t('ws.kind_skill', '可用技能');
    const body = kind === 'skill'
      ? _renderEditSkillPicker(list, picked, bundleIds)
      : `<div class="ws-ability-pane"><div class="ws-option-grid">
          ${list.map((o) => {
            const selected = picked.includes(o.id);
            const bundled = bundleIds.has(o.id);
            return _abilityOptionCard(o, selected, bundled);
          }).join('')}
        </div></div>`;
    return `
    <div class="ui-modal-overlay ws-scrim ws-ability-scrim" data-ws="close-edit-ability">
      <section class="ui-modal ws-ability-dialog" role="dialog" aria-modal="true" data-ws="noop">
        <header class="ui-modal__header ws-ability-head">
          <div><h2>${_t('ws.adjust_ability', '调整空间能力')}</h2><p>${_t('ws.adjust_ability_hint', '{kind}：模板内置项固定开启，额外勾选的内容会写入空间扩充配置。', { kind: kindLabel })}</p></div>
          ${window.uiIconButton({ label: _t('ws.close', '关闭'), icon: 'x', attrs: { 'data-ws': 'close-edit-ability' } })}
        </header>
        <div class="ui-modal__body ws-ability-main ws-ability-main-solo">
          ${body}
        </div>
        <footer class="ui-modal__footer ws-ability-foot">
          <div>${kind === 'skill' ? `<span class="ws-config-hint">${_t('ws.selected_skills', '已选 {count} 个 Skill', { count: picked.length })}</span>` : ''}</div>
          <div>${window.uiButton({ label: _t('ws.cancel', '取消'), attrs: { 'data-ws': 'close-edit-ability' } })}${window.uiButton({ label: _t('ws.save_choice', '保存选择'), role: 'primary', attrs: { 'data-ws': 'save-edit-ability' } })}</div>
        </footer>
      </section>
    </div>`;
  }

  function _renderEditSkillPicker(list, picked, bundleIds) {
    const query = String(_editSkillQuery || '').trim().toLocaleLowerCase();
    const categoryCounts = new Map();
    for (const skill of list) {
      const code = _workspaceSkillCategoryCode(skill);
      categoryCounts.set(code, (categoryCounts.get(code) || 0) + 1);
    }
    const categories = _WORKSPACE_SKILL_CATEGORY_ORDER.filter((code) => categoryCounts.has(code));
    if (_editSkillCategory && !categoryCounts.has(_editSkillCategory)) _editSkillCategory = '';
    const visible = list
      .filter((skill) => !_editSkillCategory || _workspaceSkillCategoryCode(skill) === _editSkillCategory)
      .filter((skill) => !query || `${skill.name || ''} ${skill.id || ''} ${skill.desc || ''}`.toLocaleLowerCase().includes(query))
      .slice()
      .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id), typeof getLang === 'function' && getLang() === 'zh' ? 'zh' : 'en'));
    return `
      <div class="ws-skill-picker">
        <div class="ws-skill-picker-search">
          <span class="ws-skill-picker-search-icon">${_icon('search', 'ui-icon')}</span>
          ${_formInput({ id: 'ws-edit-skill-search', type: 'search', value: _editSkillQuery, placeholder: _t('ws.skill_search_placeholder', '搜索名称、用途或关键词'), attrs: { 'data-ws': 'edit-skill-search', autocomplete: 'off', spellcheck: 'false', 'aria-label': _t('ws.skill_search_aria', '搜索 Skill') } })}
        </div>
        <div class="ws-skill-picker-content">
          <nav class="ws-skill-category-nav" aria-label="${escapeHtml(_t('ws.skill_category_filter', 'Skill 分类'))}">
            ${window.uiChip({
              label: _t('ws.skill_category_all', '全部'),
              count: list.length,
              selected: !_editSkillCategory,
              attrs: { 'data-ws': 'edit-skill-category', 'data-category': '' },
            })}
            ${categories.map((code) => window.uiChip({
              label: _workspaceSkillCategoryLabel(code),
              count: categoryCounts.get(code),
              selected: _editSkillCategory === code,
              attrs: { 'data-ws': 'edit-skill-category', 'data-category': code },
            })).join('')}
          </nav>
          <div class="ws-ability-pane ws-skill-picker-results" aria-live="polite">
            <div class="ws-skill-picker-result-count">${_t('ws.skill_result_count', '{count} 个 Skill', { count: visible.length })}</div>
            <div class="ws-option-grid">
              ${visible.length ? visible.map((o) => {
                const selected = picked.includes(o.id);
                const bundled = bundleIds.has(o.id);
                return _abilityOptionCard(o, selected, bundled);
              }).join('') : window.uiEmptyState({ kind: 'quiet', title: _t('ws.skill_no_match', '没有匹配的 Skill') })}
            </div>
          </div>
        </div>
      </div>`;
  }

  /** 主技能选择弹窗（skills.list；单选，支持清除）。 */
  function _renderMainSkillModal() {
    const sp = _space();
    const current = (sp && sp.main_skill_ref) ? sp.main_skill_ref.asset_id : '';
    const list = (_skillCatalog || []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
    return `
    <div class="ui-modal-overlay ws-scrim ws-ability-scrim" data-ws="close-main-skill">
      <section class="ui-modal ws-ability-dialog" role="dialog" aria-modal="true" data-ws="noop">
        <header class="ui-modal__header ws-ability-head">
          <div><h2>${_t('ws.pick_main_skill', '选择主 Skill')}</h2><p>${_t('ws.pick_main_skill_hint', '主 Skill 作为空间的核心能力入口（可选）。')}</p></div>
          ${window.uiIconButton({ label: _t('ws.close', '关闭'), icon: 'x', attrs: { 'data-ws': 'close-main-skill' } })}
        </header>
        <div class="ui-modal__body ws-ability-main ws-ability-main-solo">
          <div class="ws-ability-pane">
            <div class="ws-option-grid">
              ${list.map((o) => {
                const selected = o.id === current;
                return `
                <button class="ws-option-card ${selected ? 'selected' : ''}" data-ws="pick-skill" data-id="${escapeHtml(o.id)}" data-name="${escapeHtml(o.name || o.id)}">
                  <span class="ws-check">${selected ? '✓' : ''}</span>
                  <div><strong>${escapeHtml(o.name || o.id)}</strong><p>${escapeHtml(o.desc || '')}</p></div>
                </button>`;
              }).join('')}
            </div>
          </div>
        </div>
        <footer class="ui-modal__footer ws-ability-foot">
          <div></div>
          <div>${current ? window.uiButton({ label: _t('ws.clear', '清除'), attrs: { 'data-ws': 'clear-main-skill' } }) : ''}${window.uiButton({ label: _t('ws.cancel', '取消'), attrs: { 'data-ws': 'close-main-skill' } })}</div>
        </footer>
      </section>
    </div>`;
  }

  /** 当前对话 Agent 选择弹窗（base_agents，多选，支持清空）。 */
  function _renderBaseAgentModal() {
    const list = _baseAgentCatalog || [];
    const picks = _baseAgentEditPicks || [];
    return `
    <div class="ui-modal-overlay ws-scrim ws-ability-scrim" data-ws="close-base-agent">
      <section class="ui-modal ws-ability-dialog" role="dialog" aria-modal="true" data-ws="noop">
        <header class="ui-modal__header ws-ability-head">
          <div><h2>${_t('ws.pick_base_agent', '选择可用外接工具')}</h2><p>${_t('ws.pick_base_agent_hint', '可多选，供主助手按需协作；不会自动成为会话负责人。')}</p></div>
          ${window.uiIconButton({ label: _t('ws.close', '关闭'), icon: 'x', attrs: { 'data-ws': 'close-base-agent' } })}
        </header>
        <div class="ui-modal__body ws-ability-main ws-ability-main-solo">
          <div class="ws-ability-pane">
            <div class="ws-option-grid">
              ${list.length ? list.map((o) => {
                const selected = picks.includes(o.id);
                return `
                <button class="ws-option-card ${selected ? 'selected' : ''}" data-ws="toggle-base-agent" data-id="${escapeHtml(o.id)}">
                  <span class="ws-check">${selected ? '✓' : ''}</span>
                  <div><strong>${escapeHtml(o.name || o.id)}</strong><p>${_t('ws.current_agent_hint', '供会话负责人按需调用')}</p></div>
                </button>`;
              }).join('') : window.uiEmptyState({ kind: 'quiet', title: _t('ws.no_local_agent', '未检测到本机 Agent') })}
            </div>
          </div>
        </div>
        <footer class="ui-modal__footer ws-ability-foot">
          <div>${picks.length ? `<span class="ws-config-hint">${_t('ws.selected_agents', '已选 {count} 个', { count: picks.length })}</span>` : ''}</div>
          <div>${picks.length ? window.uiButton({ label: _t('ws.clear', '清除'), attrs: { 'data-ws': 'clear-base-agent' } }) : ''}${window.uiButton({ label: _t('ws.cancel', '取消'), attrs: { 'data-ws': 'close-base-agent' } })}${window.uiButton({ label: _t('ws.save_choice', '保存选择'), role: 'primary', attrs: { 'data-ws': 'save-base-agent' } })}</div>
        </footer>
      </section>
    </div>`;
  }

  /** 角色（主模板）选择弹窗：单选 primary_template_id，决定空间工作视角与默认能力。 */
  function _renderRoleModal() {
    const sp = _space();
    const current = sp ? (sp.primary_template_id || sp.template_id || '') : '';
    const list = _templates || [];
    return `
    <div class="ui-modal-overlay ws-scrim ws-ability-scrim" data-ws="close-role">
      <section class="ui-modal ws-ability-dialog" role="dialog" aria-modal="true" data-ws="noop">
        <header class="ui-modal__header ws-ability-head">
          <div><h2>${_t('ws.pick_role', '选择角色')}</h2><p>${_t('ws.pick_role_hint', '角色决定空间的工作视角与默认能力，模板预置的指令与能力会随角色变化。')}</p></div>
          ${window.uiIconButton({ label: _t('ws.close', '关闭'), icon: 'x', attrs: { 'data-ws': 'close-role' } })}
        </header>
        <div class="ui-modal__body ws-ability-main ws-ability-main-solo">
          <div class="ws-ability-pane">
            <div class="ws-option-grid">
              ${list.length ? list.map((o) => {
                const selected = o.templateId === current;
                return `
                <button class="ws-option-card ${selected ? 'selected' : ''}" data-ws="pick-role" data-id="${escapeHtml(o.templateId)}">
                  <span class="ws-check">${selected ? '✓' : ''}</span>
                  <div><strong>${escapeHtml(o.name || o.templateId)}</strong>${o.description ? `<p>${escapeHtml(o.description)}</p>` : ''}</div>
                </button>`;
              }).join('') : window.uiEmptyState({ kind: 'quiet', title: _t('ws.no_role_templates', '暂无可用模板') })}
            </div>
          </div>
        </div>
        <footer class="ui-modal__footer ws-ability-foot">
          <div></div>
          <div>${window.uiButton({ label: _t('ws.cancel', '取消'), attrs: { 'data-ws': 'close-role' } })}</div>
        </footer>
      </section>
    </div>`;
  }

  /** 打开详情页能力调整：预选 = 模板 bundle ∪ extra。 */
  function _openEditAbility(kind) {
    const sp = _space();
    if (!sp) return;
    _editAbilityKind = kind;
    const tmpls = _templates.filter((t) => t && (t.templateId === sp.primary_template_id || t.templateId === sp.template_id
      || (sp.secondary_template_ids || []).includes(t.templateId)));
    const bundleIds = new Set(tmpls.flatMap((t) => (t.bundle
      ? (kind === 'task' ? t.bundle.agentIds : t.bundle.skillIds) : [])));
    const extras = kind === 'task' ? (sp.extra_agents || []) : (sp.extra_skills || []);
    _editAbilityPicks = [...new Set([...bundleIds, ...extras])];
    _editAbilityBefore = extras.slice();
    _editSkillQuery = '';
    _editSkillCategory = '';
    _editAbilityOpen = true;
    _reRender();
  }

  /** 保存能力调整：diff extra → spaces.resources.add/remove。内部 kind（task/skill）映射为 IPC kind（agent/skill）。 */
  async function _saveEditAbility() {
    const sp = _space();
    if (!sp) return;
    const kind = _editAbilityKind;
    // IPC 契约只接受 'agent' | 'skill'；内部 UI 语义 task（Task Agent 分组）映射为 agent。
    const ipcKind = kind === 'task' ? 'agent' : kind;
    const tmpls = _templates.filter((t) => t && (t.templateId === sp.primary_template_id || t.templateId === sp.template_id
      || (sp.secondary_template_ids || []).includes(t.templateId)));
    const bundleIds = new Set(tmpls.flatMap((t) => (t.bundle
      ? (kind === 'task' ? t.bundle.agentIds : t.bundle.skillIds) : [])));
    const nextExtras = (_editAbilityPicks || []).filter((id) => !bundleIds.has(id));
    const beforeSet = new Set(_editAbilityBefore || []);
    const nextSet = new Set(nextExtras);
    // 移除
    for (const id of _editAbilityBefore || []) {
      if (!nextSet.has(id)) {
        const res = await _invoke('spaces.resources.remove', { spaceId: sp.space_id, kind: ipcKind, id });
        if (res.error) { _stub(_t('ws.save_failed', '保存失败：{reason}', { reason: res.error })); return; }
      }
    }
    // 新增
    for (const id of nextExtras) {
      if (!beforeSet.has(id)) {
        const res = await _invoke('spaces.resources.add', { spaceId: sp.space_id, kind: ipcKind, id });
        if (res.error) { _stub(_t('ws.save_failed', '保存失败：{reason}', { reason: res.error })); return; }
      }
    }
    _editAbilityOpen = false;
    await _loadData();
    if (_detailSpaceId) await _loadSpaceDetail(_detailSpaceId);
    _reRender();
    if (typeof uiToast === 'function') uiToast(_t('ws.saved', '已保存'), { variant: 'success' });
  }

  /** 保存当前对话 Agent 列表（spaces.update base_agents；空数组 = 清除）。 */
  async function _saveBaseAgents(picks) {
    const sp = _space();
    if (!sp) return;
    const res = await _invoke('spaces.update', { spaceId: sp.space_id, base_agents: (picks || []).filter(Boolean) });
    if (res.error) { _stub(_t('ws.save_failed', '保存失败：{reason}', { reason: res.error })); return; }
    _baseAgentEditOpen = false;
    await _loadData();
    if (_detailSpaceId) await _loadSpaceDetail(_detailSpaceId);
    _reRender();
    if (typeof uiToast === 'function') uiToast(_t('ws.saved', '已保存'), { variant: 'success' });
  }

  /** 保存角色（spaces.update template_id = 主模板）。 */
  async function _saveRole(templateId) {
    const sp = _space();
    if (!sp || !templateId) return;
    const res = await _invoke('spaces.update', { spaceId: sp.space_id, template_id: templateId });
    if (res.error) { _stub(_t('ws.save_failed', '保存失败：{reason}', { reason: res.error })); return; }
    _roleEditOpen = false;
    await _loadData();
    if (_detailSpaceId) await _loadSpaceDetail(_detailSpaceId);
    _reRender();
    if (typeof uiToast === 'function') uiToast(_t('ws.saved', '已保存'), { variant: 'success' });
  }

  /** 保存指令（spaces.instructions.set）。 */
  async function _saveConfigInstructions() {
    const sp = _space();
    if (!sp) return;
    const content = String(_configInstructionsDraft !== null ? _configInstructionsDraft : (sp.instructions || '')).trim();
    const res = await _invoke('spaces.instructions.set', { spaceId: sp.space_id, content });
    if (res.error) { _stub(_t('ws.save_failed', '保存失败：{reason}', { reason: res.error })); return; }
    _configInstructionsDraft = null;
    await _loadData();
    _reRender();
    if (typeof uiToast === 'function') uiToast(_t('ws.saved', '已保存'), { variant: 'success' });
  }

  /** 选择主技能 → spaces.update main_skill_ref。 */
  async function _saveMainSkill(skillId, name) {
    const sp = _space();
    if (!sp) return;
    const skill = (_skillCatalog || []).find((s) => s.id === skillId);
    const ref = skill
      ? { asset_id: skillId, version: String(skill.version || '1.0.0') }
      : { asset_id: skillId, version: '1.0.0' };
    const res = await _invoke('spaces.update', { spaceId: sp.space_id, main_skill_ref: ref });
    if (res.error) { _stub(_t('ws.save_failed', '保存失败：{reason}', { reason: res.error })); return; }
    _mainSkillOpen = false;
    await _loadData();
    _reRender();
    void name;
  }

  /** 清除主技能。 */
  async function _clearMainSkill() {
    const sp = _space();
    if (!sp) return;
    await _invoke('spaces.update', { spaceId: sp.space_id, main_skill_ref: null });
    _mainSkillOpen = false;
    await _loadData();
    _reRender();
  }

  /** 清理失效引用。 */
  async function _pruneInvalidRefs() {
    const sp = _space();
    if (!sp) return;
    const res = await _invoke('spaces.resources.pruneInvalid', { spaceId: sp.space_id });
    if (res.error) { _stub(_t('ws.prune_failed', '清理失败：{reason}', { reason: res.error })); return; }
    await _loadData();
    _reRender();
    if (typeof uiToast === 'function') uiToast(_t('ws.pruned', '已清理失效引用'), { variant: 'success' });
  }

  /** 品牌化确认/输入弹层（dialogs.js 全局组件；缺失时回退原生，兜底可用）。 */
  async function _wsConfirmDanger(opts) {
    if (typeof uiConfirmDanger === 'function') return uiConfirmDanger(opts);
    return typeof confirm === 'function' && confirm(opts && opts.message ? opts.message : '');
  }
  async function _wsConfirm(opts) {
    if (typeof uiConfirm === 'function') return uiConfirm(opts);
    const msg = opts && typeof opts === 'object' ? opts.message : String(opts || '');
    return typeof confirm === 'function' && confirm(msg);
  }
  async function _wsPrompt(message, defaultValue) {
    if (typeof uiPrompt === 'function') return uiPrompt(message, defaultValue);
    return typeof prompt === 'function' ? prompt(message, defaultValue) : null;
  }

  /** 重命名空间。 */
  async function _renameSpace() {
    const sp = _space();
    if (!sp) return;
    const currentName = _spaceDisplayName(sp);
    const next = await _wsPrompt(_t('ws.rename_prompt', '新的空间名称：'), currentName);
    if (next === null || next === undefined) return;
    const name = String(next || '').trim();
    if (!name || name === currentName) return;
    const res = await _invoke('spaces.update', { spaceId: sp.space_id, name });
    if (res.error) {
      const reason = res.error === 'name_dup' ? _t('ws.name_exists', '名称已存在') : res.error;
      _stub(_t('ws.rename_failed', '重命名失败：{reason}', { reason }));
      return;
    }
    await _loadData();
    _reRender();
  }

  // ── 事件绑定 ──────────────────────────────────────────────────────────────

  let _moreMenuDismissBound = false;
  let _artGlobalBound = false; // 产物页全局监听只注册一次
  /** 点击卡片外关闭「更多」菜单（只注册一次，避免 _bind 重复叠加监听）。 */
  function _bindMoreMenuDismiss() {
    if (_moreMenuDismissBound) return;
    _moreMenuDismissBound = true;
    document.addEventListener('click', (e) => {
      if (!(e.target instanceof Element) || !e.target.closest('.ws-more')) {
        document.querySelectorAll('.ws-more-menu').forEach((m) => { m.hidden = true; });
      }
    });
  }

  /** 产物页全局监听（只注册一次）：点击别处收起「更多」菜单；Escape 关闭抽屉/菜单。 */
  function _bindArtifactGlobal() {
    if (_artGlobalBound) return;
    _artGlobalBound = true;
    // 产物交互事件委托（capture 阶段：drawer 内层 stopPropagation 不影响分发；
    // 虚拟滚动窗口行是增量渲染的，不能逐行绑监听）。
    document.addEventListener('click', (e) => {
      const t = e.target instanceof Element ? e.target : null;
      if (t) {
        const moreBtn = t.closest('[data-ws="art-more"]');
        if (moreBtn) { e.stopPropagation(); _toggleArtMenu(moreBtn); return; }
        const openBtn = t.closest('[data-ws="art-open"]');
        if (openBtn) { e.stopPropagation(); _openArtifactDrawer(openBtn.dataset.id); return; }
        const actionBtn = t.closest('[data-ws="art-action"]');
        if (actionBtn) { e.stopPropagation(); _closeArtMenus(); void _runArtifactAction(actionBtn.dataset.action, actionBtn.dataset.id); return; }
        const drawerAction = t.closest('[data-ws="art-drawer-action"]');
        if (drawerAction) { void _runArtifactAction(drawerAction.dataset.action, drawerAction.dataset.id); return; }
        const drawerClose = t.closest('[data-ws="art-drawer-close"]');
        if (drawerClose) { _closeArtifactDrawer(); return; }
        const viewBtn = t.closest('[data-ws="art-view"]');
        if (viewBtn) { _artifactView = viewBtn.dataset.view; _resetArtScroll(); _reRender(); return; }
        const filterBtn = t.closest('[data-ws="artifact-filter"]');
        if (filterBtn) { _artifactFilter = filterBtn.dataset.type; _resetArtScroll(); _reRender(); return; }
        const row = t.closest('[data-ws="art-row-open"]');
        if (row && !t.closest('button')) { _openArtifactDrawer(row.dataset.id); return; }
      }
      // 点击别处收起「更多」菜单
      if (!t || !t.closest('[data-ws="art-more"], .ws-art-more-menu')) _closeArtMenus();
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        _closeArtMenus();
        if (_artDrawerId) _closeArtifactDrawer();
        return;
      }
      // 更多菜单键盘导航（↑↓ 循环 / Home / End）
      if (_handleArtMenuKeys(e)) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const t = e.target instanceof Element ? e.target : null;
      if (!t) return;
      const row = t.closest('[data-ws="art-row-open"]');
      if (row && !t.closest('button')) { e.preventDefault(); _openArtifactDrawer(row.dataset.id); }
    }, true);
    _bindArtScroll();
  }

  function _bind(root) {
    _bindMoreMenuDismiss();
    _bindArtifactGlobal();
    // 弹窗内层：阻止冒泡到 scrim（否则点 dialog 内部会触发关闭）
    root.querySelectorAll('[data-ws="noop"]').forEach((el) => el.addEventListener('click', (e) => e.stopPropagation()));

    // 加载失败重试
    root.querySelectorAll('[data-ws="retry-load"]').forEach((el) => el.addEventListener('click', () => renderWorkspace({ force: true })));
    root.querySelectorAll('[data-ws="retry-catalog"]').forEach((el) => el.addEventListener('click', () => {
      if (el.dataset.catalog === 'configuration') _ensureConfigurationCatalogs();
      else void _loadCatalog(el.dataset.catalog);
    }));
    root.querySelectorAll('[data-ws="retry-detail"]').forEach((el) => el.addEventListener('click', () => {
      _detailLoadedFor = null;
      void _loadSpaceDetail(_detailSpaceId);
    }));

    // 空间中心
    root.querySelectorAll('[data-ws="create-space"]').forEach((el) => el.addEventListener('click', () => _openCreate(null)));
    root.querySelectorAll('[data-ws="clear-center-search"]').forEach((el) => el.addEventListener('click', () => { _centerSearch = ''; _reRender(); }));
    root.querySelectorAll('[data-ws="open-space"]').forEach((el) => el.addEventListener('click', () => _go('space', { spaceId: el.dataset.space })));
    root.querySelectorAll('[data-ws="continue"]').forEach((el) => el.addEventListener('click', () => _go('space', { spaceId: el.dataset.space })));
    root.querySelectorAll('[data-ws="create-from-tpl"], [data-ws="use-tpl"]').forEach((el) => el.addEventListener('click', () => _openCreate(el.dataset.tpl)));
    root.querySelectorAll('[data-ws="create-from-hub"], [data-ws="use-hub-tpl"]').forEach((el) => el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (el.disabled) return;
      void _openCreateFromHub(el.dataset.hubTpl);
    }));
    root.querySelectorAll('[data-ws="create-from-scene"], [data-ws="use-scene"]').forEach((el) => el.addEventListener('click', () => {
      _openCreateFromScene(_scenarios.find((s) => s.scenarioId === el.dataset.scene));
    }));
    root.querySelectorAll('[data-ws="space-more"]').forEach((el) => el.addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = el.parentElement && el.parentElement.querySelector('.ws-more-menu');
      const wasOpen = menu && !menu.hidden;
      // 关掉其它已开菜单
      root.querySelectorAll('.ws-more-menu').forEach((m) => { m.hidden = true; });
      if (menu && !wasOpen) menu.hidden = false;
    }));
    // 空间卡「⋯」→ 重命名（品牌化输入弹层，替代原生 prompt）
    root.querySelectorAll('[data-ws="rename-space"]').forEach((el) => el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const sid = el.dataset.space;
      if (!sid) return;
      const sp = _spaces.find((s) => s.space_id === sid);
      const currentName = _spaceDisplayName(sp);
      const next = await _wsPrompt(_t('ws.rename_prompt', '新的空间名称：'), currentName);
      if (next === null || next === undefined) return;
      const name = String(next || '').trim();
      if (!name || (sp && name === currentName)) return;
      const res = await _invoke('spaces.update', { spaceId: sid, name });
      if (res.error) {
        const reason = res.error === 'name_dup' ? _t('ws.name_exists', '名称已存在') : res.error;
        _stub(_t('ws.rename_failed', '重命名失败：{reason}', { reason }));
        return;
      }
      await _loadData();
      _reRender();
      if (typeof window.invalidateSidebarSpaces === 'function') window.invalidateSidebarSpaces();
    }));
    // 空间卡「⋯」→ 删除空间（空间内任务移到「最近任务」，会话不删）
    root.querySelectorAll('[data-ws="delete-space"]').forEach((el) => el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const sid = el.dataset.space;
      if (!sid) return;
      const sp = _spaces.find((s) => s.space_id === sid);
      const name = (sp && _spaceDisplayName(sp)) || sid;
      // 任务数：查该空间会话（删除后落到最近任务）
      const listRes = await _invoke('spaces.conversations.list', { spaceId: sid });
      const count = Array.isArray(listRes.conversations) ? listRes.conversations.length : 0;
      const ok = await _wsConfirmDanger({
        title: _t('ws.delete_space_confirm_title', '删除空间'),
        message: _t('ws.delete_space_confirm', '删除空间「{name}」？空间内 {count} 个任务将移到「最近任务」，会话本身不会被删除。', { name, count }),
        dangerLabel: _t('ws.delete_space_confirm_btn', '删除空间'),
      });
      if (!ok) return;
      const delRes = await _invoke('spaces.delete', { spaceId: sid });
      if (delRes.error) { _stub(_t('ws.delete_space_failed', '删除空间失败：{reason}', { reason: delRes.error })); return; }
      // 刷新空间列表；若详情正指向被删空间则重置
      if (_detailSpaceId === sid) _detailSpaceId = null;
      await _loadData();
      _view = 'center';
      _reRender();
      // 侧栏同步：本地 conversations 数组里该空间会话的 space_id 清掉（后端已清，
      // 不更新本地会残留「已删空间组」），并失效侧栏空间缓存
      if (typeof conversations !== 'undefined' && Array.isArray(conversations)) {
        for (const c of conversations) {
          if (c && c.space_id === sid) delete c.space_id;
        }
      }
      if (typeof renderConversationList === 'function') renderConversationList();
      if (typeof window.invalidateSidebarSpaces === 'function') window.invalidateSidebarSpaces();
      if (typeof uiToast === 'function') uiToast(_t('ws.delete_space_done', '空间已删除，任务已移到「最近任务」'), { variant: 'success' });
    }));
    const cs = root.querySelector('[data-ws="center-search"]');
    if (cs) cs.addEventListener('input', () => { _centerSearch = cs.value; _debouncedSearchReRender(); });
    const sharedSelectHost = root.querySelector('[data-ui-select]');
    if (sharedSelectHost && typeof window.hydrateUiFormSelects === 'function') {
      window.hydrateUiFormSelects(root, {
        'ws-center-sort': (value) => { _centerSort = value; _reRender(); },
        'ws-art-source-filter': (value) => { _artifactSource = value; _resetArtScroll(); _reRender(); },
        'ws-art-group-mode': (value) => { _artifactGroup = value; _resetArtScroll(); _reRender(); },
        'ws-art-sort-mode': (value) => { _artifactSort = value; _resetArtScroll(); _reRender(); },
      });
    } else {
      const sortSel = root.querySelector('[data-ws="center-sort"]');
      if (sortSel) sortSel.addEventListener('change', () => { _centerSort = sortSel.value; _reRender(); });
    }

    // 空间详情
    const spaceTabs = Array.from(root.querySelectorAll('[data-ws="space-tab"]'));
    spaceTabs.forEach((el) => {
      el.addEventListener('click', () => _activateSpaceTab(el.dataset.tab, { restoreFocus: true }));
      el.addEventListener('keydown', (event) => _handleSpaceTabKey(event, el, spaceTabs));
    });
    // 空间详情「返回空间中心」（返回上级）
    root.querySelectorAll('[data-ws="back-to-center"]').forEach((el) => el.addEventListener('click', () => _go('center')));
    root.querySelectorAll('[data-ws="space-settings"]').forEach((el) => el.addEventListener('click', () => {
      _configOpen = !_configOpen;
      if (_configOpen) { _ensureConfigurationCatalogs(); void _loadSpaceOrigin(_detailSpaceId); }
      _reRender();
    }));
    root.querySelectorAll('[data-ws="config-close"]').forEach((el) => el.addEventListener('click', () => { _configOpen = false; _reRender(); }));
    // ── 空间设置抽屉（可编辑）──
    const ci = root.querySelector('[data-ws="config-instructions"]');
    if (ci) ci.addEventListener('input', () => { _configInstructionsDraft = ci.value; });
    root.querySelectorAll('[data-ws="save-instructions"]').forEach((el) => el.addEventListener('click', () => _saveConfigInstructions()));
    root.querySelectorAll('[data-ws="edit-ability"]').forEach((el) => el.addEventListener('click', () => _openEditAbility(el.dataset.kind)));
    root.querySelectorAll('[data-ws="pick-main-skill"]').forEach((el) => el.addEventListener('click', () => { _mainSkillOpen = true; _reRender(); }));
    root.querySelectorAll('[data-ws="prune-invalid"]').forEach((el) => el.addEventListener('click', () => _pruneInvalidRefs()));
    // ── 当前对话 Agent / 角色选择弹窗 ──
    root.querySelectorAll('[data-ws="edit-base-agent"]').forEach((el) => el.addEventListener('click', () => {
      const sp = _space();
      _baseAgentEditPicks = sp ? (Array.isArray(sp.base_agents) && sp.base_agents.length ? sp.base_agents.slice() : (sp.base_agent ? [sp.base_agent] : [])) : [];
      _baseAgentEditOpen = true;
      _reRender();
    }));
    root.querySelectorAll('[data-ws="close-base-agent"]').forEach((el) => el.addEventListener('click', () => { _baseAgentEditOpen = false; _reRender(); }));
    root.querySelectorAll('[data-ws="toggle-base-agent"]').forEach((el) => el.addEventListener('click', () => {
      const id = el.dataset.id;
      const picks = _baseAgentEditPicks || [];
      _baseAgentEditPicks = picks.includes(id) ? picks.filter((x) => x !== id) : [...picks, id];
      _reRender();
    }));
    root.querySelectorAll('[data-ws="save-base-agent"]').forEach((el) => el.addEventListener('click', () => _saveBaseAgents(_baseAgentEditPicks)));
    root.querySelectorAll('[data-ws="clear-base-agent"]').forEach((el) => el.addEventListener('click', () => _saveBaseAgents([])));
    root.querySelectorAll('[data-ws="edit-role"]').forEach((el) => el.addEventListener('click', () => { _roleEditOpen = true; _reRender(); }));
    root.querySelectorAll('[data-ws="close-role"]').forEach((el) => el.addEventListener('click', () => { _roleEditOpen = false; _reRender(); }));
    root.querySelectorAll('[data-ws="pick-role"]').forEach((el) => el.addEventListener('click', () => _saveRole(el.dataset.id)));
    // ── 详情页能力调整弹窗 ──
    root.querySelectorAll('[data-ws="close-edit-ability"]').forEach((el) => el.addEventListener('click', () => { _editAbilityOpen = false; _reRender(); }));
    root.querySelectorAll('[data-ws="toggle-edit-ability"]').forEach((el) => el.addEventListener('click', () => {
      if (el.dataset.bundled) return; // 模板内置固定开启
      const id = el.dataset.id;
      const picks = _editAbilityPicks || [];
      _editAbilityPicks = picks.includes(id) ? picks.filter((x) => x !== id) : [...picks, id];
      _reRender();
    }));
    root.querySelectorAll('[data-ws="edit-skill-category"]').forEach((el) => el.addEventListener('click', () => {
      _editSkillCategory = el.dataset.category || '';
      _reRender();
    }));
    const editSkillSearch = root.querySelector('[data-ws="edit-skill-search"]');
    if (editSkillSearch) editSkillSearch.addEventListener('input', () => {
      _editSkillQuery = editSkillSearch.value;
      _debouncedSearchReRender();
    });
    root.querySelectorAll('[data-ws="save-edit-ability"]').forEach((el) => el.addEventListener('click', () => _saveEditAbility()));
    // ── 主技能弹窗 ──
    root.querySelectorAll('[data-ws="close-main-skill"]').forEach((el) => el.addEventListener('click', () => { _mainSkillOpen = false; _reRender(); }));
    root.querySelectorAll('[data-ws="pick-skill"]').forEach((el) => el.addEventListener('click', () => _saveMainSkill(el.dataset.id, el.dataset.name)));
    root.querySelectorAll('[data-ws="clear-main-skill"]').forEach((el) => el.addEventListener('click', () => _clearMainSkill()));
    // 「新建任务」→ 在该空间建新会话并跳到标准会话对话框（与主对话同一 composer）
    root.querySelectorAll('[data-ws="new-task"]').forEach((el) => el.addEventListener('click', () => _startNewTask(_detailSpaceId)));
    // 任务行 → 打开真实会话
    root.querySelectorAll('[data-ws="open-task"]').forEach((el) => el.addEventListener('click', () => {
      const cid = el.dataset.session;
      if (cid && typeof setView === 'function') setView('conversation', cid);
    }));

    // 任务行「更多」→ 移出空间（解绑会话，回普通列表；品牌化确认，非破坏性）
    root.querySelectorAll('[data-ws="task-more"]').forEach((el) => el.addEventListener('click', async (e) => {
      e.stopPropagation(); // 行本身是 open-task 按钮，避免触发打开会话
      const cid = el.dataset.cid;
      if (!cid || !_detailSpaceId) return;
      const ok = await _wsConfirm({
        message: _t('ws.task_unbind_confirm', '把该任务移出当前空间？会话保留，但不再计入该空间的任务列表。'),
        okLabel: _t('ws.task_unbind_btn', '移出空间'),
      });
      if (!ok) return;
      _unbindTaskFromSpace(cid, _detailSpaceId);
    }));
    root.querySelectorAll('[data-ws="ref-tab"]').forEach((el) => el.addEventListener('click', () => { _refPickerKind = el.dataset.kind; _reRender(); }));
    root.querySelectorAll('[data-ws="close-ref"]').forEach((el) => el.addEventListener('click', () => { _refPickerOpen = false; _reRender(); }));
    root.querySelectorAll('[data-ws="toggle-ref"]').forEach((el) => el.addEventListener('click', () => _toggleRef(el.dataset.kind, el.dataset.id)));
    root.querySelectorAll('[data-ws="save-ref"]').forEach((el) => el.addEventListener('click', () => _saveRefPicker()));
    const refSearch = root.querySelector('[data-ws="ref-search"]');
    if (refSearch) refSearch.addEventListener('input', () => { _refSearch = refSearch.value; _debouncedSearchReRender(); });
    root.querySelectorAll('[data-ws="asset-filter"]').forEach((el) => el.addEventListener('click', () => { _assetFilter = el.dataset.type; _reRender(); }));
    // ── 产物页查找工具栏（行级交互已改为 document 级事件委托）──
    // 搜索输入走「增量刷新」：工具栏与输入框原地不动（保焦点/光标/中文输入法），
    // 只重建结果区与汇总；过滤 200+ 条是亚毫秒级，无需防抖，即时反馈。
    const artSearch = root.querySelector('[data-ws="art-search"]');
    if (artSearch) artSearch.addEventListener('input', () => { _artifactSearch = artSearch.value; _resetArtScroll(); _refreshArtifactResults(); });
    if (typeof window.hydrateUiFormSelects !== 'function') {
      root.querySelectorAll('[data-ws="art-source-filter"]').forEach((el) => el.addEventListener('change', () => { _artifactSource = el.value; _resetArtScroll(); _reRender(); }));
      root.querySelectorAll('[data-ws="art-group-mode"]').forEach((el) => el.addEventListener('change', () => { _artifactGroup = el.value; _resetArtScroll(); _reRender(); }));
      root.querySelectorAll('[data-ws="art-sort-mode"]').forEach((el) => el.addEventListener('change', () => { _artifactSort = el.value; _resetArtScroll(); _reRender(); }));
    }
    // 任务页
    root.querySelectorAll('[data-ws="back-space"]').forEach((el) => el.addEventListener('click', () => _go('space')));
    root.querySelectorAll('[data-ws="ctx-tab"]').forEach((el) => el.addEventListener('click', () => _stub(_t('ws.task_panel_switch', '任务内容面板切换'))));

    // 新建空间弹窗
    root.querySelectorAll('[data-ws="close-create"]').forEach((el) => el.addEventListener('click', () => { _createOpen = false; _reRender(); }));
    root.querySelectorAll('[data-ws="open-ability"]').forEach((el) => el.addEventListener('click', () => { _abilityKind = el.dataset.kind; _abilityOpen = true; _reRender(); }));
    root.querySelectorAll('[data-ws="close-ability"]').forEach((el) => el.addEventListener('click', () => { _abilityOpen = false; _reRender(); }));
    root.querySelectorAll('[data-ws="ability-tab"]').forEach((el) => el.addEventListener('click', () => { _abilityKind = el.dataset.kind; _reRender(); }));
    root.querySelectorAll('[data-ws="confirm-create"]').forEach((el) => el.addEventListener('click', () => _createSpace()));
    root.querySelectorAll('[data-ws="toggle-ability"]').forEach((el) => el.addEventListener('click', () => _toggleAbility(el)));
    root.querySelectorAll('[data-ws="save-ability"]').forEach((el) => el.addEventListener('click', () => {
      _abilityOpen = false;
      _reRender();
      if (_createHub) void _refreshHubResolution();
    }));
    root.querySelectorAll('[data-ws="make-primary"]').forEach((el) => el.addEventListener('click', (e) => {
      e.stopPropagation(); // 按钮嵌在角色卡片内，避免触发卡片 toggle
      _makeRolePrimary(el.dataset.id);
    }));
    // 表单输入持久化（调整能力会 _reRender，避免已填名称/指令被重置）
    const cnInput = root.querySelector('[data-ws="create-name"]');
    if (cnInput) cnInput.addEventListener('input', () => {
      _createName = cnInput.value;
      const hint = root.querySelector('[data-ws="hub-fill-hint"]');
      if (hint) hint.innerHTML = _hubFillHintInner();
    });
    // 本地项目目录：选择 / 清除（整行为可点击选择区；取消对话框 → 保持未选择，不报错）
    root.querySelectorAll('[data-ws="pick-project-dir"]').forEach((el) => el.addEventListener('click', async () => {
      const res = await _invoke('common.pickDirectory', { title: _t('ws.project_dir_pick', '选择本地项目目录') });
      if (!res || res.cancelled || !res.path) return;
      const trusted = await _wsConfirm({
        title: _t('ws.project_dir_trust_title', '信任这个工作空间？'),
        message: _t('ws.project_dir_trust_message', '确认后，Agent 会在该目录读写文件、执行命令，并读取其中的 Skill 与 AGENTS.md。只选择你信任的目录。'),
        okLabel: _t('ws.project_dir_trust_ok', '信任并继续'),
        cancelLabel: _t('ws.cancel', '取消'),
      });
      if (!trusted) return;
      _createProjectDir = res.path;
      _reRender();
    }));
    root.querySelectorAll('[data-ws="pick-project-dir"]').forEach((el) => el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); }
    }));
    root.querySelectorAll('[data-ws="clear-project-dir"]').forEach((el) => el.addEventListener('click', (e) => {
      e.stopPropagation();
      _createProjectDir = null;
      _reRender();
    }));
    root.querySelectorAll('[data-ws="clear-project-dir"]').forEach((el) => el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); _createProjectDir = null; _reRender(); }
    }));
    const ciInput = root.querySelector('[data-ws="create-instruction"]');
    if (ciInput) ciInput.addEventListener('input', () => {
      _createInstruction = ciInput.value;
      // 只刷新提示行，不整页重建（重建会夺走输入框焦点）。
      const hint = root.querySelector('[data-ws="hub-fill-hint"]');
      if (hint) hint.innerHTML = _hubFillHintInner();
    });
    root.addEventListener('click', (e) => {
      const link = e.target && e.target.closest ? e.target.closest('[data-ws="locate-fill"]') : null;
      if (!link) return;
      const token = `【${link.dataset.fill}】`;
      const controls = [root.querySelector('[data-ws="create-name"]'), root.querySelector('[data-ws="create-instruction"]')].filter(Boolean);
      const control = controls.find((el) => String(el.value || '').includes(token)) || controls[0];
      if (!control) return;
      const at = String(control.value || '').indexOf(token);
      control.focus();
      if (at >= 0) control.setSelectionRange(at, at + token.length);
    });
    // 基础 Agent 多选弹窗（新建空间内；勾选即时生效，保存=关闭）
    root.querySelectorAll('[data-ws="edit-create-agent"]').forEach((el) => el.addEventListener('click', () => { _createAgentOpen = true; _reRender(); }));
    // 可协作 AI 工具卡点选即切换（CogSeed 固定卡 disabled 不响应）
    root.querySelectorAll('[data-ws="toggle-create-tool"]').forEach((el) => el.addEventListener('click', () => {
      if (el.disabled) return;
      const id = el.dataset.id;
      const picks = _createBaseAgents || [];
      _createBaseAgents = picks.includes(id) ? picks.filter((x) => x !== id) : [...picks, id];
      _createAgentTouched = true;
      _reRender();
    }));
    root.querySelectorAll('[data-ws="close-create-agent"]').forEach((el) => el.addEventListener('click', () => { _createAgentOpen = false; _reRender(); }));
    root.querySelectorAll('[data-ws="toggle-create-agent"]').forEach((el) => el.addEventListener('click', () => {
      const id = el.dataset.id;
      const picks = _createBaseAgents || [];
      _createBaseAgents = picks.includes(id) ? picks.filter((x) => x !== id) : [...picks, id];
      _createAgentTouched = true;
      _reRender();
    }));
    root.querySelectorAll('[data-ws="save-create-agent"]').forEach((el) => el.addEventListener('click', () => { _createAgentOpen = false; _reRender(); }));
    root.querySelectorAll('[data-ws="clear-create-agent"]').forEach((el) => el.addEventListener('click', () => { _createBaseAgents = []; _createAgentTouched = true; _reRender(); }));

    // 其余占位动作统一给出当前业务提示。
    root.querySelectorAll('[data-ws^="stub-"]').forEach((el) => el.addEventListener('click', () => _stub(_stubLabel(el))));
  }

  /** 能力选择：勾选/取消（模板内置项固定开启，不可移除）。 */
  function _toggleAbility(btn) {
    const kind = btn.dataset.kind;
    const id = btn.dataset.id;
    if (!kind || !id) return;
    if (btn.dataset.bundled) return; // 模板内置：固定开启
    const picks = _abilityPicks[kind] || [];
    if (picks.includes(id)) {
      _abilityPicks[kind] = picks.filter((x) => x !== id);
      _reRender();
      return;
    }
    // 角色模板最多 3 个（1 主 + 2 副）：picks 有序，第 1 个为主，其余为副。
    if (kind === 'role' && picks.length >= 3) {
      if (typeof uiToast === 'function') uiToast(_t('ws.role_limit', '角色最多选择 3 个（1 主 + 2 副）'), { variant: 'warning', timeoutMs: 3200 });
      return;
    }
    _abilityPicks[kind] = [...picks, id];
    _reRender();
  }

  /** 角色「设为主」：把该角色移到 picks 首位（原主角色自动降为副，顺序即主→副）。 */
  function _makeRolePrimary(id) {
    const picks = _abilityPicks.role || [];
    if (!id || picks[0] === id) return;
    _abilityPicks.role = [id, ...picks.filter((x) => x !== id)].slice(0, 3);
    _reRender();
  }

  /** 创建空间（真实 IPC：spaces.create + 额外资源绑定）。 */
  async function _createSpace() {
    if (!_configurationReady()) return;
    if (_createHub) { await _createSpaceFromHub(); return; }
    const name = String(_createName || '').trim();
    if (!name) { _stub(_t('ws.name_required', '请填写空间名称')); return; }
    const instructions = String(_createInstruction || '').trim();
    // 角色 picks 有序：第 1 个 = 主角色，其余 ≤2 为副角色（弹窗内可「设为主」调整）
    const roles = _abilityPicks.role || [];
    const primary = roles[0] || undefined;
    const secondary = roles.slice(1, 3);
    // 模板 bundle 内置：全部已选角色（主+副）模板的 bundle 并集
    // （后端 resolveSpaceResources 派生，无需 extra 存储）
    const roleTmpls = _templates.filter((t) => roles.includes(t.templateId));
    const bundleSkills = new Set(roleTmpls.flatMap((t) => (t.bundle ? t.bundle.skillIds : [])));
    const bundleAgents = new Set(roleTmpls.flatMap((t) => (t.bundle ? t.bundle.agentIds : [])));
    // 额外勾选（超出 bundle）创建后写入 extra_*
    const extraSkills = (_abilityPicks.skill || []).filter((id) => !bundleSkills.has(id));
    const extraAgents = (_abilityPicks.task || []).filter((id) => !bundleAgents.has(id));

    // Preserve a semantic key only while the prefilled system name is untouched.
    const systemNameKey = (() => {
      if (_createScenario) {
        const scenario = _scenarios.find((item) => item.scenarioId === _createScenario);
        if (scenario && name === scenario.name) return scenario.nameKey;
      }
      if (_createTemplate) {
        const template = _templates.find((item) => item.templateId === _createTemplate);
        if (template && name === template.name) return template.nameKey;
      }
      return undefined;
    })();

    let name0 = name;
    let space = null;
    for (let i = 0; i < 50; i++) {
      const res = await _invoke('spaces.create', {
        name: name0,
        ...(systemNameKey && i === 0 ? { system_name_key: systemNameKey } : {}),
        ...(primary ? { primary_template_id: primary } : {}),
        ...(secondary.length ? { secondary_template_ids: secondary } : {}),
        ...(instructions ? { instructions } : {}),
        ...(_createBaseAgents && _createBaseAgents.length ? { base_agents: _createBaseAgents } : {}),
        ...(_createProjectDir ? { projectDir: _createProjectDir } : {}),
      });
      if (!res.error && res.space) { space = res.space; break; }
      if (res.error === 'name_dup') { name0 = `${name} ${i + 2}`; continue; }
      // 绑定的本地项目目录被后端拒绝（不存在 / 不是目录 / 危险根）→ 停在弹窗上让用户
      // 重选，绝不创建一个"看着建好了、其实没有工作区"的空间。
      const projectDirError = _projectDirErrorMessage(res.error);
      if (projectDirError) { _stub(projectDirError); return; }
      _stub(_t('ws.create_failed', '创建空间失败：{reason}', { reason: res.error || _t('ws.unknown_error', '未知错误') }));
      return;
    }
    if (!space) { _stub(_t('ws.duplicate_retry_exhausted', '创建空间失败：多次重名')); return; }
    // 额外技能/智能体绑定（复用 spaces.resources.add）
    for (const id of extraSkills) await _invoke('spaces.resources.add', { spaceId: space.space_id, kind: 'skill', id });
    for (const id of extraAgents) await _invoke('spaces.resources.add', { spaceId: space.space_id, kind: 'agent', id });
    _createProjectDir = null;
    _createOpen = false;
    _abilityOpen = false;
    _createAgentOpen = false;
    await _loadData();
    // 新空间进侧栏缓存（否则该空间建了会话后侧栏组名显示不了）
    if (typeof window.invalidateSidebarSpaces === 'function') window.invalidateSidebarSpaces();
    _go('space', { spaceId: space.space_id });
  }

  /** 本地项目目录：绝对路径 → 显示用文件夹名（/ 与 \ 通吃）。 */
  function _dirBasename(p) {
    const parts = String(p || '').split(/[\\/]+/).filter(Boolean);
    return parts[parts.length - 1] || p;
  }

  /** 绑定目录被后端拒绝时的用户可读原因；不是这几类 → 返回 ''（走通用失败文案）。
   *  后端错误码见 features/spaces.ts::SpaceProjectDirError。 */
  function _projectDirErrorMessage(code) {
    switch (code) {
      case 'project_dir_not_found':
        return _t('ws.project_dir_err_not_found', '这个文件夹不存在或已被移动，请重新选择。');
      case 'project_dir_not_directory':
        return _t('ws.project_dir_err_not_dir', '选择的不是文件夹，请重新选择。');
      case 'project_dir_unsafe':
        return _t('ws.project_dir_err_unsafe', '这个位置不能作为项目目录（系统临时目录、整个用户主目录，或 CogSeed 自己的数据目录）。');
      case 'invalid_project_dir':
        return _t('ws.project_dir_err_invalid', '请选择一个文件夹（需要绝对路径）。');
      default:
        return '';
    }
  }

  function _stubLabel(el) {
    const map = {
      'stub-preview': 'preview', 'stub-edit': 'edit',
      'stub-edit-asset': 'edit_asset', 'stub-ignore-asset': 'ignore_asset',
      'stub-confirm-asset': 'confirm_asset', 'stub-add': 'add', 'stub-mention': 'mention',
      'stub-send': 'send', 'stub-search': 'search', 'stub-rerun': 'rerun', 'stub-more': 'more',
      'stub-panel-settings': 'panel_settings', 'stub-open-artifact-row': 'open_artifact', 'stub-manage-assets': 'manage_assets',
      'stub-asset-row': 'open_asset',
    };
    const action = map[el.dataset.ws];
    return action ? _t(`ws.stub_action.${action}`, action) : _t('ws.stub_action.default', '该操作');
  }

  function _openCreate(tplId) {
    _createHub = null;
    _createTemplate = tplId || null;
    _createScenario = null;
    // 从模板创建：模板本身即主角色（picks[0]），bundle 的 skill/agent 一并预选；
    // 角色 picks 有序：第 1 个 = 主角色，其余 = 副角色（与 _createSpace 分配一致）。
    const tpl = _templates.find((t) => t.templateId === _createTemplate) || null;
    _createName = tpl ? tpl.name : '';
    _createInstruction = tpl ? (tpl.description || '') : '';
    _abilityPicks = {
      role: tpl ? [tpl.templateId] : [],
      task: (tpl && tpl.bundle ? tpl.bundle.agentIds : []) || [],
      skill: (tpl && tpl.bundle ? tpl.bundle.skillIds : []) || [],
    };
    _createOpen = true;
    _abilityOpen = false;
    _createAgentOpen = false;
    // 新建弹窗每次打开重置"已触碰"标记：探测合并的回落首项仅对
    // 用户尚未手动选择时生效；已选的 _createBaseAgents 保留为默认候选。
    _createAgentTouched = false;
    _ensureConfigurationCatalogs();
    _reRender();
  }

  /** 从场景入口打开新建弹窗：预填主+副角色模板（≤3），名称 = 场景名。 */
  function _openCreateFromScene(sc) {
    if (!sc) return;
    _createHub = null;
    _createTemplate = null; // 场景是组合，不是单一模板（不套 bundle 预选）
    _createScenario = sc.scenarioId || null;
    _createName = sc.name || '';
    _createInstruction = '';
    const roles = [];
    if (sc.suggestedPrimaryTemplateId) roles.push(sc.suggestedPrimaryTemplateId);
    for (const sid of sc.suggestedSecondaryTemplateIds || []) {
      if (roles.length >= 3) break;
      if (!roles.includes(sid)) roles.push(sid);
    }
    _abilityPicks = { role: roles.slice(0, 3), task: [], skill: [] };
    _createOpen = true;
    _abilityOpen = false;
    _createAgentOpen = false;
    _ensureConfigurationCatalogs();
    _reRender();
  }

  // 搜索输入防抖：每键全量 innerHTML 重建 N 张卡片很贵，合并成 ~120ms 一次。
  let _searchDebounceTimer = null;
  function _debouncedSearchReRender() {
    if (_searchDebounceTimer) clearTimeout(_searchDebounceTimer);
    _searchDebounceTimer = setTimeout(() => {
      _searchDebounceTimer = null;
      _reRender();
    }, 120);
  }

  function _reRender() {
    if (!_workspaceActive) return;
    const root = document.getElementById('ws-view');
    if (!root) return;
    root.setAttribute('aria-busy', String(!_loaded ? _entryLoading : _view === 'space'
      ? (!_space() ? _entryLoading : !!_detailPending[_spaceTab]) : false));
    // 重建前捕获搜索框焦点/光标：innerHTML 全量替换会销毁输入框。
    // 搜索框在打字过程中触发的重建必须把焦点还给用户，否则每敲一次就失焦。
    const active = document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
    const activeSpaceTab = document.activeElement && typeof document.activeElement.matches === 'function'
      && document.activeElement.matches('[data-ws="space-tab"]') ? document.activeElement.dataset.tab : null;
    const restoreSpaceTab = _pendingSpaceTabFocus || activeSpaceTab;
    const restoreSel = active && (active.matches('[data-ws="center-search"]') || active.matches('[data-ws="ref-search"]') || active.matches('[data-ws="art-search"]'))
      ? { sel: active.dataset.ws, pos: typeof active.selectionStart === 'number' ? active.selectionStart : active.value.length }
      : null;
    let html = _render();
    if (_createOpen) html += _renderCreateModal();
    if (_createAgentOpen) html += _renderCreateAgentModal();
    if (_abilityOpen) html += _renderAbilityModal();
    if (_editAbilityOpen) html += _renderEditAbilityModal();
    if (_mainSkillOpen) html += _renderMainSkillModal();
    if (_baseAgentEditOpen) html += _renderBaseAgentModal();
    if (_roleEditOpen) html += _renderRoleModal();
    if (_refPickerOpen) html += _renderRefPicker();
    // Unchanged background responses must not destroy focused controls or
    // artifact previews. This is still the existing full-page renderer.
    // Browser serialization normalizes attributes/entities, so comparing
    // root.innerHTML to the source string would still destroy identical DOM.
    if (_renderedHtml === html) return;
    // 卡片预览的 blob URL 随旧 DOM 一并作废（每次重建前吊销，防内存堆积）
    _revokeArtCardBlobs();
    if (_artDrawerController) _artDrawerController.close('rerender', { restoreFocus: false });
    root.innerHTML = html;
    _renderedHtml = html;
    _bind(root);
    if (restoreSpaceTab && _view === 'space') {
      const tab = root.querySelector(`[data-ws="space-tab"][data-tab="${restoreSpaceTab}"]`);
      _pendingSpaceTabFocus = null;
      if (tab) {
        tab.focus({ preventScroll: true });
        tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
    if (_view === 'space' && _spaceTab === 'artifacts') {
      if (_artifactView === 'list') {
        _artVWinRange = null; // The replaced DOM has a new, empty row window.
        _updateArtVWindow(); // 按当前滚动位置填充可视窗口
      } else {
        _initArtCardPreviews(); // 缩略图懒加载
        _initArtGridSentinel(); // 分批渲染哨兵
      }
    }
    // 抽屉开着时，任何重建都会清空预览容器 → 容器为空则重新装载预览内容
    if (_artDrawerId && _view === 'space' && _spaceTab === 'artifacts') {
      _mountArtifactDrawer(_artDrawerTrigger);
      const a = _artifactById(_artDrawerId);
      if (a) {
        const body = document.getElementById('ws-art-preview-body');
        if (!body || !body.childElementCount) void _loadArtifactPreview(a);
      }
    }
    if (restoreSel) {
      const el = root.querySelector(`[data-ws="${restoreSel.sel}"]`);
      if (el) {
        el.focus();
        try { el.setSelectionRange(restoreSel.pos, restoreSel.pos); } catch { /* 非文本输入不处理 */ }
      }
    }
  }

  async function _refreshForLanguageChange() {
    _artifactFilter = 'all';
    _assetFilter = 'all';
    if (!_loaded) {
      _reRender();
      return;
    }
    const previousTemplate = _templates.find((item) => item.templateId === _createTemplate) || null;
    const previousScenario = _scenarios.find((item) => item.scenarioId === _createScenario) || null;
    const templateNameUntouched = !!previousTemplate && _createName === previousTemplate.name;
    const templateInstructionUntouched = !!previousTemplate && _createInstruction === (previousTemplate.description || '');
    const scenarioNameUntouched = !!previousScenario && _createName === previousScenario.name;
    await Promise.all([
      _loadData(),
      ...Object.keys(_catalogs).filter((kind) => _catalogs[kind].loaded || _catalogs[kind].request)
        .map((kind) => _loadCatalog(kind, { force: true })),
    ]);
    const nextTemplate = _templates.find((item) => item.templateId === _createTemplate) || null;
    const nextScenario = _scenarios.find((item) => item.scenarioId === _createScenario) || null;
    if (templateNameUntouched && nextTemplate) _createName = nextTemplate.name;
    if (templateInstructionUntouched && nextTemplate) _createInstruction = nextTemplate.description || '';
    if (scenarioNameUntouched && nextScenario) _createName = nextScenario.name;
    if (_view === 'space' && _detailSpaceId) {
      _detailLoadedFor = null;
      await _loadSpaceDetail(_detailSpaceId);
    }
    _reRender();
  }

  /** 侧栏「空间」＋ 入口：加载空间中心并打开新建空间弹窗（先渲染再弹窗）。 */
  async function openWorkspaceCreate() {
    if (typeof currentView === 'string' && !['workspace', 'spaces'].includes(currentView)) return;
    prepareWorkspaceView();
    const revision = _entryRevision;
    try { await renderWorkspace(); } catch (_) {}
    if (!_workspaceActive || revision !== _entryRevision || !_loaded) return;
    _openCreate(null);
  }
  /** 会话面包屑「空间名」入口：切到工作空间面板并直接打开指定空间详情。 */
  function openWorkspaceSpace(spaceId) {
    if (!spaceId) return;
    _pendingOpenSpaceId = spaceId;
    window.__cogseedPendingOpenSpace = null;
    if (typeof setView === 'function') setView('workspace');
  }
  window.renderWorkspace = renderWorkspace;
  window.warmWorkspace = warmWorkspace;
  window.prepareWorkspaceView = prepareWorkspaceView;
  window.leaveWorkspace = leaveWorkspace;
  window.openWorkspaceCreate = openWorkspaceCreate;
  window.openWorkspaceSpace = openWorkspaceSpace;
  window.addEventListener('i18n-change', () => { _spaceConversationRequest?.refresh?.(); void _refreshForLanguageChange(); });
})();
