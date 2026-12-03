/* ============================================================================
 * 认知资产 · 视图层（cognition-assets/views.js）
 *
 * 纯函数式渲染：每个视图接收 (store, route) 产出 HTML 字符串；
 * 事件全部靠 data-go（导航）与 data-act（动作）交给 app.js 的委托层。
 * 视图之间不互相调用，共享零件只有本文件顶部的 build* 系列。
 * ========================================================================== */
(function () {
  'use strict';

  const NS = window.CogAssets;
  if (!NS) return;
  const { T, esc, fmtDate } = NS;
  const S = NS.store;

  /* ────────────────────────── 共享零件 ────────────────────────── */

  /* 按钮一律走共享 uiButton 工厂（shared-ui-adoption-guard 约束：本模块不落
   * 裸控件）。primary 使用共享主按钮皮肤，secondary 用白底描边；danger 保留
   * 危险色，className:'o' 用于白底低强调动作。 */
  const btn = (label, act, options) => {
    const opts = options || {};
    /* chip / rnm 自带皮肤，不叠加默认浅绿底，避免 .btn.g 的特异性覆盖选中态。 */
    const ownSkin = /(^|\s)(chip|rnm|backlink)(\s|$)/.test(opts.className || '');
    const variant = opts.danger ? 'd' : opts.primary ? '' : ownSkin ? '' : 'g';
    const classes = ['btn', variant, opts.small ? 'sm' : '', opts.className || ''].filter(Boolean).join(' ');
    // opts.data 的键统一补 data- 前缀：uiButton 的 attrs 白名单只放行
    // id/role/title/aria-*/data-*，裸键（action/batch/kind…）会被静默丢弃——
    // 前端重建起这里的行内动作属性一直没渲染出来，委托层读到
    // 的 dataset.action 恒为 undefined。
    const dataAttrs = Object.assign(
      {},
      ...Object.entries(opts.data || {}).map(([key, value]) => ({ [`data-${key}`]: value })),
    );
    return window.uiButton({
      label,
      className: classes,
      role: opts.danger ? 'danger' : opts.primary ? 'primary' : 'secondary',
      size: opts.small ? 'sm' : 'md',
      ...(opts.icon ? { icon: opts.icon } : {}),
      ...(opts.disabled ? { disabled: true } : {}),
      attrs: Object.assign(
        {},
        act ? { 'data-act': act } : {},
        opts.id != null ? { 'data-id': String(opts.id) } : {},
        dataAttrs,
        opts.title ? { title: opts.title } : {},
        opts.attrs || {},
      ),
    });
  };

  /** 行内可选块（chip 单选、tab、折叠头等富内容控件）：不用裸 button，
   *  用 div[role=button]——键盘 Enter/Space 由 app.js 委托层统一触发，
   *  与资产列表行（data-go-asset）同一交互契约。 */
  const roleBtn = (extra = '') => `role="button" tabindex="0"${extra ? ` ${extra}` : ''}`;

  /* 状态/来源章：原型 .tag（小圆角色块）。'line' 是「中性信息」档，落到
   * 原型最弱的 .tag.gray——它比绿色章弱一档，不会跟状态章抢注意力。 */
  const TAG_TONE = { green: 'green', amber: 'amber', red: 'red', blue: 'blue', line: 'gray' };
  const chip = (label, tone) => `<span class="tag ${TAG_TONE[tone] || 'gray'}">${esc(label)}</span>`;

  const stat = (value, label, tone) => `<div class="stat"><div class="v${tone ? ` ${tone}` : ''}">${esc(String(value))}</div><div class="l">${esc(label)}</div></div>`;
  const statsRow = (items) => `<div class="stats">${items.map(([v, l, tone]) => stat(v, l, tone)).join('')}</div>`;

  /* 页头：原型把统计卡与「当前任务选用」卡都收进 .hero（不是页头右侧的小块）。 */
  const hero = (title, hint, inner) => `
    <div class="hero">
      <h1>${esc(title)}</h1>
      ${hint ? `<div class="sub">${esc(hint)}</div>` : ''}
      ${inner || ''}
    </div>`;

  const pageIntro = (hint, right) => `
    <div class="hero hero-row">
      <div class="hero-main">
        ${hint ? `<div class="sub">${esc(hint)}</div>` : ''}
      </div>
      ${right || ''}
    </div>`;

  function renderPageHeader(activeTab) {
    const host = document.getElementById('cognition-page-header');
    if (!host) return;
    const tab = NS.TABS.find(item => item.id === activeTab);
    if (!tab) return;
    const html = window.uiPageHeader({ title: T(tab.titleKey, tab.title) });
    if (host.innerHTML === html) return;
    host.innerHTML = html;
    if (typeof window.hydrateUiIcons === 'function') window.hydrateUiIcons(host);
  }

  /** 共享图标（icons.js）取用：缺席时用等义字符兜底（icons.js 由全局
   *  加载，认知资产模块晚于它；防御性兜底保证任何加载顺序下可用）。 */
  const uiIcon = (name, className, fallback) => (typeof window.uiIconHtml === 'function'
    ? window.uiIconHtml(name, className)
    : fallback);

  const empty = (title, hint, action) => {
    if (typeof window.uiEmptyState !== 'function') throw new Error('cognition assets require uiEmptyState');
    return window.uiEmptyState({
      kind: action ? 'actionable' : hint ? 'explained' : 'quiet',
      title,
      ...(hint ? { hint, icon: 'circle' } : {}),
      ...(action ? { action } : {}),
    });
  };

  /* 小节标题：原型 .sect = 标题 + 计数 + 撑开的细线 + 右侧操作。 */
  const sectionHead = (title, note, right) => `
    <div class="sect"><strong class="sect-t">${esc(title)}</strong>${note ? `<span class="n">${esc(note)}</span>` : ''}<span class="sp"></span>${right || ''}</div>`;

  /* ────────────── 人话术语表 + 三层披露共享件──────────────
   * 病根之二：界面词是工程词（候选/作用边界/回执），用户没有这些概念。
   * 术语表在展示层统一翻译，数据层口径一个不动；钉死口径（「模型确认采用」
   * 「被任务用过」「保留期 30 天」）只加脚注、不改写。TERM_TABLE 形态 = [词条键,
   * 界面词, 脚注键, 脚注]，相邻字符串字面量让 i18n 覆盖扫描（literalPattern）
   * 扫得到，四语缺一门即红。 */
  const TERM_TABLE = {
    candidate: ['cognition.term_candidate', '系统注意到的一件事', 'cognition.term_candidate_note', '等你点头才记入你的认知'],
    kstar: ['cognition.term_kstar', '那次任务的复盘', 'cognition.term_kstar_note', '任务收口后系统总结的得失'],
    boundary: ['cognition.term_boundary', '什么时候用、什么时候别用', 'cognition.term_boundary_note', '没写适用范围的规矩不会被自动带入任务'],
    receipt: ['cognition.term_receipt', '使用记录', 'cognition.term_receipt_note', '模型确认采用才算用过；只被带入不算'],
    family: ['cognition.term_family', '同一来源的一组', '', ''],
    projection: ['cognition.term_projection', '带进对话的内容', '', ''],
    inspection: ['cognition.term_inspection', '定期检查', 'cognition.term_inspection_note', '只报告问题，不修改资产；发现项进入「待我处理」'],
  };
  const term = (id) => {
    const row = TERM_TABLE[id];
    return row ? T(row[0], row[1]) : '';
  };
  const termNote = (id) => {
    const row = TERM_TABLE[id];
    return row && row[2] ? T(row[2], row[3]) : '';
  };
  /** 首次出现脚注：一行 note（分号连接），没有脚注的术语自动跳过。 */
  const termFootnote = (ids) => {
    const notes = (ids || []).map(termNote).filter(Boolean);
    return notes.length ? `<p class="note term-footnote">${esc(notes.join('；'))}</p>` : '';
  };

  /** 折叠区统一用法：技术细节与低频记录默认收起，内容不丢。 */
  const foldBlock = (title, count, hint, body, cls) => `<details class="details fold${cls ? ` ${cls}` : ''}"><summary>${esc(title)}${count != null ? `<span class="n">${esc(String(count))}</span>` : ''}${hint ? `<span class="note">${esc(hint)}</span>` : ''}</summary><div class="dbody">${body}</div></details>`;

  /** 「其他处理」折叠：主按钮留给推荐动作，其余动作收这里。 */
  const otherActions = (buttonsHtml) => (buttonsHtml
    ? `<details class="details ca-other-actions"><summary>${esc(T('cognition.other_actions', '其他处理'))}</summary><div class="dbody"><div class="actions actions-right">${buttonsHtml}</div></div></details>`
    : '');

  const CATEGORIES = [
    ['personal', 'cognition.asset_category_personal', '个人信息'],
    ['rule', 'cognition.asset_category_rule', '规则与偏好'],
    ['template', 'cognition.asset_category_template', '模板与范例'],
    ['skill_method', 'cognition.asset_category_skill_method', '技能与方法'],
    // 原型 v7 第四类:事实与知识(项目/环境/领域/工具链的稳定事实)。
    ['fact', 'cognition.asset_category_fact', '事实与知识'],
  ];
  const categoryLabel = (type) => {
    const hit = CATEGORIES.find(([id]) => id === type);
    return hit ? T(hit[1], hit[2]) : T('cognition.asset_category_other', '其他');
  };

  // 内容分类仅用于查找与展示；不改变资产类型、准入或使用权限。
  const CONTENT_CATEGORIES = [
    ['rule', 'cognition.content_category_rule', '规则'],
    ['preference', 'cognition.content_category_preference', '偏好'],
    ['template', 'cognition.content_category_template', '模板'],
    ['method', 'cognition.content_category_method', '方法'],
    ['lesson', 'cognition.content_category_lesson', '经验教训'],
    ['unclassified', 'cognition.content_category_unclassified', '待分类'],
  ];
  const contentCategoryOf = (item) => {
    if (CONTENT_CATEGORIES.some(([id]) => id === item?.contentCategory)) return item.contentCategory;
    // 旧抽象分类也只能按明确旧类型兼容读取，不生成新的抽象分类。
    if (item?.contentCategory != null && !['understanding', 'experience_method', 'fact'].includes(item.contentCategory)) return 'unclassified';
    const legacyType = item?.type || item?.suggestedType;
    if (legacyType === 'rule') {
      // 仅识别历史规则中明确命名的偏好/习惯；新 cognition 不参与标题推断。
      const title = String(item?.title || item?.summary || '').trim();
      return /^(?:偏好|习惯|preferences?\b|habits?\b)|(?:偏好|习惯|\bpreferences?|\bhabits?)$/i.test(title) ? 'preference' : 'rule';
    }
    return legacyType === 'template' ? 'template' : legacyType === 'skill_method' ? 'method' : 'unclassified';
  };
  const contentCategoryLabel = item => {
    const [, key, fallback] = CONTENT_CATEGORIES.find(([id]) => id === contentCategoryOf(item));
    return T(key, fallback);
  };
  const contentCategorySelect = (id, item, value) => window.uiSelect({
    id, native: true, ariaLabel: T('cognition.content_category', '分类'),
    value: value == null ? contentCategoryOf(item) : value,
    options: CONTENT_CATEGORIES.map(([value, key, fallback]) => ({ value, label: T(key, fallback) })),
    attrs: { 'data-f': 'contentCategory' },
  });

  // 状态章：active 从「已确认」改为「生效中」——与出身章
  // 「模型记的」并置时旧词读起来像"被确认过"，实际语义只是"当前在用"。
  // 顺带走 T() 补四语（此前硬编码中文，四语界面也显示中文）。
  const ASSET_STATUS = {
    active: [() => T('cognition.asset_status.active', '生效中'), 'green'],
    paused: [() => T('cognition.asset_status.paused', '已暂停'), 'amber'],
    archived: [() => T('cognition.asset_status.archived', '已归档'), ''],
    deleted: [() => T('cognition.asset_status.deleted', '已删除'), 'red'],
    purged: [() => T('cognition.asset_status.purged', '已清除'), 'red'],
    revoked: [() => T('cognition.asset_status.revoked', '已撤回'), 'red'],
  };
  const assetStatusChip = (asset) => {
    const entry = ASSET_STATUS[String(asset.status || '')];
    const [label, tone] = entry ? [entry[0](), entry[1]] : [T('cognition.asset_status_unknown', '状态未知'), ''];
    // 成功加载不等于效果得到验证，两种证据分别展示。
    const maturity = asset.maturity === 'effectiveness_validated'
      ? chip(T('cognition.maturity_effectiveness', '效果已验证'), 'green')
      : asset.maturity === 'transfer_validated'
        ? chip(T('cognition.maturity_loaded', '已跨任务加载'), '')
        : '';
    return chip(label, tone) + maturity;
  };
  // originChip（出身章「模型记的/系统沉淀」）已随出身收敛退役：
  // 模型记下来的=已确定，出身不再是显示维度；详情页转正按钮同批移除。
  /** 来源目录索引：证据解析与"多数不可用"判断共用这一份。 */
  function sourceIndex() {
    const index = new Map();
    for (const group of S.sources) {
      for (const item of (Array.isArray(group.items) ? group.items : [])) {
        if (item && item.id) index.set(String(item.id), item);
      }
    }
    return index;
  }

  /* ────────── 来源解析：唯一解析器 + 唯一呈现出口──────────
   * 修复前：候选与版本证据走 evidenceChip，资产详情的证据引用块却绕过它直接
   * esc(refId) 上屏，内部 id（immediate-* / kse-* / turn-*）就这么露给用户；
   * 来源异常行还有 `title || id` 的裸 id 兜底。现在解析规则收敛成
   * resolveSourceRef 一份、呈现收敛成 evidenceChip 一份，五处（候选 / 资产 /
   * 版本 / 使用记录 / KSTAR）共用 → 同一来源必然同名。
   * 铁律：任何状态下都不得把 rawId 当显示名。
   * 状态语义（诚实优先，且对"查无"一律 fail-closed）：
   *   available    解析出可读名（会话标题 / 复盘目标 / 文件名；含"存在但未起名"
   *                的会话，此时 name 为空由呈现层给泛称）
   *   immediate    对话中当场记（合成 id，本就没有独立出处）
   *   processing   来源整理中（目录里有，标题还没生成）
   *   unavailable  查无此来源（已删 / 无处核对 / 类型可辨但无从核对）
   *                →「来源记录不可用」，绝不回落裸 id */
  function resolveSourceRef(ref) {
    const raw = (ref && typeof ref === 'object') ? ref : {};
    const rawId = String(raw.id || raw.conversationId || raw.ref || '').trim();
    const kind = String(raw.kind || '').trim();
    const view = { kind, rawId, name: '', state: 'unavailable', openRoute: 'none', openTarget: '' };
    const asConversation = () => {
      if (!rawId || rawId.startsWith('immediate-')) return;
      view.openRoute = 'conversation';
      view.openTarget = raw.locator?.conversationId || rawId;
    };
    const inlineTitle = String(raw.title || raw.conversationTitle || raw.name || '').trim();
    const catalogItem = rawId ? sourceIndex().get(rawId) : null;
    if (raw.degraded === true || catalogItem && (['paused', 'removed'].includes(catalogItem.availability) || ['paused', 'removed', 'deleted', 'revoked'].includes(catalogItem.status))) return view;
    // KSTAR 复盘优先于来源自带 title：ref 上那个 title 是写入时的机器串
    // （"KSTAR requirement episode"），用户要看的是这次任务的目标摘要。
    // degraded（写入时就解析不到）或已结算仍无摘要 = 确实没有这条，如实说不可用
    // 且不给可点假入口；"还没拉到"不在此列（读不到 ≠ 不存在）——维持可点与泛称。
    if (rawId.startsWith('kse-')) {
      const settled = (S.kstarSummariesSettled || []).includes(rawId);
      const summary = (S.kstarSummaries && S.kstarSummaries[rawId]) || null;
      if (raw.degraded || (settled && !summary)) return view;
      view.state = 'available';
      view.name = summary && summary.goal ? String(summary.goal).slice(0, 24) : '';
      view.openRoute = 'kstar';
      view.openTarget = rawId;
      return view;
    }
    // 写入时已带可读标题的来源（数据层已解析过）。
    if (inlineTitle) {
      view.name = inlineTitle;
      view.state = 'available';
      if (kind === 'conversation') asConversation();
      return view;
    }
    if (!rawId) return view;
    // 「对话中当场记」：合成 id，没有独立出处——不是被删，诚实标注。
    if (rawId.startsWith('immediate-')) { view.state = 'immediate'; return view; }
    const item = sourceIndex().get(rawId);
    if (item) {
      const itemTitle = String(item.title || '').trim();
      if (itemTitle) {
        view.name = itemTitle;
        view.state = 'available';
        // 目录项自带 kind 时以它为准（ref 上的 kind 可能是遗留词）。刻意先取
        // 独立变量再比较，不写成内联短路取值：cognition-chain-view 的源码守护
        // 按裸源码扫描（连注释一起），那种形状会被判成"机器码可能漏进展示文案"。
        const itemKind = String((item && item.kind) || '');
        if (kind === 'conversation' || itemKind === 'conversation') asConversation();
        return view;
      }
      if (['pending', 'processing'].includes(String(item.status || ''))) { view.state = 'processing'; return view; }
    }
    if (kind === 'conversation') {
      // 批量标题口（conversations.titles）补目录 100 条窗口外的会话；命中即有名。
      const titles = S.conversationTitles || {};
      if (Object.prototype.hasOwnProperty.call(titles, rawId)) {
        view.name = String(titles[rawId] || '').trim();
        view.state = 'available';
        asConversation();
        return view;
      }
      // 目录与标题口都查无 → 来源确实失效。**fail-closed，不软化**：宁可如实说
      // 「来源记录不可用」，也不给一个听起来正常却无从核对的泛称（既有契约，
      // 由 test/renderer/recall-source-display.test.ts 守住）。
      return view;
    }
    // 其余 kind 拿不到名字（如 turn-* 执行记录）：同样按不可用呈现——存在但
    // 无从核对，与"已删除"给用户的信息量一样，都不该退化成裸 id。
    return view;
  }

  // 来源三态：available=目录命中/整理中；
  // immediate=对话中当场记（无独立会话出处——不是被删，诚实标注不计弱证据）；
  // unavailable=查无（引用的会话已不存在或无处核对）。
  // 起判据统一由 resolveSourceRef 给出，本函数只做三态收敛——
  // 「待我处理」的断链口径与修复前完全一致（available/processing 算在，其余算
  // 不可用），不随呈现层一起漂。
  function sourceRefKind(ref) {
    const view = resolveSourceRef(ref);
    if (view.state === 'immediate') return 'immediate';
    return (view.state === 'available' || view.state === 'processing') ? 'available' : 'unavailable';
  }
  function sourceRefUnavailable(ref) {
    return sourceRefKind(ref) === 'unavailable';
  }
  /** 证据条目的**唯一**呈现出口：每类带类型前缀，
   *  一律经 resolveSourceRef，任何分支都不上屏裸 id。
   *  可解析的来源给回看入口（会话跳转 / 复盘展开），其余只显名。
   *  详情重构：拆成 text+html 两半——详情页来历区要做同文去重
   *  与"不可用"聚合（同句 chip 连排两枚=噪音），其他调用方仍拿单个 html。 */
  const evidenceChipParts = (ref) => {
    const view = resolveSourceRef(ref);
    const linked = (cls, attrs, label) => ({ text: label, html: `<span class="tag ${cls} chip-link"${attrs} ${roleBtn()}>${esc(label)}</span>` });
    if (view.state === 'immediate') return { text: T('cognition.evidence_immediate_note', '对话中当场记（无独立会话出处）'), html: chip(T('cognition.evidence_immediate_note', '对话中当场记（无独立会话出处）'), 'line') };
    if (view.state === 'unavailable') return { text: T('cognition.source_unavailable_label', '来源记录不可用'), html: chip(T('cognition.source_unavailable_label', '来源记录不可用'), 'line') };
    if (view.state === 'processing') return { text: T('cognition.evidence_source_processing', '来源整理中'), html: chip(T('cognition.evidence_source_processing', '来源整理中'), 'line') };
    if (view.openRoute === 'kstar') {
      const label = T('cognition.evidence_task_review', '任务复盘：{title}', {
        title: view.name || T('cognition.evidence_task_review_generic', '一次任务'),
      });
      return linked('blue', ` data-act="open-kstar-episode" data-id="${esc(view.rawId)}" title="${esc(T('cognition.kstar_episode_open_hint', '查看这次任务的复盘'))}"`, label);
    }
    if (view.kind === 'user_teaching_signal') return { text: T('cognition.evidence_teaching', '你的一次明确表态'), html: chip(T('cognition.evidence_teaching', '你的一次明确表态'), 'line') };
    if (view.kind === 'conversation') {
      if (String((ref && ref.subtype) || '') === 'message') return { text: T('cognition.evidence_message', '对话里的一条消息'), html: chip(T('cognition.evidence_message', '对话里的一条消息'), 'line') };
      const label = view.name
        ? T('cognition.evidence_conversation_named', '对话：《{name}》', { name: view.name })
        : T('cognition.evidence_conversation_generic', '一段对话');
      // 可解析到会话就给回看入口：点回原对话核对证据。
      if (view.openRoute === 'conversation' && view.openTarget) {
        return linked('gray', ` data-act="open-conversation" data-id="${esc(view.openTarget)}" title="${esc(T('cognition.evidence_conversation_open_hint', '回到这段对话'))}"`, label);
      }
      return { text: label, html: chip(label, 'line') };
    }
    if (view.name) return { text: view.name, html: chip(view.name, 'line') };
    // 类型可辨但拿不到名字（如 turn-* 执行记录）：给中性泛称，不编造名字、
    // 也不回落裸 id。
    return { text: T('cognition.evidence_fallback', '来源记录'), html: chip(T('cognition.evidence_fallback', '来源记录'), 'line') };
  };
  const evidenceChip = (ref) => evidenceChipParts(ref).html;
  const isKstarEvidenceRef = (ref) => String(ref.kind || '') === 'execution' && String(ref.id || '').startsWith('kse-');
  /** 血统判据只认"还活着"的证据：被标 degraded 的复盘
   *  证据（写入时解析不到对应记录）不算 KSTAR 血统——查无的引用不能当出身。
   *  分组展示仍按形状走 isKstarEvidenceRef：一条脏证据也要显示在它该在的
   *  组里，只是标明不可用。 */
  const isLiveKstarEvidenceRef = (ref) => isKstarEvidenceRef(ref) && ref.degraded !== true;
  /** 归边判定：纯渲染层口径，不动主进程——身上挂有
   *  KSTAR 任务复盘证据（kind=execution 且 id 前缀 kse-），或带 KSTAR 学习
   *  信号/溯源（learningSignal.source=review|preference_scan、
   *  learningProvenance）即归 KSTAR 线。reason=review_decision 不能用作
   *  判据：对话线候选确认的版本也写这个前缀（两线共用确认队列）。
   *  挂 NS 供列表过滤与测试共用。 */
  NS.isKstarAsset = function isKstarAsset(asset) {
    if (!asset) return false;
    if (asset.learningProvenance) return true;
    const signal = asset.learningSignal;
    if (signal && ['review', 'preference_scan'].includes(String(signal.source || ''))) return true;
    return (asset.evidenceRefs || []).some(isLiveKstarEvidenceRef);
  };
  NS.isKstarCandidate = function isKstarCandidate(candidate) {
    if (!candidate) return false;
    if (candidate.learningSignal || candidate.learningProvenance) return true;
    return (candidate.sourceRefs || []).some((ref) => String(ref.id || '').startsWith('kse-') && ref.degraded !== true);
  };
  NS.isKstarDraftCandidate = function isKstarDraftCandidate(candidate) {
    return candidate?.capabilities?.kstarDraftApproval === true;
  };
  /** 证据分组：KSTAR 任务复盘一组、对话与表态
   *  一组，各带一句来源说明——两线证据混排一排正是"杂揉"观感的来源。
   *  详情重构：组内同文 chip 去重（同一来源被引用两次只出一枚，
   *  ×N 计数）；"来源记录不可用"这类无信息量芯片聚合为一枚摘要——原始
   *  引用清单仍在版本数据里，界面上不再逐枚刷灰。 */
  const evidenceGroupsHtml = (refs) => {
    const kstar = refs.filter(isKstarEvidenceRef);
    const chat = refs.filter((ref) => !isKstarEvidenceRef(ref) && !/^ontimport-[a-f0-9]{64}$/.test(ref.id || ''));
    const group = (titleKey, title, hintKey, hint, list) => {
      if (!list.length) return '';
      const UNAVAILABLE_TEXT = T('cognition.source_unavailable_label', '来源记录不可用');
      const byText = new Map();
      let unavailable = 0;
      for (const ref of list) {
        const parts = evidenceChipParts(ref);
        if (parts.text === UNAVAILABLE_TEXT) { unavailable += 1; continue; }
        const hit = byText.get(parts.text);
        if (hit) hit.count += 1;
        else byText.set(parts.text, { ...parts, count: 1 });
      }
      const chips = [...byText.values()].map((entry) => entry.count > 1
        ? entry.html.replace(/<\/span>$/, ` <b class="evdup">×${entry.count}</b></span>`)
        : entry.html);
      if (unavailable) {
        const label = unavailable > 1
          ? `${UNAVAILABLE_TEXT} ×${unavailable}`
          : UNAVAILABLE_TEXT;
        chips.push(chip(label, 'line'));
      }
      return `<div class="evgroup">
          <div class="evgroup-title">${esc(T(titleKey, title))}<span class="note">${esc(T(hintKey, hint))}</span></div>
          <div class="chips">${chips.join('')}</div>
        </div>`;
    };
    return group('cognition.evidence_group_kstar', '任务复盘', 'cognition.evidence_group_kstar_hint', '任务完结后系统复盘学到的', kstar)
      + group('cognition.evidence_group_chat', '对话与你的表态', 'cognition.evidence_group_chat_hint', '日常对话里总结出来的', chat);
  };

  /** 原始记录清洗：实际产出里会有 markdown 记号（**、##、代码
   *  块），原样展示是一坨看不懂的技术文本——去记号、折叠代码块、压空白。 */
  function stripMarkdown(text) {
    return String(text || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[`*#>_|]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  /** 长值折叠：短值直出，超长/多行值套既有折叠样式
   *  （ca-tl-body/ca-tl-text，与整理详情的消息体同款）——不新造控件、不加 CSS。
   *  原生 <details> 自带三角标记，展开/收起无需 JS。 */
  function foldValue(text, limit) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    const max = Number.isFinite(limit) ? Number(limit) : 160;
    const oneLine = raw.replace(/\s+/g, ' ').trim();
    if (raw.length <= max && !raw.includes('\n')) return `<p class="note">${esc(raw)}</p>`;
    return `<details class="ca-tl-body"><summary>${esc(oneLine.slice(0, max))}…</summary><div class="ca-tl-text">${esc(raw)}</div></details>`;
  }

  /** 归因枚举 → 人话：此前直接透传 execution_gap/unclear 这类
   *  内部枚举，用户看不懂"为什么"。 */
  const ATTRIBUTION_LABELS = {
    knowledge_gap: ['cognition.attribution_knowledge_gap', '缺相关知识'],
    rule_gap: ['cognition.attribution_rule_gap', '规则不合适'],
    template_gap: ['cognition.attribution_template_gap', '缺合适的模板'],
    skill_gap: ['cognition.attribution_skill_gap', '缺对应技能'],
    execution_gap: ['cognition.attribution_execution_gap', '执行环节没做到位'],
    unclear: ['cognition.attribution_unclear', '原因不明确'],
  };
  function attributionLabel(value) {
    const entry = ATTRIBUTION_LABELS[String(value || '')];
    return entry ? T(entry[0], entry[1]) : '';
  }

  /** 任务经过块：点证据 chip 就地展开"当时
   *  这次任务发生了什么"——字段是内部语言（attribution 枚举、markdown
   *  原文、与目标重复的 expectedResult），逐项翻成人话：当时的目标 /
   *  实际发生（清洗+截断）/ 结果 / 为什么 / 学到的。 */
  function kstarEpisodeSection(route) {
    const id = String(route.kstarEpisodeId || '');
    if (!id) return '';
    const state = S.kstarEpisode;
    if (!state || state.episodeId !== id || state.loading) {
      return `<div class="sect-block"><div class="sub">${esc(T('cognition.kstar_episode_loading', '正在读取这次任务的经过…'))}</div></div>`;
    }
    // 失败态（读不到 ≠ 没有）：给失败说明与「收起」出口——收起后重新点开
    // 会重新走 loadKstarEpisode，天然重试，不冒充只有标题的空详情。
    if (state.failed) {
      return `<div class="sect-block ca-episode-detail">
        <div class="tt">${esc(T('cognition.kstar_episode_detail_title', '这次任务的经过'))}</div>
        <p class="note">${esc(T('cognition.kstar_episode_failed', '这次没读出这块内容。收起后重新点开，会再试一次。'))}</p>
        ${btn(T('common.close', '收起'), 'open-kstar-episode', { id: '', small: true })}
      </div>`;
    }
    const review = state.review || {};
    const goal = String((state.episode && state.episode.goal) || '').trim();
    const expected = stripMarkdown(review.expectedResult);
    const actual = stripMarkdown(review.actualResult).slice(0, 160);
    const outcomeText = {
      better_than_expected: T('cognition.review_outcome_better', '比预期好'),
      met_expected: T('cognition.review_outcome_met', '符合预期'),
      worse_than_expected: T('cognition.review_outcome_worse', '比预期差'),
      unclear: T('cognition.review_outcome_unclear', '结果不明'),
    }[String(review.outcome || '')] || '';
    const row = (label, value) => value ? `<div class="meta-item"><span class="meta-k">${esc(label)}</span><span class="meta-v">${esc(String(value))}</span></div>` : '';
    return `<div class="sect-block ca-episode-detail">
      <div class="tt">${esc(T('cognition.kstar_episode_detail_title', '这次任务的经过'))}</div>
      <div class="meta-row">
        ${row(T('cognition.kstar_episode_goal_label', '当时的任务'), goal)}
        ${expected && expected !== goal ? row(T('cognition.review_signal_expected', '期望的结果'), expected) : ''}
        ${row(T('cognition.review_signal_actual', '实际发生'), actual)}
        ${row(T('cognition.review_signal_outcome', '结果'), outcomeText)}
        ${row(T('cognition.review_signal_attribution', '为什么'), attributionLabel(review.attribution))}
        ${row(T('cognition.kstar_lesson_label', '沉淀的经验'), review.lesson)}
      </div>
      ${btn(T('common.close', '收起'), 'open-kstar-episode', { id: '', small: true })}
    </div>`;
  }

  /** 复盘结果枚举 → 人话（三处共用：任务经过 / 复盘依据 / 依据链）。 */
  function reviewOutcomeText(value) {
    return {
      better_than_expected: T('cognition.review_outcome_better', '比预期好'),
      met_expected: T('cognition.review_outcome_met', '符合预期'),
      worse_than_expected: T('cognition.review_outcome_worse', '比预期差'),
      unclear: T('cognition.review_outcome_unclear', '结果不明'),
    }[String(value || '')] || '';
  }

  /** 结论 reason 是主进程写的人话短句，但句子里嵌了内部 id（「aa-…」/「ksf-…」）——
   *   铁律：rawId 不上屏。已知资产换标题、其余换泛称，句子其余部分照原样。
   *  只认主进程真的会写进结论的那几种前缀（aa/aur/kio/kse/ksf/ksr/ksp/rcand/rcap/
   *  immediate）：宁可漏掉没见过的前缀，也不拿通用规则去改人话里的连字符词。 */
  const INTERNAL_ID_RE = /\b(?:aa|aur|kio|kse|ksf|ksr|ksp|rcand|rcap|immediate)-[A-Za-z0-9-]{2,}\b/g;
  function stripInternalIds(text) {
    return String(text || '').replace(INTERNAL_ID_RE, (id) => {
      const asset = S.assets.find((row) => String(row.id) === id);
      if (asset) return String(asset.title || '').trim() || T('cognition.improvement_ref_asset_generic', '这条方法');
      return T('cognition.improvement_ref_generic', '相关记录');
    });
  }

function overviewEntryTitle(recs, record) {
    if (record.kind === 'rule') return String(record.name || record.id);
    const subject = recs[record.subjectId];
    const definition = recs[record.definitionId];
    const left = subject ? String(subject.name || subject.id) : String(record.subjectId || '');
    const right = definition ? String(definition.name || definition.id) : String(record.definitionId || '');
    return [left, right].filter(Boolean).join(' · ') || String(record.id);
  }

  function overviewModel() {
    const recs = (S.ontologySnapshot && S.ontologySnapshot.records) || {};
    const modules = Object.values(recs)
      .filter((record) => record && record.kind === 'module' && (!record.status || record.status === 'active'))
      .map((module) => {
        const counts = { definition: 0, entity: 0, assertion: 0, rule: 0, reference: 0 };
        const entries = [];
        for (const record of Object.values(recs)) {
          if (!record || record.kind === 'module' || record.moduleId !== module.id) continue;
          if (record.kind === 'definition' || record.kind === 'entity' || record.kind === 'reference') {
            counts[record.kind] += 1;
            continue;
          }
          if (record.kind !== 'assertion' && record.kind !== 'rule') continue;
          if (record.status && record.status !== 'active' && record.status !== 'paused') continue;
          counts[record.kind] += 1;
          entries.push({
            id: String(record.id),
            kind: record.kind,
            title: overviewEntryTitle(recs, record),
            version: Number(record.version || 1),
            at: String(record.updatedAt || record.createdAt || ''),
          });
        }
        entries.sort((a, b) => (b.at || '').localeCompare(a.at || '') || a.title.localeCompare(b.title, 'zh-Hans-CN'));
        return { id: String(module.id), name: String(module.name || module.id), counts, entries };
      });
    const skills = Array.isArray(S.summarySkills && S.summarySkills.items)
      ? S.summarySkills.items.filter((item) => item && item.home === 'skill').map((item) => ({
        id: String(item.id),
        title: String(item.title || item.id),
        source: String(item.source || ''),
        status: String(item.status || ''),
        used: Number((item.usage && item.usage.tasks) || 0),
        current: item.versionSummary && item.versionSummary.current ? String(item.versionSummary.current) : '',
        versions: Number((item.versionSummary && item.versionSummary.count) || 0),
        at: String((item.versionSummary && item.versionSummary.lastAt) || ''),
      }))
      : [];
    modules.sort((a, b) => (b.entries.length - a.entries.length) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
    const ontologyTotal = modules.reduce((n, module) => n + module.entries.length, 0);
    const recent = modules
      .flatMap((module) => module.entries
        .filter((entry) => entry.at)
        .map((entry) => ({ ...entry, moduleId: module.id })))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 4);
    const sourceCount = S.sources.reduce((n, group) => n + (Array.isArray(group.items) ? group.items.length : 0), 0);
    const captureCount = Array.isArray(S.captures) ? S.captures.length : 0;
    return {
      modules,
      skills,
      recent,
      ontologyTotal,
      skillTotal: skills.length,
      usedSkillTasks: skills.reduce((n, skill) => n + skill.used, 0),
      sourceCount,
      captureCount,
    };
  }

  /* ────────────────────────── 认知树（插画版） ────────────────────────── */
  /* 树 = 本体、树冠 = 认知技能、土壤 = 历史对话原料；数据量决定插画阶段：
     种子（0 条）→ 发芽（1–9）→ 幼苗（10–49）→ 小树（50–299）→ 成树（300+）。
     本体牌子挂在树冠两侧、技能牌在冠顶，两者都是导航，不在树页就地展开。 */

  function treeStageOf(records) {
    if (records < 1) return 'seed';
    if (records < 10) return 'sprout';
    if (records < 50) return 'sapling';
    if (records < 300) return 'young';
    return 'mature';
  }

  /** 本体模块与其启用记录数：definition/entity/assertion/rule 的 active 记录，
   *  与本体目录卡片同口径；技能指针容器（系统模块）不画成本体。 */
  function treeModuleRows() {
    const recs = (S.ontologySnapshot && S.ontologySnapshot.records) || {};
    const systemIds = new Set(Array.isArray(S.ontologySystemModuleIds) ? S.ontologySystemModuleIds : []);
    return Object.values(recs)
      .filter((record) => record && record.kind === 'module'
        && (!record.status || record.status === 'active') && !systemIds.has(record.id))
      .map((module) => {
        let records = 0;
        for (const record of Object.values(recs)) {
          if (!record || record.kind === 'module' || record.moduleId !== module.id) continue;
          if (record.status !== 'active') continue;
          if (record.kind === 'definition' || record.kind === 'entity' || record.kind === 'assertion' || record.kind === 'rule') records += 1;
        }
        return { id: String(module.id), name: String(module.name || module.id), records };
      })
      .sort((a, b) => (b.records - a.records) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }

  function treeClipName(name) {
    const chars = Array.from(name);
    return chars.length <= 16 ? name : `${chars.slice(0, 15).join('')}…`;
  }

  /** 本体牌子：挂在树冠两侧，点开进入该本体模块。 */
  function treeModulePill(row, side, top, single) {
    const hint = T('cognition.tree_module_hint', '{name} · {n} 条记录；点击进入这个本体', { name: row.name, n: String(row.records) });
    const aria = T('cognition.tree_module_aria', '{name}，{n} 条记录，点开进入这个本体', { name: row.name, n: String(row.records) });
    const left = side < 0 ? (single ? 42 : 37) : 63;
    const dim = row.records === 0;
    return `<div class="tree-pill${side < 0 ? ' is-left' : ''}${dim ? ' is-dim' : ''}" style="top:${top.toFixed(2)}%;left:${left}%"
      ${roleBtn(`data-act="tree-record" data-module="${esc(row.id)}" aria-label="${esc(aria)}"`)} title="${esc(hint)}">
      <span class="n">${esc(treeClipName(row.name))}</span><span class="c">· ${row.records} 条</span>
    </div>`;
  }

  /* ────────────────────────── 资产详情 ────────────────────────── */

  /* 会话名 join：使用记录事件只带 conversationId，用户看不懂裸 id——按来源
   * 清单里的会话项翻成标题；join 不到（会话已删/老数据无此字段）用泛称，
   * 不编造名字。整句叙事见 proofSentence。（自独立使用记录页
   * 迁入资产详情，成为资产详情的使用记录区。） */
  function conversationNames() {
    const names = new Map();
    for (const group of S.sources) {
      for (const item of Array.isArray(group.items) ? group.items : []) {
        if (item.kind === 'conversation' && item.id) names.set(String(item.id), String(item.title || ''));
      }
    }
    // 目录只有 100 条窗口，窗口外的会话此前一律退化成「一次对话里」（
    // 「可定位会话」不成立）。批量标题口是权威，覆盖目录里的同名旧值。
    const titles = S.conversationTitles || {};
    for (const cid of Object.keys(titles)) {
      const title = String(titles[cid] || '').trim();
      if (title) names.set(String(cid), title);
    }
    return names;
  }
  function proofWherePhrase(names, conversationId) {
    const name = conversationId ? names.get(String(conversationId)) : '';
    // name 不在此处 esc：proofSentence 的返回值整体过 esc（T() 只做占位
    // 替换），内层再转义会把 & < > 显示成实体（双重转义）。
    return name
      ? T('cognition.proof_where_named', '对话《{name}》里', { name })
      : T('cognition.proof_where_generic', '一次对话里');
  }
  /** 事件整句化：一句话说明在什么时间、哪个对话里被怎么用。
   *  knownVersions：该资产现存的版本号集合——使用记录忠实保留历史，引用
   *  的版本可能已被删除（版本真删上线后很常见），裸标 v5 用户会懵"v5 是
   *  啥，我只有 v1/v2"；不在集合内的标注"当时的版本后来已删除"。 */
  function proofSentence(names, proof, knownVersions) {
    const refs = proof.refs || {};
    const when = fmtDate(proof.occurredAt);
    const where = proofWherePhrase(names, refs.conversationId);
    const version = refs.version
      ? (knownVersions && knownVersions.size && !knownVersions.has(String(refs.version))
        ? T('cognition.proof_version_deleted', '（当时的 v{n}，该版本后来已删除）', { n: String(refs.version) })
        : T('cognition.proof_version_suffix', '（v{n}）', { n: String(refs.version) }))
      : '';
    const kind = String(proof.kind || '');
    if (kind === 'usage_recorded') {
      // 按 outcome 说清"怎么用到的"：宿主注入、
      // 模型自读、派发授予一律不宣称"被实际采用"——是否采用只看「实际采用记录」
      // （有据回执）。旧记录没有 outcome，按中性"带进上下文"表述。
      const outcome = String(refs.usageOutcome || '');
      if (outcome === 'agent_read') {
        return T('cognition.proof_sentence_agent_read', '{when}，{where}的模型读取了这条内容{version}', { when, where, version });
      }
      if (outcome === 'dispatched') {
        return T('cognition.proof_sentence_dispatched', '{when}，这条内容被派发给执行者{version}', { when, version });
      }
      if (outcome === 'succeeded' || outcome === 'degraded' || outcome === 'rejected') {
        return T('cognition.proof_sentence_transfer', '{when}，{where}的这次使用已核对结果{version}', { when, where, version });
      }
      if (outcome === 'feedback_positive' || outcome === 'feedback_negative') {
        return T('cognition.proof_sentence_feedback', '{when}，你对这次使用给了评价{version}', { when, version });
      }
      return T('cognition.proof_sentence_brought_in', '{when}，{where}的这次任务把这条内容带进了上下文{version}', { when, where, version });
    }
    if (kind === 'projection_confirmed') {
      return T('cognition.proof_sentence_projected', '{when}，在{where}被任务带入{version}', { when, where, version });
    }
    if (kind === 'projection_revoked') {
      // 模型自选的撤销要在使用记录里看得见：否则"我撤过它"没有
      // 任何痕迹，只剩一堆"被带入任务"。
      return T('cognition.proof_sentence_attachment_revoked', '{when}，{where}的这次挂载被你撤销（此后的回合不再带上）', { when, where });
    }
    if (kind === 'asset_created') {
      return T('cognition.proof_sentence_created', '{when}，这条内容被创建', { when });
    }
    if (kind === 'asset_version') {
      return T('cognition.proof_sentence_version', '{when}，保存了新版本{version}', { when, version });
    }
    if (kind === 'asset_version_selected') {
      return T('cognition.proof_sentence_version_selected', '{when}，选用 v{n} 为在用版本', { when, n: String(refs.version || '') });
    }
    if (kind === 'old_content_applied') {
      return T('cognition.proof_sentence_old_content_applied', '{when}，这条内容参与了旧内容整理', { when });
    }
    if (kind === 'old_content_undone') {
      return T('cognition.proof_sentence_old_content_undone', '{when}，这次旧内容整理被撤销', { when });
    }
    return T('cognition.proof_sentence_unknown', '{when}，{title}', { when, title: proofEventTitle(proof) });
  }

  /** 「被任务用过」计数（唯一公式，列表行 / 目录行 / 详情摘要共用；原「被带入任务」）：
   *  白名单事件（来自主进程）+ 防重复——一次带入在数据层会产生两条记录
   *  （projection_confirmed 与同投影的 usage_recorded/injected），必须按投影去重，
   *  否则一次带入被数成两次。没有投影关联的 usage 行按明确曝光路线计入；反馈不计数。明确是"另一条路线"
   *  （注入 / 模型自读 / 派发 / 迁移核对）时才另计；否则视作该投影自身的记录，
   *  **宁可少算不多算**。撤销事件单列不计。 */
  /** 资产详情的使用记录区（原独立「使用记录」页的按资产切片）。 */

  function detailTitleActions(options = {}) {
    const buttons = [];
    if (options.expandAct && typeof window.uiIconButton === 'function') {
      buttons.push(window.uiIconButton({
        icon: 'expand-detail', label: T('cognition.detail_expand', '展开详情'), size: 'sm',
        attrs: { 'data-act': options.expandAct },
      }));
    }
    if (options.closeAct && typeof window.uiIconButton === 'function') {
      buttons.push(window.uiIconButton({
        icon: 'x', label: T('common.close', '关闭'), size: 'sm',
        attrs: { 'data-act': options.closeAct },
      }));
    }
    return `<div class="ca-detail-title-actions">${buttons.join('')}</div>`;
  }
  // Both pages render the same version-owned content; actions remain page-owned.
  function cognitionContentFields(content, options = {}) {
    const missing = T('cognition.activity_not_recorded', '未记录');
    const controls = options.controls || {};
    const text = value => Array.isArray(value) ? value.join('；') || missing : String(value || missing);
    const value = (key, className = '') => {
      const recorded = key === 'applicableWhen' && hasLegacyGenericTaskScope(content) ? undefined : content[key];
      return controls[key] || `<p class="content-text ${className}">${esc(text(recorded))}</p>`;
    };
    const section = (label, html, cls = '') => `<section class="ca-library-content ca-detail-section ${cls}"><h3 class="ca-detail-section-title">${esc(label)}</h3>${html}</section>`;
    const part = options.part || 'all';
    const body = section(T(options.ontologyOnly ? 'cognition.ontology_proposal_description' : 'cognition.asset_content_section', options.ontologyOnly ? '完整变更说明' : '内容'), value('statement', 'ca-asset-body'))
      + section(T('cognition.detail_future_use', '用途'), options.ontologyOnly && !content.value ? `<p>${esc(T('cognition.detail_not_applicable', '不适用'))}</p>` : value('value'));
    const boundary = `<section class="ca-prototype-boundaries ca-detail-section"><h3 class="ca-detail-section-title">${esc(T('cognition.asset_boundary_section', '使用边界'))}</h3>
        ${options.omitUseHint ? '' : `<p class="note">${esc(T('cognition.library_use_hint', '启用不代表所有任务自动使用；仍需满足范围、来源与任务条件。'))}</p>`}
        <div class="ca-detail-kv">
          <div class="ca-detail-kv-row"><span class="ca-detail-kv-label">${esc(T('cognition.library_scope', '使用范围'))}</span><div class="ca-detail-kv-value">${controls.scope || assetLibraryScopeSection(content)}</div></div>
          <div class="ca-detail-kv-row"><span class="ca-detail-kv-label">${esc(T('cognition.detail_conditions', '适用条件'))}</span><div class="ca-detail-kv-value">${value('applicableWhen')}</div></div>
          <div class="ca-detail-kv-row"><span class="ca-detail-kv-label">${esc(T('cognition.detail_exceptions', '禁止与例外'))}</span><div class="ca-detail-kv-value">${value('forbiddenWhen')}</div></div>
        </div></section>`;
    if (part === 'body') return body;
    if (part === 'boundary') return boundary;
    return body + boundary;
  }
  function detailFoldSection(key, label, html, options = {}) {
    return `<details class="details ${esc(options.className || '')}" data-detail-fold-key="${esc(key)}"${options.open ? ' open' : ''}><summary>${esc(label)}</summary>${html}</details>`;
  }
  function cognitionRelated(content, options = {}) {
    const items = new Map();
    const add = (label, action, attrs) => {
      const key = `${label}\u0000${attrs.id}`;
      if (!items.has(key)) items.set(key, { label, action, attrs, count: 0 });
      items.get(key).count += 1;
    };
    for (const ref of content.relations || []) {
      const target = (S.assets || []).find(item => item.id === ref.assetId);
      add(target?.title || T('cognition.detail_related_cognition', '关联认知'), 'go-inbox-asset', { id: ref.assetId });
    }
    for (const ref of content.ontologyRefs || []) {
      const record = S.ontologySnapshot?.records?.[ref.recordId];
      const moduleRecord = S.ontologySnapshot?.records?.[ref.moduleId];
      const fallback = moduleRecord?.name
        ? T('cognition.detail_related_ontology_unnamed_in', '{module} · 未命名记录', { module: moduleRecord.name })
        : T('cognition.detail_related_ontology_unnamed', '未命名本体记录');
      add(record?.name || record?.title || fallback, 'open-ontology', { data: { 'module-id': ref.moduleId, 'record-id': ref.recordId } });
    }
    const relations = [...items.values()].map(item => btn(item.count > 1 ? `${item.label} ×${item.count}` : item.label,
      item.action, { ...item.attrs, small: true, className: 'rnm' }));
    if (!relations.length) return '';
    const label = T('cognition.detail_related', '关联认知与本体');
    return options.fold ? detailFoldSection('related', label, relations.join(''), { className: 'ca-library-related' })
      : `<section class="ca-library-related ca-detail-section"><h3 class="ca-detail-section-title">${esc(label)}</h3>${relations.join('')}</section>`;
  }
  function cognitionSourceParts(refs = [], stateKey = '', listDetail = false) {
    const evidenceState = S.reviewEvidence?.[stateKey];
    const rank = entry => (entry.resolved?.state === 'available' ? 4 : 0)
      + (entry.resolved?.excerpt ? 2 : 0) + (entry.view.state === 'available' ? 1 : 0)
      - (entry.ref.degraded === true ? 1 : 0);
    const groups = new Map();
    for (const ref of refs) {
      const resolved = evidenceState?.items?.find(item => item.ref?.kind === ref.kind && item.ref?.id === ref.id);
      const view = resolveSourceRef(resolved?.title ? { ...ref, title: resolved.title } : ref);
      const key = view.kind === 'conversation' && view.openTarget
        ? `conversation:${view.openTarget}` : `${ref.kind}:${ref.id || ref.ref || ''}`;
      const entry = { ref, resolved, view };
      const group = groups.get(key);
      if (!group) groups.set(key, { ...entry, count: 1 });
      else {
        group.count += 1;
        if (rank(entry) > rank(group)) Object.assign(group, entry);
      }
    }
    const rows = [...groups.values()].map(({ ref, resolved, view, count }) => {
      const activity = String(stateKey).startsWith('candidate:') && S.route?.name === 'activity';
      const detail = activity || (String(stateKey).startsWith('asset:') && ['overview', 'activity'].includes(S.route?.name));
      if (detail && /^会话\s+[\w-]+\/[\w-]+(?:\s*·|$)|^(?:[a-z]+[-_])?[a-f0-9]{12,}(?:\/msg_[a-f0-9]+)?(?:…|\.\.\.)?$/i.test(view.name)) {
        view.name = ''; view.state = 'unavailable'; view.openRoute = 'none';
      }
      const missingSource = resolved?.state === 'missing';
      const unavailable = missingSource || ['unavailable', 'changed', 'ambiguous', 'unmatched'].includes(resolved?.state) || view.state === 'unavailable' || ref.degraded === true;
      const located = detail && !!ref.locator;
      const readableLocated = located && resolved?.state === 'available';
      const label = missingSource ? T('cognition.source_missing', '来源缺失，等待补充资料') : view.state === 'processing' ? T('cognition.evidence_source_processing', '来源整理中') : unavailable ? T('cognition.source_unavailable_label', '来源记录不可用')
        : view.state === 'immediate' ? T('cognition.evidence_immediate_note', '对话中当场记（无独立会话出处）')
          : view.name || T('cognition.evidence_fallback', '来源记录');
      const checkedLegacy = listDetail && detail && !located && view.openRoute === 'conversation';
      const verifiedLink = !unavailable && resolved?.state !== 'read_failed' && (readableLocated && resolved.openTarget || checkedLegacy);
      const open = verifiedLink
        ? btn(T('cognition.activity_view_source', '查看来源 ›'), 'open-review-source', { id: ref.id, small: true, className: 'rnm ca-review-source-link', data: { 'evidence-key': stateKey, 'source-kind': ref.kind } })
        : located || checkedLegacy ? '' : !unavailable && view.openRoute === 'conversation'
        ? btn(T('cognition.activity_view_source', '查看来源 ›'), 'open-conversation', { id: view.openTarget, small: true, className: 'rnm ca-review-source-link' })
        : !unavailable && view.openRoute === 'kstar'
          ? btn(T('cognition.activity_view_source', '查看来源 ›'), 'open-kstar-episode', { id: view.openTarget, small: true, className: 'rnm ca-review-source-link' }) : '';
      // 摘录只能来自服务端保留的来源数据；不可用/撤权来源不展示旧摘录。
      const excerpt = !unavailable && (!located || readableLocated) && view.state !== 'processing' ? String(resolved ? resolved.excerpt || '' : ref.excerpt || '').trim() : '';
      const quoteMarkup = excerpt
        ? `<blockquote class="ca-review-quote">${resolved?.excerptKind === 'conversation_context' ? `<span class="ca-review-excerpt-label">${esc(T('cognition.prototype_context_excerpt', '来源对话节选（供核对）'))}</span>` : ''}${esc(excerpt)}</blockquote>`
        : '';
      const excerptMarkup = excerpt.length > 140
        ? `<details class="ca-source-excerpt"><summary>${esc(T('cognition.source_excerpt_expand', '展开摘录'))}</summary>${quoteMarkup}</details>`
        : quoteMarkup;
      const sourceLabel = !unavailable && view.state === 'available' && view.openRoute === 'kstar' ? T('cognition.evidence_task_review', '任务复盘：{title}', { title: view.name || T('cognition.evidence_task_review_generic', '一次任务') }) : !unavailable && view.state === 'available' && view.kind === 'conversation' && view.name ? T('cognition.evidence_conversation_named', '对话：《{name}》', { name: view.name }) : label;
      const issue = unavailable || resolved?.state === 'read_failed' || Boolean(located && !resolved && (evidenceState?.error || evidenceState?.loaded));
      const countMark = count > 1 ? `<span class="ca-source-count">×${count}</span>` : '';
      return { issue, html: `<div class="ca-review-source"><div class="ca-review-source-head"><span>${esc(sourceLabel)}${countMark}</span>${open}</div>${readableLocated && resolved.location ? `<p class="note">${esc(T('cognition.activity_source_lines', '原文第 {start}–{end} 行', { start: String(resolved.location.startLine), end: String(resolved.location.endLine) }))}</p>` : ''}${excerpt ? excerptMarkup : missingSource ? '' : `<p class="note">${esc(located && !resolved ? evidenceState?.error || (evidenceState?.loaded ? T('cognition.source_unavailable_label', '来源记录不可用') : T('common.loading', '加载中…')) : resolved?.state === 'changed' ? T('cognition.activity_source_changed', '来源内容发生变化，需要重新核对原文。') : resolved?.state === 'ambiguous' ? T('cognition.activity_source_ambiguous', '找到多处相同原文，尚未确定引用位置。') : resolved?.state === 'unmatched' ? T('cognition.activity_source_unmatched', '来源线索已保留，但未在对应消息或附件中找到原文。') : unavailable ? T('cognition.activity_source_unavailable', '当前无法读取此来源，不能核对原文；其他可用来源仍可逐项查看。') : resolved?.state === 'read_failed' ? T('cognition.prototype_evidence_failed', '来源原文暂时无法读取，请重试或打开来源核对。') : T('cognition.activity_source_no_excerpt', '此来源未保留原文摘录，请打开来源核对。'))}</p>`}</div>` };
    });
    const missing = `<p class="note">${esc(T('cognition.activity_not_recorded', '未记录'))}</p>`;
    const renderRows = list => {
      const html = list.map(row => row.html);
      if (html.length <= 5) return html.join('');
      return `${html.slice(0, 5).join('')}<details class="ca-source-more"><summary>${esc(T('cognition.source_more', '查看全部 {n} 条', { n: String(html.length) }))}</summary>${html.slice(5).join('')}</details>`;
    };
    const contentRows = rows.filter(row => !row.issue);
    return {
      rows: rows.length ? renderRows(rows) : missing,
      content: contentRows.length ? renderRows(contentRows) : (rows.length ? '' : missing),
      alerts: rows.filter(row => row.issue).map(row => row.html).join(''),
    };
  }
  function cognitionSourceRows(refs, stateKey) {
    return cognitionSourceParts(refs, stateKey).rows;
  }
  function cognitionSourceSection(content, options = {}) {
    const label = T('cognition.detail_sources', '依据与来源');
    if (!options.fold) return `<section class="ca-review-evidence ca-detail-section"><h3 class="ca-detail-section-title">${esc(label)}</h3>${content}</section>`;
    return (options.alerts ? `<div class="ca-detail-source-alerts" role="status">${options.alerts}</div>` : '')
      + detailFoldSection('sources', label, content, { open: options.open, className: 'ca-review-evidence' });
  }
  function cognitionSources(refs = [], stateKey, options = {}) {
    const parts = options.parts || cognitionSourceParts(refs, stateKey, options.listDetail != null ? !!options.listDetail : !!options.fold);
    const content = !refs.length && options.empty !== undefined ? options.empty : options.fold ? parts.content : parts.rows;
    return cognitionSourceSection(`${options.before || ''}${content}${options.after || ''}`, {
      ...options, alerts: (options.alerts || '') + parts.alerts,
    });
  }
  function cognitionHistory(content, options = {}) {
    const trigger = options.candidateId ? ` data-act="activity-history" data-id="${esc(options.candidateId)}"` : '';
    return `<details class="details ca-review-history ca-detail-section"${options.open ? ' open' : ''}><summary${trigger}>${esc(T('cognition.detail_history', '版本与使用记录'))}</summary><div class="ca-review-history-body">${content}</div></details>`;
  }
  // Adopt the existing native disclosures in the two list-side inspectors.
  // Move nodes rather than recreate controls: summary actions, field values,
  // native keyboard behavior and business-owned open state stay on their nodes.
  function styleDetailDisclosures(root) {
    const details = root?.querySelectorAll?.('.ca-detail-card:is(.ca-activity-detail,.ca-library-detail) .ca-detail-body details, .ca-detail-expand .ca-detail-body details') || [];
    for (const detail of details) {
      if (detail.classList.contains('ca-detail-disclosure')) continue;
      const summary = Array.from(detail.children).find(child => child.tagName === 'SUMMARY');
      if (!summary) continue;
      const title = document.createElement('span');
      title.className = 'ca-detail-disclosure-title';
      while (summary.firstChild) title.appendChild(summary.firstChild);
      summary.innerHTML = window.uiIconHtml('chevron-right', 'ca-detail-disclosure-icon');
      summary.appendChild(title);
      const body = document.createElement('div');
      body.className = 'ca-detail-disclosure-body';
      while (summary.nextSibling) body.appendChild(summary.nextSibling);
      detail.appendChild(body);
      detail.classList.add('ca-detail-disclosure');
    }
  }
  function versionContent(assetId, version) {
    const asset = (S.assets || []).find(item => String(item.id) === String(assetId));
    if (!asset || asset.status === 'purged' || S.assetsError) return null;
    const versions = S.assetVersions;
    if (versions?.assetId === assetId && !versions.loading) {
      if (versions.failed) return null;
      const snapshot = (versions.versions || []).find(item => String(item.version) === String(version))?.snapshot;
      if (snapshot) return snapshot;
    }
    // 当前记录可能就是这个版本本身。旧资产没有持久化版本行，这条兜底仍然
    // 有效。需要「版本链已读且为空时不得顶替」的调用方（资产修改审批）自己
    // 判空——那是调用方的契约，不在共享读取里一刀切。
    return String(asset.activeVersion || asset.version) === String(version) ? asset : null;
  }

  function savedDecisionContent(kind, decision) {
    const assetId = kind === 'candidate' ? decision.promotedAssetId : decision.assetId;
    const state = S.assetVersions;
    if (!assetId || state?.assetId !== assetId || state.loading || state.failed) return null;
    const row = (state.versions || []).find(item => kind === 'candidate'
      ? decision.reviewDecisionId && String(item.reason || '').split(';', 1)[0] === 'review_decision:' + decision.reviewDecisionId
      : decision.appliedVersion ? String(item.version) === String(decision.appliedVersion)
        : String(item.reason || '').includes('proposal=' + decision.id + '）') && Number(item.version) > Number(decision.baselineVersion));
    const content = row && versionContent(assetId, row.version);
    return content ? { content, version: row.version, assetId } : null;
  }
  /** 适用范围白话化。 */
  function scopeLabelText(raw) {
    const value = String(raw || '');
    if (!value) return T('cognition.asset_scope_unset', '还没设置');
    if (value === 'unspecified') return T('cognition.scope_unknown', '范围未记录');
    const known = {
      general: T('cognition.capture.scope_general', '跨任务通用'),
      report: T('cognition.capture.scope_report', '报告'),
      code: T('cognition.capture.scope_code', '编程'),
      review: T('cognition.capture.scope_review', '审查与评审'),
      product: T('cognition.capture.scope_product', '产品工作'),
    };
    if (known[value]) return known[value];
    if (value === 'personal') return T('cognition.asset_scope_personal', '个人对话');
    return value;
  }

  function hasLegacyGenericTaskScope(asset) {
    if (String(asset.scope || '').trim().toLowerCase() !== 'general') return false;
    const conditions = asset.applicableWhen;
    if (conditions?.length === 1 && /^处理通用(?:任务)?时$/.test(String(conditions[0]).trim())) return true;
    const editedFields = asset.userEditDecision?.changedFields;
    return !conditions?.length && asset.type === 'skill_method' && asset.origin !== 'manual'
      && !(Array.isArray(editedFields) && editedFields.includes('scope'))
      && Array.isArray(asset.evidenceRefs) && asset.evidenceRefs.some(isKstarEvidenceRef);
  }

  function assetLibraryScopeSection(asset) {
    const policy = asset.scopePolicy && typeof asset.scopePolicy === 'object' ? asset.scopePolicy : {};
    const options = S.assetScopeOptions || {};
    const names = (items, idField) => new Map((Array.isArray(items) ? items : []).filter(item => item && item[idField]).map(item => [String(item[idField]), String(item.name || item.displayName || item[idField])]));
    const agentNames = names(options.agents, 'agent_id'), spaceNames = names(options.spaces, 'space_id');
    if (!agentNames.has('commander')) agentNames.set('commander', T('cognition.asset_scope_main_agent', '主助手'));
    const dimensions = [
      ['agentIds', T('cognition.asset_scope_visible_agents', '可使用的智能体'), agentNames],
      ['workspaceIds', T('cognition.asset_scope_visible_spaces', '可使用的工作空间'), spaceNames],
      ['roleIds', T('cognition.asset_scope_visible_roles', '可使用的角色')],
      ['projectIds', T('cognition.asset_scope_visible_projects', '可使用的项目')],
      ['purposeTags', T('cognition.asset_scope_visible_purposes', '适用任务')],
      ['conversationKinds', T('cognition.asset_scope_visible_conversation_kinds', '适用会话类型')],
      ['fileKinds', T('cognition.asset_scope_visible_file_kinds', '适用文件类型')],
    ];
    const scope = hasLegacyGenericTaskScope(asset) ? ''
      : String(asset.scope || '').split(',').map(value => value.trim()).filter(Boolean).map(scopeLabelText).join('、');
    const baseDimensions = [
      ['agentIds', T('cognition.prototype_agent', '智能体'), agentNames],
      ['workspaceIds', T('cognition.prototype_workspace', '工作空间'), spaceNames],
      ['projectIds', T('cognition.prototype_project', '项目')],
      ['purposeTags', T('cognition.prototype_purpose', '用途')],
    ];
    const visible = [...baseDimensions, ...dimensions.filter(([key]) => !baseDimensions.some(([base]) => key === base) && Object.prototype.hasOwnProperty.call(policy, key))]
      .filter(([key]) => Object.prototype.hasOwnProperty.call(policy, key) && policy[key] !== null);
    const rows = visible.map(([key, label, lookup]) => {
      const ids = Array.isArray(policy[key]) ? policy[key].map(String) : null;
      const value = ids === null ? T('cognition.library_scope_incomplete', '范围信息不完整，请核对') : ids.length ? ids.map((id, index) => lookup ? lookup.get(id) || T(key === 'agentIds' ? 'cognition.asset_scope_missing_agent' : 'cognition.asset_scope_missing_space', key === 'agentIds' ? '已不可用的旧智能体限制 {n}' : '已不可用的旧工作空间限制 {n}', { n: String(index + 1) }) : id).join('、') : T('cognition.asset_scope_denied_all', '明确禁止任何对象使用');
      return `<span>${esc(label)}</span><span>${esc(value)}</span>`;
    }).join('');
    return `<div class="ca-library-scope"><p class="ca-library-scope-summary">${esc(scope || T('cognition.scope_unknown', '范围未记录'))}</p>${rows ? `<div class="ca-prototype-kv">${rows}</div>` : ''}<p class="note ca-review-footnote">${esc(T('cognition.library_scope_usage_note', '是否使用仍取决于任务匹配、状态与来源权限。'))}</p></div>`;
  }

  /** 存量治理：同义资产归并面板——同类型的其他条目可选为
   *  归并目标，本条版本链并入它（本条归档、较新内容为在用）。 */
function overviewSummaryHtml() {
    const model = overviewModel();
    const pending = Number(NS.stats().pending || 0);
    const statCard = (value, label, sub, act) => `<div class="ov-stat" ${roleBtn()} data-act="${act}">
      <b>${esc(String(value))}</b><span class="lb">${esc(label)}</span><span class="sb">${esc(sub)}</span>
    </div>`;
    const stats = [
      statCard(model.ontologyTotal, T('cognition.ov_stat_ontology', '本体'), T('cognition.ov_stat_ontology_sub', '{k} 个领域', { k: String(model.modules.length) }), 'tree-core'),
      statCard(model.skillTotal, T('cognition.ov_stat_skill', '认知技能'), T('cognition.ov_stat_skill_sub', '累计用过 {u} 次', { u: String(model.usedSkillTasks) }), 'go-skill-home'),
      statCard(pending, T('cognition.ov_stat_pending', '待确认'), pending ? T('cognition.ov_stat_pending_go', '去审批处理') : T('cognition.ov_stat_pending_none', '没有要处理的'), 'go-review'),
      statCard(model.sourceCount, T('cognition.ov_stat_sources', '来源记录'), T('cognition.ov_stat_sources_sub', '整理 {c} 份', { c: String(model.captureCount) }), 'go-review'),
    ].join('');
    const feed = [];
    for (const entry of model.recent.slice(0, 3)) {
      feed.push({
        at: entry.at,
        html: `<div class="ov-row ov-line" ${roleBtn()} data-act="tree-record" data-module="${esc(entry.moduleId)}" data-record="${esc(entry.id)}" data-version="${entry.version}">
          ${chip(T('cognition.ov_feed_record_tag', '本体'), 'green')}
          <span class="ov-name">${esc(entry.title)}</span>
          <span class="ov-time">${esc(fmtDate(entry.at))}</span>
        </div>`,
      });
    }
    for (const skill of model.skills.slice(0, 2)) {
      if (!skill.at) continue;
      feed.push({
        at: skill.at,
        html: `<div class="ov-row ov-line" ${roleBtn()} data-act="tree-skill" data-id="${esc(skill.id)}">
          ${chip(T('cognition.ov_feed_skill_tag', '技能'), 'line')}
          <span class="ov-name">${esc(skill.title)}${skill.current ? ` v${esc(skill.current)}` : ''}</span>
          <span class="ov-time">${esc(fmtDate(skill.at))}</span>
        </div>`,
      });
    }
    feed.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const feedRows = feed.slice(0, 5).map((item) => item.html).join('');
    return `<div class="ov-summary">
      <div class="ov-stats">${stats}</div>
      <div class="ov-panel ov-feed-panel">
        ${sectionHead(T('cognition.ov_feed', '最近变化'), '')}
        ${feedRows ? `<div class="ov-feed">${feedRows}</div>` : `<div class="ov-empty">${empty(T('cognition.ov_feed_empty', '最近没有新的变化'), '')}</div>`}
      </div>
    </div>`;
  }

  /* ────────────────────────── 视图:认知树(独立页) ────────────────────────── */
  /* 整屏插画 + 树冠两侧的本体牌子 + 冠顶技能牌；数字与运行总控台同源（本体快照、
   * 来源与整理），树页不另立口径。 */

  function viewTree() {
    if (S.ontologyError) {
      return `<div class="tree-stage is-error">${empty(
        T('cognition.tree_load_failed', '认知树暂时画不出来'),
        T('cognition.tree_load_failed_hint', '本体数据没有读到，这不代表你还没有本体。'),
        btn(T('common.retry', '重试'), 'refresh', { primary: true }),
      )}</div>`;
    }
    const modules = treeModuleRows();
    const total = modules.reduce((n, row) => n + row.records, 0);
    const skills = Array.isArray(S.summarySkills && S.summarySkills.items)
      ? S.summarySkills.items.filter((item) => item && item.home === 'skill').length : 0;
    const stage = treeStageOf(total);
    const sourceCount = S.sources.reduce((n, group) => n + (Array.isArray(group.items) ? group.items.length : 0), 0);
    const captureCount = Array.isArray(S.captures) ? S.captures.length : 0;

    const left = [];
    const right = [];
    modules.forEach((row, index) => (index % 2 ? right : left).push(row));
    const single = modules.length === 1;
    const rowTop = (i, k) => (k <= 1 ? 40 : 31 + (27 * i) / (k - 1));
    const pills = [
      ...left.map((row, i) => treeModulePill(row, -1, rowTop(i, left.length), single)),
      ...right.map((row, i) => treeModulePill(row, 1, rowTop(i, right.length), single)),
    ].join('');
    const skillTitle = T('cognition.tree_skills_title', '认知技能 · {n}', { n: String(skills) });
    const skillHint = T('cognition.tree_skill_hint', '认知技能 {n} 个，点开进入认知技能页', { n: String(skills) });
    const skillPill = skills
      ? `<div class="tree-pill is-skills" ${roleBtn(`data-act="go-skill-home" aria-label="${esc(skillHint)}"`)} title="${esc(skillHint)}">
        <span class="dot"></span><span class="n">${esc(skillTitle)}</span>
      </div>`
      : '';
    const hint = stage === 'seed'
      ? T('cognition.tree_hint_seed', '0 条本体记录。历史对话先沉在土里——整理出第一段本体，种子就会破壳。')
      : T('cognition.tree_hint_growing', '当前 {m} 个本体、{r} 条记录、{s} 个认知技能。', {
        m: String(modules.length), r: String(total), s: String(skills),
      });

    return `
      <div class="tree-stage${S.ontologySnapshot ? '' : ' is-loading'}">
        <div class="fl-top">
          <div class="ft ft-title">${esc(T('cognition.tree_panel_title', '我的认知树'))}</div>
          <div class="ft">${esc(hint)}</div>
        </div>
        <img class="tree-art" src="../resources/tree/${stage}.png" alt="" draggable="false">
        <div class="tree-pills">${pills}${skillPill}</div>
        <div class="tree-soil">
          <div>${esc(T('cognition.tree_soil_label', '土壤 · 记录 {s} · 整理 {c}', { s: String(sourceCount), c: String(captureCount) }))}</div>
          <div class="sub">${esc(T('cognition.tree_soil_hint', '历史对话等原料在这里生根'))}</div>
        </div>
        <div class="fl-bottom">
          <div class="legend">
            <span class="k"><span class="dt" style="background:var(--color-ca-trunk)"></span>${esc(T('cognition.tree_legend_body', '树 = 认知本体'))}</span>
            <span class="k"><span class="dt" style="background:var(--color-ca-crown-3)"></span>${esc(T('cognition.tree_legend_crown', '树冠 = 认知技能'))}</span>
            <span class="k"><span class="dt" style="background:var(--soil)"></span>${esc(T('cognition.tree_legend_soil', '土壤只作说明'))}</span>
          </div>
        </div>
      </div>`;
  }

  /* ────────────────────────── 视图:本体工作台 ────────────────────────── */
  /* 新工作台以独立 classic script 懒加载到这个挂载点；旧 personal-ontology 页
   * 已退役（深链在 boot.js 归一化为 recall），本体工作台是唯一入口。 */

  /** 本体页只有一个入口：模块与记录由工作台呈现，迁移知识按模块归位。 */
  function viewOntology() {
    return '<div id="ca-ontology-mount" class="ca-ontology-mount"></div>';
  }

  /* 认知技能：只呈现 cognition_owned=true 的自建技能；正文与版本仍在技能库。 */
  function viewSkillHome(route = {}) {
    const state = S.skillHome || {};
    const items = Array.isArray(state.items) ? state.items : [];
    const loading = !state.loaded && !state.error;
    const selectedId = String(route.skillId || '');
    const statusLabel = (status) => status === 'active'
      ? T('cognition.skill_status_active', '启用')
      : status === 'paused' ? T('cognition.skill_status_paused', '已停用') : String(status || '');
    const sourceLabel = (source) => source === 'formed'
      ? T('cognition.skill_source_formed', '形成')
      : source === 'migrated' ? T('cognition.skill_source_migrated', '迁移')
        : source === 'manual' ? T('cognition.skill_source_manual', '手动纳入') : '';
    const versionLabel = (item) => item.version
      ? `v${item.version}`
      : T('cognition.skill_version_unrecorded', '未记录');
    const statusTag = (status) => status && status !== 'active'
      ? chip(statusLabel(status), status === 'paused' ? 'amber' : 'line') : '';
    const versionOperationLabel = (operation) => {
      if (operation === 'install') return T('cognition.skill_version_op_install', '创建');
      if (operation === 'evolution') return T('cognition.skill_version_op_evolution', '晋升');
      if (operation === 'manual_edit') return T('cognition.skill_version_op_manual_edit', '手工修改');
      if (operation === 'rollback') return T('cognition.skill_version_op_rollback', '回退');
      if (operation === 'migration') return T('cognition.skill_version_op_migration', '补记基线');
      return operation || T('cognition.skill_version_op_unknown', '版本变更');
    };
    const proposals = Array.isArray(S.skillEvolution?.items) ? S.skillEvolution.items : [];
    const proposalsFor = (skillId) => proposals.filter((row) => String(row.skillId) === String(skillId));
    const proposalActionable = (proposal) => proposal?.actionability?.actionable !== false;
    const evolutionLabel = (proposal) => {
      const status = String(proposal?.status || '');
      if ((status === 'staged' || status === 'confirmed') && !proposalActionable(proposal)) {
        return T('cognition.evolution_inactive', '已失效');
      }
      if (status === 'promoted') {
        return `${T('cognition.skill_evolution_promoted', '晋升')}${proposal.promotedVersion ? ` v${proposal.promotedVersion}` : ''}`;
      }
      if (status === 'rolled_back') return T('cognition.skill_evolution_rolled_back', '已回退');
      if (status === 'confirmed') return T('cognition.skill_evolution_confirmed', '已确认');
      if (status === 'staged') return T('cognition.skill_evolution_staged', '待审批');
      if (status === 'rejected') return T('cognition.skill_evolution_rejected', '已拒绝');
      return status || T('cognition.skill_evolution_none', '无');
    };
    const evalLabel = (proposal) => {
      const status = String(proposal?.eval?.status || '');
      if (status === 'passed') return T('cognition.skill_evolution_eval_passed', '用例通过');
      if (status === 'failed') return T('cognition.skill_evolution_eval_failed', '用例未通过');
      if (status === 'not_executable') return T('cognition.skill_evolution_eval_not_executable', '无可执行用例');
      if (status === 'unavailable') return T('cognition.skill_evolution_eval_unavailable', '未跑用例');
      return '';
    };
    const cards = items.map((item) => {
      const title = item.displayTitle || item.title || item.id;
      const source = sourceLabel(item.source);
      const latestProposal = proposalsFor(item.id)[0];
      const pending = String(latestProposal?.status || '') === 'staged' && proposalActionable(latestProposal);
      const inactiveProposal = latestProposal
        && (latestProposal.status === 'staged' || latestProposal.status === 'confirmed')
        && !proposalActionable(latestProposal);
      const marks = [
        source ? chip(source, 'line') : '',
        item.forkedFrom ? chip(T('cognition.skill_fork_tag', '派生'), 'line') : '',
        item.upstreamPending ? chip(T('cognition.skill_upstream_chip', '上游待整合 v{from}→{to}', { from: String(item.upstreamPending.fromVersion), to: String(item.upstreamPending.toVersion) }), 'amber') : '',
      ].filter(Boolean).join('');
      const avatar = esc(Array.from(String(title).trim())[0] || '?');
      const evolutionShort = latestProposal ? evolutionLabel(latestProposal) : T('cognition.skill_evolution_none', '无');
      const meta = [
        marks,
        chip(`${T('cognition.skill_home_version', '当前版本')} ${versionLabel(item)}`, 'line'),
        chip(`${T('cognition.skill_last_change', '最近演进')} ${evolutionShort}`, pending ? 'amber' : 'line'),
      ].filter(Boolean).join('');
      const bodyHtml = `<div class="ca-skill-card-head"><span class="ca-skill-avatar">${avatar}</span><div class="ca-skill-card-title"><h3>${esc(title)}</h3><p>${esc(item.id)}</p></div><div class="ca-skill-card-badges">${statusTag(item.status)}${pending ? chip(T('cognition.skill_evolution_staged', '待审批'), 'amber') : inactiveProposal ? chip(T('cognition.evolution_inactive', '已失效'), 'line') : ''}</div></div><p class="ca-skill-card-desc">${esc(String(item.description || '').slice(0, 220))}</p><div class="ca-skill-card-footer"><div class="ca-skill-card-meta">${meta}</div><span class="ca-skill-card-open">${esc(T('cognition.skill_card_open', '查看详情'))}${uiIcon('arrow-right')}</span></div>`;
      return window.uiCard({
        tag: 'article',
        className: `ca-skill-card${pending ? ' has-pending' : ''}${String(item.id) === selectedId ? ' is-selected' : ''}`,
        attrs: {
          role: 'button', tabindex: '0', 'data-act': 'open-skill', 'data-id': String(item.id),
          'aria-pressed': String(item.id) === selectedId ? 'true' : 'false',
          'aria-label': T('cognition.skill_card_open_label', '查看 {name} 的认知详情', { name: String(title) }),
        },
        bodyHtml,
      });
    }).join('');
    const cardGrid = cards
      ? window.uiResourceGrid({ className: 'ca-skill-grid', bodyHtml: cards })
      : empty(T('cognition.skill_home_empty', '还没有纳入认知的技能'), T('cognition.skill_home_empty_hint', '技能由技能库创建；这里只呈现已纳入认知的技能，正文留在技能目录。'));
    const selected = items.find((item) => String(item.id) === selectedId);
    const selectedSource = selected ? sourceLabel(selected.source) : '';
    const selectedProposals = selected ? proposalsFor(selected.id).slice(0, 20) : [];
    const selectedStaged = selectedProposals.filter((proposal) => proposal.status === 'staged');
    const selectedPending = selectedStaged.filter(proposalActionable).length > 0;
    const selectedVersion = selected?.versionSummary;
    const selectedUsage = selected?.usage;
    const versionMeta = selectedVersion?.count
      ? T('cognition.skill_version_meta', '最近变更 {date}，共 {count} 个版本', {
        date: fmtDate(selectedVersion.lastAt), count: String(selectedVersion.count),
      })
      : '';
    const versionValue = selected?.version
      ? `v${selected.version}${versionMeta ? `（${versionMeta}）` : ''}`
      : T('cognition.skill_version_none', '未建立版本记录');
    const usageLine = selectedUsage?.tasks
      ? T('cognition.skill_usage_line', '任务使用 {tasks} 次，最近一次 {date}。', {
        tasks: String(selectedUsage.tasks), date: fmtDate(selectedUsage.lastUsedAt),
      })
      : T('cognition.skill_usage_empty', '还没有任务使用过。');
    const usageSuccess = selectedUsage?.succeededTasks
      ? T('cognition.skill_usage_success', '其中 {succeeded} 次任务成功。', { succeeded: String(selectedUsage.succeededTasks) })
      : '';
    const proposalStateLabel = (proposal) => {
      const status = String(proposal?.status || '');
      if (status === 'promoted') return T('cognition.skill_evolution_promoted', '晋升');
      if (status === 'rolled_back') return T('cognition.skill_evolution_rolled_back', '已回退');
      if (status === 'confirmed') return T('cognition.skill_evolution_confirmed', '已确认');
      if (status === 'staged') return T('cognition.skill_evolution_staged', '待审批');
      if (status === 'rejected') return T('cognition.skill_evolution_rejected', '已拒绝');
      return evolutionLabel(proposal);
    };
    const versionRows = (selectedVersion?.versions || []).map((version) => {
      const proposal = version.proposalId
        ? proposals.find((row) => String(row.id) === String(version.proposalId))
        : proposals.find((row) => String(row.skillId) === String(selected.id)
          && row.promotedVersion && String(row.promotedVersion) === String(version.version));
      const stageLabel = proposal ? proposalStateLabel(proposal) : versionOperationLabel(version.operation);
      const rationale = proposal?.rationale ? String(proposal.rationale).slice(0, 180) : '';
      const canRollback = proposal?.status === 'promoted' && Boolean(proposal.baseRevisionId);
      return `<div class="ca-skill-version-row"><div class="ca-skill-version-main"><div class="ca-skill-version-head"><strong>v${esc(version.version)}</strong><span>${esc(fmtDate(version.at))} · ${esc(stageLabel)}</span></div>${rationale ? `<p>${esc(rationale)}</p>` : ''}</div>${canRollback ? btn(T('cognition.skill_rollback', '退回上一版'), 'skill-evolution-rollback', { id: selected.id, small: true, danger: true, data: { proposal: proposal.id } }) : ''}</div>`;
    }).join('');
    const stagedRows = selectedStaged.slice(0, 3).map((proposal) => {
      const evalText = evalLabel(proposal);
      const actionable = proposalActionable(proposal);
      const inactiveText = actionable ? '' : T('cognition.skill_inactive_hint', '基于旧版本或旧格式，已无法晋升；可在审批页关闭。');
      return `<div class="ca-skill-pending"><div class="ca-skill-pending-head"><strong>${esc(actionable ? T('cognition.skill_evolution_staged', '待审批') : T('cognition.evolution_inactive', '已失效'))}</strong><span>${esc(fmtDate(proposal.updatedAt || proposal.createdAt))}</span></div>${inactiveText ? `<p class="note">${esc(inactiveText)}</p>` : ''}${proposal.rationale ? `<p>${esc(String(proposal.rationale).slice(0, 220))}</p>` : ''}${evalText ? `<p class="note">${esc(evalText)}</p>` : ''}</div>`;
    }).join('');
    const factRow = (label, value) => `<div class="ca-detail-kv-row"><span class="ca-detail-kv-label">${esc(label)}</span><div class="ca-detail-kv-value">${esc(value)}</div></div>`;
    const skillDetail = selected
      ? `<div class="ui-modal-overlay ca-skill-modal-overlay"><div class="ca-skill-modal-scrim" data-act="close-skill" aria-hidden="true"></div><aside class="ui-modal ca-detail-card ca-skill-modal ca-skill-detail" role="dialog" aria-modal="true" aria-labelledby="ca-skill-modal-title" tabindex="-1"><header class="ca-detail-head ca-skill-modal-head"><div class="ca-skill-detail-heading"><span class="ca-skill-avatar ca-skill-avatar-large">${esc(Array.from(String(selected.displayTitle || selected.title || selected.id).trim())[0] || '?')}</span><div class="ca-skill-modal-heading"><h2 id="ca-skill-modal-title">${esc(selected.displayTitle || selected.title || selected.id)}</h2><p class="note">${esc(String(selected.id))}</p><div class="ca-skill-modal-tags">${chip(statusLabel(selected.status), selected.status === 'paused' ? 'amber' : 'line')}${selectedSource ? chip(selectedSource, 'line') : ''}</div></div></div>${btn(T('common.close', '关闭'), 'close-skill', { small: true })}</header><div class="ca-detail-body">${selected.description ? `<p>${esc(String(selected.description))}</p>` : ''}<div class="ca-detail-kv">${factRow(T('cognition.skill_home_version', '当前版本'), versionValue)}${selected.includedAt ? factRow(T('cognition.skill_included_at', '纳入认知'), fmtDate(selected.includedAt)) : ''}</div>${selected.forkedFrom ? `<p class="note">${esc(T('cognition.skill_forked_note', '派生副本：派生自 {name}（v{version}）；原件在技能库继续接收上游更新，两份并存。', { name: selected.forkedFrom.originalName || selected.forkedFrom.contentId, version: String(selected.forkedFrom.version) }))}</p>` : ''}${selected.upstreamPending ? `<p class="note">${esc(T('cognition.skill_upstream_note', '上游更新待整合 v{from}→{to}；去「审批」查看整合提案，整合不覆盖副本、保留你独有的改动。', { from: String(selected.upstreamPending.fromVersion), to: String(selected.upstreamPending.toVersion) }))}</p>` : ''}<section class="ca-detail-section"><h3 class="ca-detail-section-title">${esc(T('cognition.skill_usage_title', '用得怎么样'))}</h3><p>${esc(usageLine)}</p>${usageSuccess ? `<p class="note">${esc(usageSuccess)}</p>` : ''}</section><section class="ca-detail-section"><h3 class="ca-detail-section-title">${esc(T('cognition.skill_evolution_title', '演进记录'))}</h3>${stagedRows}${versionRows || `<p>${esc(T('cognition.skill_version_none', '还没有版本记录'))}</p>`}${selectedVersion?.count > 5 ? `<p class="note">${esc(T('cognition.skill_version_more', '只显示最近 5 个版本；完整版本在技能库查看。'))}</p>` : ''}</section><p class="note">${esc(T('cognition.skill_home_edit_hint', '正文和版本回退在「技能库」管理；待审批的演进提案在「审批」处理。'))}</p></div><footer class="ca-detail-footer ca-skill-detail-footer">${selectedStaged.length ? btn(T('cognition.skill_go_approval', '去审批'), 'go-review', { small: true, primary: selectedPending }) : ''}${btn(T('cognition.skill_manage_library', '去技能库管理'), 'skill-cognition-manage', { id: selected.id, small: true })}</footer></aside></div>`
      : '';
    const approvalShortcut = `<div class="ca-skill-approval-shortcut"><span>${esc(T('cognition.skill_approval_hint', '待处理事项请到审批页'))}</span>${btn(T('cognition.skill_go_approval', '去审批'), 'go-review', { small: true, className: 'o', icon: 'arrow-right' })}</div>`;
    return `<div class="ca-skill-page">${pageIntro(T('cognition.skill_home_intro_shared', '认知技能只管理「哪些技能属于你的知识」：正文、安装和执行在「技能库」；这里汇总归属、当前版本和最近演进。'))}${approvalShortcut}${loading
      ? `<div class="ca-loading"><div class="ca-skel-row"></div><div class="ca-skel-row"></div></div>`
      : state.error
        ? `<div class="ca-banner" role="alert">${esc(state.error)}</div>`
        : `<div class="ca-skill-layout"><div class="ca-skill-main"><section class="ca-skill-section">${sectionHead(T('cognition.skill_home_list', '已纳入的技能包'), String(items.length))}${cardGrid}</section></div>${skillDetail}</div>`}</div>`;
  }

  function ontologyDirectorySection(activity = false) {
    const doc = S.ontologySnapshot;
    if (S.ontologyError) return `<section>${sectionHead(T('ontologyWorkspace.title', '本体'), '')}<p role="alert">${esc(T('ontologyWorkspace.loadFailed', '本体暂时无法加载'))}</p>${btn(T('ontologyWorkspace.retry', '重试'), 'open-ontology')}</section>`;
    if (!doc?.records) return '';
    const modules = Object.values(doc.records).filter(record => record.kind === 'module' && record.status === 'active');
    const entries = activity ? (doc.history || []).slice(-20).reverse() : modules;
    if (!entries.length) return '';
    return `<section>${sectionHead(T(activity ? 'cognition.ontology_changes' : 'cognition.ontology_directory', activity ? '本体保存与版本变更' : '本体目录'), String(entries.length), btn(T('ontologyWorkspace.title', '本体'), 'open-ontology', { small: true, icon: 'git-branch' }))}
      <p class="note">${esc(T(activity ? 'cognition.ontology_changes_hint' : 'cognition.ontology_directory_hint', activity ? '这里显示最近20条真实保存与纠正，打开记录查看版本、依据和完整历史；保存不代表任务已采用。' : '与本体页读取同一份内容。打开可查看定义、对象、关系、规则、来源和版本。'))}</p>
      ${entries.map(entry => {
        const record = activity ? entry.after : entry;
        const moduleId = record.kind === 'module' ? record.id : record.moduleId;
        const label = activity ? `${fmtDate(entry.recordedAt)} · ${T('ontologyWorkspace.' + entry.intent, entry.intent)} · ${record.name || record.id}` : record.name;
        return `<div class="row"><div class="tw">${btn(label, 'open-ontology', { className: 'rnm', data: { 'module-id': moduleId, ...(activity ? { 'record-id': record.id, 'record-version': String(record.version) } : {}) } })}<div class="mm">v${esc(record.version)} · ${esc(record.source?.label || '')}${activity ? '' : ' · ' + esc(record.description || '')}</div></div></div>`;
      }).join('')}</section>`;
  }

  /* ───────────────── KSTAR 复盘历史区块 ─────────────────
   * 两线不拆 tab：KSTAR 任务复盘作为「我的认知」页底部折叠区（默认收起），
   * 每场被复盘的任务一行，点行就地展开完整复盘（复用 kstarEpisodeSection）。 */
  function kstarEpisodesSection(route) {
    const episodes = Array.isArray(S.kstarEpisodes) ? S.kstarEpisodes : [];
    const openId = String(route.kstarEpisodeId || '');
    const rows = (episodes || []).map((ep) => {
      // goal 兼容两种形态：kstar.episodes.list 返回平铺 goal 字段（精简
      // 摘要）；完整 episode 记录里在 t.userGoal——此前只读后者，列表
      // 全显示"（未记录目标）"。
      const goal = String(ep.goal || (ep.t && ep.t.userGoal) || '').trim();
      const at = String(ep.updatedAt || ep.createdAt || '');
      const isOpen = openId === String(ep.id || '');
      return `<div class="row is-flat is-clickable" data-act="open-kstar-episode" data-id="${esc(String(ep.id || ''))}" ${roleBtn()}>
        <div class="tw">
          <div class="tt">${esc(goal || T('cognition.kstar_episode_no_goal', '（未记录目标）'))}</div>
          <div class="mm">${esc(fmtDate(at))}</div>
        </div>
      </div>${isOpen ? kstarEpisodeSection(route) : ''}`;
    }).join('');
    const body = episodes === null
      ? `<div class="card">${empty(T('cognition.kstar_episodes_loading', '正在读取任务复盘列表…'))}</div>`
      : episodes.length
        ? `<div class="card">${rows}</div>`
        : `<div class="card">${empty(T('cognition.kstar_episodes_empty', '还没有被复盘过的任务'))}</div>`;
    return `<details class="details ca-kstar-episodes"${openId ? ' open' : ''}>
      <summary>${esc(T('cognition.evidence_group_kstar', '任务复盘'))}<span class="note">${esc(T('cognition.kstar_episodes_hint', '任务完结后系统自动复盘：当时的任务、实际发生、为什么、学到的经验。点开看完整复盘。'))}</span></summary>
      ${body}
    </details>`;
  }

  /* ────────── 改进分析（只读分区）──────────────
   * 分析过但**没形成候选**的结论如实列出：结论标签 + 人话原因 + 来源任务 + 时间。
   * 这里只读、**不进待办**（结论是终态快照，不是要用户决定的事）；失败类结论给一个
   * 就地展开的「看失败详情」，数据来自既有失败面 `kstar.failures.list`。
   * 隐私口径：只渲染契约里明列的字段（结论/原因/来源任务/时间 + 失败环节），
   * **不整条 dump 记录**——受限正文不进界面；`errorMessage` 原文也不上屏。 */
  const IMPROVEMENT_CONCLUSIONS = {
    no_update: ['cognition.improvement_conclusion_no_update', '无需更新', 'line'],
    insufficient_evidence: ['cognition.improvement_conclusion_insufficient_evidence', '证据不足', 'amber'],
    analysis_failed: ['cognition.improvement_conclusion_analysis_failed', '分析失败', 'red'],
    submit_failed: ['cognition.improvement_conclusion_submit_failed', '提交失败', 'red'],
  };
  const IMPROVEMENT_FAILURE_CONCLUSIONS = new Set(['analysis_failed', 'submit_failed']);
  const IMPROVEMENT_FAILURE_STAGES = {
    capture: ['cognition.improvement_failure_stage_capture', '沉淀'],
    review_inference: ['cognition.improvement_failure_stage_review_inference', '复盘分析'],
    precipitation: ['cognition.improvement_failure_stage_precipitation', '沉淀落库'],
    control_receipt: ['cognition.improvement_failure_stage_control_receipt', '回执下发'],
  };

  /** 失败详情（就地展开，只读）：环节 + 时间 + 失败标识——够用户/支持去失败面核对，
   *  又不把内部错误原文（可能是内部措辞或夹带正文）搬上屏。 */
  function improvementFailureDetail(outcome) {
    const state = S.kstarFailures;
    const episodeId = String(outcome.episodeId || '');
    const items = (state && Array.isArray(state.items))
      ? state.items.filter((failure) => String(failure.episodeId || '') === episodeId)
      : [];
    const rows = items.slice(0, 5).map((failure) => {
      const stageEntry = IMPROVEMENT_FAILURE_STAGES[String(failure.stage || '')];
      const stage = stageEntry
        ? T(stageEntry[0], stageEntry[1])
        : T('cognition.improvement_failure_stage_other', '未知环节');
      const at = String(failure.at || '');
      const code = String(failure.errorCode || '');
      return `<div class="rowline">
        <span class="note">${esc(stage)}${at ? ` · ${esc(fmtDate(at))}` : ''}</span>
        ${code ? `<span class="note">${esc(T('cognition.improvement_failure_code', '失败标识：{code}', { code }))}</span>` : ''}
      </div>`;
    }).join('');
    const body = !state || state.loading
      ? `<p class="note">${esc(T('cognition.improvement_failure_loading', '正在读取失败详情…'))}</p>`
      : rows || `<p class="note">${esc(T('cognition.improvement_failure_empty', '失败记录里暂时没有查到这条的详情。'))}</p>`;
    return `<details class="details"><summary>${esc(T('cognition.improvement_failure_detail', '看失败详情'))}</summary><div class="dbody">${body}</div></details>`;
  }

  function improvementOutcomeRow(outcome, route) {
    const conclusion = String(outcome.conclusion || '');
    // 认不出的结论给中性标签，不编造"无需更新"这类具体结论（不冒充）。
    const entry = IMPROVEMENT_CONCLUSIONS[conclusion]
      || ['cognition.improvement_conclusion_other', '分析结论', 'line'];
    const episodeId = String(outcome.episodeId || '');
    const at = String(outcome.updatedAt || outcome.createdAt || '');
    const reason = stripInternalIds(String(outcome.reason || '').trim());
    const isOpen = String(route.kstarEpisodeId || '') === episodeId;
    return `<div class="row is-flat">
      <div class="tw">
        <div class="tt">${chip(T(entry[0], entry[1]), entry[2])}</div>
        <div class="mm">${episodeId
          ? evidenceChip({ kind: 'execution', id: episodeId })
          : esc(T('cognition.improvement_task_missing', '这次分析没有关联到具体的任务复盘。'))}${at ? ` · ${esc(fmtDate(at))}` : ''}</div>
        ${reason ? foldValue(reason) : ''}
        ${IMPROVEMENT_FAILURE_CONCLUSIONS.has(conclusion) ? improvementFailureDetail(outcome) : ''}
      </div>
    </div>${isOpen ? kstarEpisodeSection(route) : ''}`;
  }

  function improvementAnalysisSection(route) {
    const state = S.improvementOutcomes;
    const items = (state && Array.isArray(state.items)) ? state.items : [];
    const title = T('cognition.improvement_section', '改进分析');
    // 同一 episode 已经产出候选时，
    // 不再摆该 episode 的「无需更新」——"无需更新"与"这里有更新提议"同屏自相矛盾。
    // 只隐藏这一种组合，其余结论照旧（隐藏依据是已加载的候选，不猜）。
    const candidateEpisodes = new Set(S.candidates
      .map((row) => String((row.learningProvenance && row.learningProvenance.episodeId) || ''))
      .filter(Boolean));
    const visible = items.filter((row) => !(
      String(row.conclusion || '') === 'no_update'
      && candidateEpisodes.has(String(row.episodeId || ''))
    ));
    if (state && !state.loading && !state.failed && visible.length) {
      // 有结论时收进折叠区（默认收起）：它是记录，不与上面的待办抢注意力。
      return `<details class="details fold ca-improvement">
        <summary>${esc(title)}<span class="n">${visible.length}</span></summary>
        <div class="dbody">
          <div class="note">${esc(T('cognition.improvement_section_hint', '分析过但没有形成候选的结论：只作记录，不需要你处理。'))}</div>
          ${visible.map((outcome) => improvementOutcomeRow(outcome, route)).join('')}
        </div>
      </details>`;
    }
    // 读取中 / 读取失败 / 空态三态分开（五态要求：读不到 ≠ 没有）。
    const body = !state || state.loading
      ? `<p class="note">${esc(T('cognition.improvement_loading', '正在读取改进分析结论…'))}</p>`
      : state.failed
        ? `<div class="rowline"><span class="note">${esc(T('cognition.improvement_read_failed', '改进分析结论暂时读不到。'))}</span>${btn(T('common.retry', '重试'), 'refresh', { small: true, className: 'o' })}</div>`
        : empty(
          T('cognition.improvement_empty', '还没有改进分析结论'),
          T('cognition.improvement_empty_hint', '任务复盘后如果分析出要改进的方法，结论会出现在这里；形成候选的会进「等待你确认」。'),
        );
    return `<div class="sect-block ca-improvement-empty">${sectionHead(title)}${body}</div>`;
  }

  /* ────────────────────────── 使用记录零件 ────────────────────────── */

  const PROOF_FEEDBACKS = [
    ['positive', 'cognition.proof_carried_in', '有用'],
    ['rework', 'cognition.proof_rework', '没用对'],
    ['neutral', 'cognition.proof_no_diff', '没差别'],
    ['invalid', 'cognition.proof_degraded', '说不清'],
  ];

  /** 时间线事件标题：优先用 kind（稳定枚举）映射成人话；英文标题仅作兜底。
   *  此前只映射了 title 的三种英文串，usage_recorded / projection_confirmed
   *  两类漏网，全部补齐；未知事件原样显示不编造。 */
  const EVENT_TITLES = {
    asset_created: ['cognition.proof_event_created', '已创建资产'],
    asset_version: ['cognition.proof_event_version', '版本已保存'],
    asset_updated: ['cognition.proof_event_updated', '资产已更新'],
    projection_confirmed: ['cognition.proof_event_projection', '被带入一次任务'],
    usage_recorded: ['cognition.proof_event_usage', '任务中被实际使用'],
    catalog_hint_unused: ['cognition.proof_event_catalog_hint_unused', '相关而未被用'],
  };
  const EVENT_TITLE_BY_TEXT = {
    'Asset created': EVENT_TITLES.asset_created,
    'Asset version saved': EVENT_TITLES.asset_version,
    'Asset updated': EVENT_TITLES.asset_updated,
  };
  const proofEventTitle = (proof) => {
    const byKind = EVENT_TITLES[String(proof.kind || '')];
    if (byKind) return T(byKind[0], byKind[1]);
    const raw = String(proof.outcome || proof.title || proof.kind || '');
    const byText = EVENT_TITLE_BY_TEXT[raw];
    if (byText) return T(byText[0], byText[1]);
    // title 可能是历史数据里的自然语言标题，保留原文；outcome/kind 是内部
    // 枚举，认不出时宁可给占位文案也不裸 snake_case 机器码。
    if (proof.title) return String(proof.title);
    return T('cognition.proof_event_other', '证明事件');
  };

  /* ────────────────────────── 视图：整理（任务流 + 策略） ────────────────────────── */

  /* ────────────────────────── 沉淀设置页 ────────────────────────── */

  /** 标题重起轮判定：重起轮的整理报告或以
   *  独立 trigger 值标记本轮、或由 kind='title_regen' 的报告项可辨——两种载体
   *  形态都认；导语、文案按它区分轮次（规则轮沿用原文案；LLM 重起轮上"只自动
   *  规范标题、合并重复项"是假话——重起轮不做合并）。 */
  const isTitleRegenReport = (report) => Boolean(report)
    && (String(report.trigger || '') === 'title_regen'
      || (Array.isArray(report.items) && report.items.some((item) => String(item.kind || '') === 'title_regen')));

  function viewOrganizeSettingsPage() {
    const state = NS.assetSettings.nightlyState();
    const { known, settings, runtime, lastRun, recentRuns } = state;
    const windowState = state.window;
    const nightlyOn = settings.enabled !== false;
    const running = runtime.running === true;
    const shortStamp = (value) => {
      const date = value ? new Date(value) : null;
      if (!date || Number.isNaN(date.getTime())) return '';
      const pad = n => String(n).padStart(2, '0');
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    };
    const outcomeLabels = {
      applied: T('cognition.nightly_outcome_applied', '已应用'),
      awaiting_confirmation: T('cognition.nightly_outcome_awaiting', '待确认'),
      no_change: T('cognition.nightly_outcome_no_change', '无需修改'),
      blocked: T('cognition.nightly_outcome_blocked', '阻塞'),
      failed: T('cognition.nightly_outcome_failed', '失败'),
      declined: T('cognition.nightly_outcome_declined', '模型放弃'),
      skipped: T('cognition.nightly_outcome_skipped', '跳过'),
      deferred: T('cognition.nightly_outcome_deferred', '稍后处理'),
    };
    const outcomeTones = {
      applied: 'success', awaiting_confirmation: 'attention', no_change: 'neutral',
      blocked: 'critical', failed: 'critical', declined: 'attention', skipped: 'neutral',
      deferred: 'attention',
    };
    const stageLabels = {
      conversation: T('cognition.nightly_stage_conversation', '检查对话'),
      inspection: T('cognition.nightly_stage_inspection', '巡检已有'),
      evolution: T('cognition.nightly_stage_evolution', '演进补跑'),
    };
    const itemStage = (item) => item.stage || 'evolution';
    const itemOutcomeLabel = (item) => {
      if (itemStage(item) === 'conversation') {
        if (item.outcome === 'awaiting_confirmation') return T('cognition.nightly_outcome_formed', '已形成建议');
        if (item.outcome === 'no_change') return T('cognition.nightly_outcome_no_content', '无留存内容');
      }
      if (itemStage(item) === 'inspection' && item.outcome === 'awaiting_confirmation')
        return T('cognition.nightly_outcome_inspection', '巡检发现 · 待处理');
      return outcomeLabels[item.outcome] || item.outcome;
    };
    const reasonLabels = {
      model_not_configured: T('cognition.nightly_reason_model', '未配置模型'),
      already_applied: T('cognition.nightly_reason_applied', '此前已应用'),
      already_no_change: T('cognition.nightly_reason_no_change', '此前已判定无需修改'),
      already_evaluated: T('cognition.nightly_reason_already_evaluated', '此前已评估过，无新变化'),
      retry_exhausted: T('cognition.nightly_reason_retry', '已达重试上限，停止自动重试'),
      no_episode: T('cognition.nightly_reason_no_episode', '没有可复盘的记录'),
      superseded: T('cognition.nightly_reason_superseded', '已被更新的演进取代'),
      invalid_ontology_proposal: T('cognition.nightly_reason_invalid_proposal', '本体提案未通过校验'),
      model_declined: T('cognition.nightly_reason_declined', '模型未给出可执行提案'),
      no_actions: T('cognition.nightly_reason_no_actions', '没有可执行动作'),
      no_plan: T('cognition.nightly_reason_no_plan', '没有形成方案'),
      no_reusable_lesson: T('cognition.nightly_reason_no_lesson', '没有可复用经验'),
      no_review: T('cognition.nightly_reason_no_review', '没有复盘'),
      no_evolution_signal: T('cognition.nightly_reason_no_signal', '没有演进信号'),
      evolution_failed: T('cognition.nightly_reason_failed', '演进执行失败'),
      low_reuse_value: T('cognition.nightly_reason_low_value', '没有值得留存的内容'),
      candidate_unparsable: T('cognition.nightly_reason_unparsable', '模型结果无法识别'),
      candidate_quality: T('cognition.nightly_reason_quality', '建议未通过质量检查'),
      model_no_candidate: T('cognition.nightly_reason_no_candidate', '没有形成可留存内容'),
      'unknown message': T('cognition.nightly_reason_unknown_message', '引用的消息不在本次对话中'),
      source_paused: T('cognition.nightly_reason_source_paused', '来源已暂停'),
      source_unavailable: T('cognition.nightly_reason_source_unavailable', '会话暂时无法读取'),
      source_removed: T('cognition.nightly_reason_source_removed', '来源已移除'),
      summary_failed: T('cognition.nightly_reason_summary_failed', '对话摘要未通过检查'),
      summary_model_failed: T('cognition.nightly_reason_summary_model', '对话摘要未完成'),
      summary_output_invalid: T('cognition.nightly_reason_summary_invalid', '对话摘要未通过检查'),
      summary_budget_exhausted: T('cognition.nightly_reason_summary_budget', '对话摘要过长'),
      'summary compression budget exhausted': T('cognition.nightly_reason_summary_budget', '对话摘要过长'),
      'output too large': T('cognition.nightly_reason_summary_budget', '对话摘要过长'),
      'compression input too large': T('cognition.nightly_reason_summary_budget', '对话摘要过长'),
      'checkpoint summary exceeds budget': T('cognition.nightly_reason_summary_budget', '对话摘要过长'),
      'checkpoint merge exceeds budget': T('cognition.nightly_reason_summary_budget', '对话摘要过长'),
      value_judgment_failed: T('cognition.nightly_reason_value_failed', '价值判断未完成'),
      extraction_context_too_large: T('cognition.nightly_reason_context_large', '对话内容过长'),
      candidate_save_failed: T('cognition.nightly_reason_candidate_save', '建议未能保存'),
      invalid_model_output: T('cognition.nightly_reason_invalid_output', '模型结果无法识别'),
      model_timeout: T('cognition.nightly_reason_timeout', '模型超时'),
      model_failed: T('cognition.nightly_reason_model_failed', '模型调用失败'),
      model_auth_required: T('cognition.nightly_reason_auth', '模型授权已失效'),
      inspection_baseline_stale: T('cognition.nightly_reason_baseline_stale', '检查期间内容发生变化'),
      stock_model_unavailable: T('cognition.nightly_reason_stock_model', '模型暂不可用'),
      stock_proposal_retired: T('cognition.nightly_reason_stock_retired', '独立本体改写提案已停用'),
      candidate_support_unavailable: T('cognition.nightly_reason_support', '依据核对未完成'),
      capture_task_failed: T('cognition.nightly_reason_task_failed', '会话处理失败'),
      capture_unavailable: T('cognition.nightly_reason_capture_unavailable', '会话记录不可读取'),
      extraction_failed: T('cognition.nightly_reason_extraction_failed', '夜间整理未能启动'),
      auto_apply_cap: T('cognition.nightly_reason_apply_cap', '本轮自动应用已达上限，剩余留到下一轮'),
      backlog_remaining: T('cognition.nightly_reason_backlog', '还有剩余需求，留到下一轮'),
      review_unusable: T('cognition.nightly_reason_review_unusable', '复盘结论不可用，已跳过演进'),
      review_not_draftable: T('cognition.nightly_reason_review_waiting', '复盘待确认，本轮暂不演进'),
      review_confirmation_pending: T('cognition.nightly_reason_review_waiting', '复盘待确认，本轮暂不演进'),
      background_model_allowance_missing: T('cognition.nightly_reason_no_allowance', '后台模型额度未授权'),
      background_learning_disabled: T('cognition.nightly_reason_learning_off', '后台学习已关闭'),
      capture_model_failure_hold: T('cognition.nightly_reason_model_hold', '模型连续失败，夜间暂停'),
      model_failure_held: T('cognition.nightly_reason_model_hold', '模型连续失败，夜间暂停'),
      outside_nightly_window: T('cognition.nightly_reason_outside_window', '不在夜间运行窗口内'),
      disabled: T('cognition.nightly_reason_disabled', '自动运行已关闭'),
      settings_unavailable: T('cognition.nightly_reason_settings_unavailable', '整理设置暂时读不到'),
      stopped_for_window: T('cognition.nightly_reason_stopped_window', '本轮已按设置停止'),
      sweep_in_flight: T('cognition.nightly_reason_sweep_in_flight', '另一轮整理正在运行'),
      cancelled: T('cognition.nightly_reason_cancelled', '本轮已取消'),
      extraction_not_run: T('cognition.nightly_reason_extraction_not_run', '会话整理未运行'),
      observation_regression: T('cognition.nightly_reason_observation_regression', '观察期变差，已自动回滚'),
    };
    const reasonText = (code) => reasonLabels[code]
      || (String(code || '').startsWith('model_declined:') ? T('cognition.nightly_reason_declined', '模型未给出可执行提案')
        : String(code || '').startsWith('rollback_blocked:') ? T('cognition.nightly_reason_rollback_blocked', '回滚受阻，需要人工查看')
          : String(code || ''));
    const windowLabels = {
      idle: T('cognition.nightly_state_idle', '尚无运行记录'),
      running: T('cognition.nightly_running', '运行中'),
      scheduled: T('cognition.nightly_state_scheduled', '等待运行'),
      completed: T('cognition.nightly_state_completed', '已完成'),
      partial: T('cognition.nightly_state_partial', '部分完成'),
      failed: T('cognition.nightly_state_failed', '有失败'),
      aborted: T('cognition.nightly_state_aborted', '已停止'),
      interrupted: T('cognition.nightly_state_interrupted', '已中断'),
      paused: T('cognition.nightly_paused', '已暂停'),
      missed: T('cognition.nightly_state_missed', '上次窗口未运行'),
    };
    const triggerLabel = (trigger) => trigger === 'manual' ? T('cognition.nightly_trigger_manual', '手动运行')
      : trigger === 'catchup' ? T('cognition.nightly_trigger_catchup', '补跑') : T('cognition.nightly_trigger_auto', '自动运行');
    const runStateLabel = (run) => !run ? '' : run.interrupted ? T('cognition.nightly_state_interrupted', '已中断')
      : run.aborted ? T('cognition.nightly_state_aborted', '已停止')
        : (Number(run.counts?.failed) > 0 ? T('cognition.nightly_state_partial', '部分完成') : T('cognition.nightly_state_completed', '已完成'));

    const selectedRunId = NS.assetSettings.getSelectedRunId();
    const useLast = !selectedRunId || (lastRun && selectedRunId === lastRun.runId);
    const runDetail = useLast ? lastRun : (S.nightlyRuns?.[selectedRunId]?.run || null);
    const runLoading = !useLast && Boolean(S.nightlyRuns?.[selectedRunId]?.loading);
    const runError = !useLast ? String(S.nightlyRuns?.[selectedRunId]?.error || '') : '';
    const items = Array.isArray(runDetail?.items) ? runDetail.items : [];
    const counts = runDetail?.counts || {
      scanned: 0, evaluated: 0, awaiting: 0, skipped: 0, blocked: 0, failed: 0, declined: 0,
      conversations: 0, candidates: 0, inspected: 0, findings: 0, pendingBefore: 0, superseded: 0,
    };
    const filter = NS.assetSettings.getRunFilter();
    const filtered = items.filter((item) => filter === 'all' ? true
      : filter === 'awaiting' ? item.outcome === 'awaiting_confirmation'
        : filter === 'blocked' ? item.outcome === 'blocked' : item.outcome === 'failed');
    const conversationCount = items.filter(item => itemStage(item) === 'conversation').length;
    const awaitingItems = items.filter(item => item.outcome === 'awaiting_confirmation').length;
    const itemCandidates = new Set(items.flatMap(item => Array.isArray(item.candidateIds) ? item.candidateIds.map(String) : []));
    const itemCandidateCount = itemCandidates.size;
    const candidateCount = Math.max(Number(counts.candidates) || 0, itemCandidateCount);
    const findingCount = Math.max(Number(counts.findings) || 0,
      items.filter(item => itemStage(item) === 'inspection' && item.findingKey).length);
    const evolutionAwaiting = items.filter(item => itemStage(item) === 'evolution' && item.outcome === 'awaiting_confirmation').length;
    const pendingCount = Math.max(Number(counts.pending) || 0, candidateCount + findingCount + evolutionAwaiting);
    const outsideItemCandidates = Math.max(0, candidateCount - itemCandidateCount);
    const hasReviewableItems = items.some(item => item.outcome === 'awaiting_confirmation');
    const showOutsideCandidates = outsideItemCandidates > 0
      && !items.some(item => Array.isArray(item.candidateIds) && item.candidateIds.length);

    const itemBody = (item) => {
      const reasons = [...new Set((item.reasons || []).map(reasonText).filter(Boolean))]
        .map((text) => `<li>${esc(text)}</li>`).join('');
      const targets = (item.targets || []).map((target) => {
        if (target.kind === 'ontology') {
          if (target.observationStatus === 'watching') {
            const until = target.observationUntil ? `（至 ${esc(String(target.observationUntil).slice(0, 10))}）` : '';
            return `<span class="note">${esc(T('cognition.nightly_observation_watching', '观察中'))}${until}</span>`;
          }
          if (target.observationStatus === 'healthy') return `<span class="note">${esc(T('cognition.nightly_observation_healthy', '观察通过'))}</span>`;
          if (target.observationStatus === 'rolled_back') return `<span class="note">${esc(T('cognition.nightly_observation_rolled_back', '已自动回滚'))}</span>`;
          if (target.observationStatus === 'rollback_blocked') return `<span class="note">${esc(T('cognition.nightly_observation_blocked', '回滚受阻'))}</span>`;
          if (target.status === 'awaiting_confirmation' && target.candidateId) {
            return btn(T('cognition.nightly_go_candidate', '去确认'), 'open-candidate', { small: true, data: { id: target.candidateId } });
          }
          if (target.status === 'rolled_back') return `<span class="note">${esc(T('cognition.nightly_ontology_rolled_back', '已回滚'))}</span>`;
          if (target.status === 'applied') return `<span class="note">${esc(T('cognition.nightly_applied_ontology', '已写入本体'))}</span>`;
          return `<span class="note">${esc(T('cognition.nightly_ontology_target', '本体提案'))}</span>`;
        }
        if (target.kind === 'skill' && target.skillId) {
          const label = target.regression === 'rolled_back' || target.status === 'rolled_back'
            ? T('cognition.nightly_skill_rolled_back', '已回滚')
            : target.regression === 'healthy' ? T('cognition.nightly_observation_healthy', '观察通过')
              : target.regression === 'watching' || target.watchUntil
                ? `${T('cognition.nightly_observation_watching', '观察中')}${target.watchUntil ? `（至 ${String(target.watchUntil).slice(0, 10)}）` : ''}`
                : '';
          const statusNote = label ? `<span class="note">${esc(label)}</span> ` : '';
          return `${statusNote}${btn(T('cognition.nightly_go_skill', '查看技能'), 'open-skill', { small: true, data: { id: target.skillId } })}`;
        }
        return '';
      }).filter(Boolean);
      const candidateIds = Array.isArray(item.candidateIds) ? item.candidateIds.filter(Boolean) : [];
      if (candidateIds.length) {
        targets.unshift(btn(T('cognition.nightly_go_candidates_count', '查看 {n} 条建议', { n: String(candidateIds.length) }),
          'open-candidate', { small: true, data: { id: candidateIds[0] } }));
      }
      if (item.stage === 'inspection' && item.findingKey) {
        targets.unshift(btn(T('cognition.nightly_go_finding', '查看发现'), 'go-run-review', {
          small: true, data: { id: runDetail?.runId || '' },
        }));
      }
      return `${reasons ? `<ul class="ca-nightly-reasons">${reasons}</ul>` : ''}${targets.length ? `<div class="actions">${targets.join(' ')}</div>` : ''}`;
    };
    const toAccordionItem = (item) => {
      const stage = itemStage(item);
      const tone = outcomeTones[item.outcome] || 'neutral';
      return {
        title: item.title || item.requirementId,
        tone,
        statusHtml: `<span class="ca-nightly-stage">${esc(stageLabels[stage] || '')}</span>${window.uiStatusPill({ label: itemOutcomeLabel(item), tone })}`,
        open: item.outcome === 'blocked' || item.outcome === 'failed',
        bodyHtml: itemBody(item),
      };
    };
    const quietSkip = (item) => item.outcome === 'skipped'
      && !(Array.isArray(item.targets) && item.targets.length)
      && !(Array.isArray(item.candidateIds) && item.candidateIds.length)
      && !item.findingKey;
    const groupedSkips = filtered.filter(quietSkip);
    const skipReasonCounts = new Map();
    for (const item of groupedSkips) {
      const text = (item.reasons || []).map(reasonText).filter(Boolean)[0]
        || T('cognition.nightly_outcome_skipped', '跳过');
      skipReasonCounts.set(text, (skipReasonCounts.get(text) || 0) + 1);
    }
    const skipSummary = [...skipReasonCounts.entries()].sort((a, b) => b[1] - a[1])
      .map(([text, count]) => `${text} ${count}`).join(' · ');
    const skipGroupItem = groupedSkips.length ? {
      title: T('cognition.nightly_skipped_group', '跳过 {n} 项', { n: String(groupedSkips.length) }),
      tone: 'neutral',
      statusHtml: skipSummary
        ? `<span class="ca-nightly-skip-summary">${esc(skipSummary)}</span>`
        : window.uiStatusPill({ label: T('cognition.nightly_outcome_skipped', '跳过'), tone: 'neutral' }),
      open: false,
      bodyHtml: `<div class="ca-nightly-skip-list">${groupedSkips.map((item) => `<div class="ca-nightly-skip-row"><span class="ca-nightly-skip-title">${esc(item.title || item.requirementId)}</span><span class="ca-nightly-stage">${esc(stageLabels[itemStage(item)] || '')}</span><span class="ca-nightly-skip-reason">${esc((item.reasons || []).map(reasonText).filter(Boolean)[0] || '')}</span></div>`).join('')}</div>`,
    } : null;
    const accordionItems = filtered.filter((item) => !quietSkip(item)).map(toAccordionItem);
    if (skipGroupItem) accordionItems.push(skipGroupItem);

    const statusPill = window.uiStatusPill({
      label: running ? T('cognition.nightly_running', '运行中') : !known ? T('cognition.settings_policy_unknown', '状态未知')
        : !nightlyOn ? T('cognition.nightly_paused', '已暂停') : (windowLabels[windowState.state] || T('cognition.nightly_state_scheduled', '等待运行')),
      tone: running ? 'attention' : !known || !nightlyOn ? 'neutral'
        : ['failed', 'interrupted'].includes(windowState.state) ? 'critical'
          : ['partial', 'aborted', 'missed'].includes(windowState.state) ? 'attention' : 'success',
    });
    const switchHtml = window.uiSwitch({
      label: T('cognition.nightly_switch', '允许自动运行'), checked: nightlyOn, disabled: !known,
      attrs: { 'data-act': 'nightly-toggle' },
    });
    const runButton = window.uiButton({
      label: running ? T('cognition.nightly_running_btn', '运行中…') : T('cognition.nightly_run_now', '立即运行'),
      role: 'primary', size: 'sm', disabled: !known || running, attrs: { 'data-act': 'nightly-run-now' },
    });
    const stopButton = running ? window.uiButton({
      label: runtime.stopRequested ? T('cognition.nightly_stopping', '正在停止…') : T('cognition.nightly_stop', '停止本次'),
      size: 'sm', disabled: Boolean(runtime.stopRequested), attrs: { 'data-act': 'nightly-run-stop' },
    }) : '';
    const viewRunSettings = window.uiButton({
      label: T('cognition.settings_view_run_settings', '查看运行设置'), role: 'ghost', size: 'sm',
      attrs: { 'data-act': 'go-run-settings' },
    });
    const windowSub = T('cognition.nightly_window_sub', '窗口 {start}–{end} · 应用需保持运行', {
      start: settings.nightlyStart || '02:00', end: settings.nightlyEnd || '06:00',
    });
    const nextValue = running
      ? T('cognition.nightly_started', '本轮 {time} 开始', { time: shortStamp(runtime.startedAt) })
      : NS.assetSettings.nextRunValue(windowState);
    const total = Number(runtime.total) || 0;
    const done = Number(runtime.done) || 0;
    const phaseLabel = runtime.stopRequested ? T('cognition.nightly_stopping', '正在停止…')
      : runtime.phase === 'scan' ? T('cognition.nightly_phase_scan', '正在扫描认知资产')
        : runtime.phase === 'conversations' ? T('cognition.nightly_phase_conversations', '正在查看会话')
        : runtime.phase === 'inspection' ? T('cognition.nightly_phase_inspection', '正在巡检已有内容')
          : runtime.phase === 'evolution' ? T('cognition.nightly_phase_evolution', '正在补跑演进卡')
            : T('cognition.nightly_phase_finalizing', '正在收尾');
    const progressHtml = running ? `<div class="ca-run-progress"><div class="ca-run-progress-top"><span>${esc(phaseLabel)}</span><span>${total ? `${done} / ${total}` : T('cognition.nightly_processed', '已处理 {n}', { n: String(done) })}</span></div>${total ? window.uiProgressBar({
      ariaLabel: T('cognition.nightly_progress_label', '本轮进度'), value: done, max: Math.max(1, total),
    }) : ''}${runtime.currentTitle && runtime.currentTitle !== phaseLabel ? `<p class="note">${esc(runtime.currentTitle)}</p>` : ''}</div>` : '';
    const lastLine = running ? T('cognition.nightly_running_last', '本轮进行中；可在结束前停止。')
      : lastRun ? T('cognition.nightly_last', '上次 {time} {state}', { time: shortStamp(lastRun.lastRunAt || lastRun.startedAt), state: runStateLabel(lastRun) })
        : T('cognition.nightly_never', '尚无运行记录');
    const nightlyBody = `<div class="ca-run-strip"><div class="ca-run-strip-main"><span class="ca-run-strip-k">${esc(running ? T('cognition.nightly_progress_k', '本轮进度') : T('cognition.nightly_next', '下次自动运行'))}</span><strong class="ca-run-strip-value">${esc(nextValue)}</strong><span class="ca-run-strip-sub">${esc(running ? '' : windowSub)}</span></div><div class="ca-run-strip-actions">${running ? `${runButton}${stopButton}` : `${viewRunSettings}${runButton}`}</div></div><div class="ca-run-last"><span>${esc(lastLine)}</span></div>${progressHtml}`;

    const metricCell = (value, label, bad) => `<div class="ca-run-metric${bad ? ' is-bad' : ''}"><b>${esc(String(value))}</b><span>${esc(label)}</span></div>`;
    const metricsHtml = `<div class="ca-run-metrics">${metricCell(conversationCount || Number(counts.conversations) || 0, T('cognition.nightly_metric_conversations', '检查对话'))}${metricCell(candidateCount, T('cognition.nightly_metric_candidates', '形成建议'))}${metricCell(findingCount, T('cognition.nightly_metric_findings', '巡检发现'))}${metricCell(pendingCount, T('cognition.nightly_metric_awaiting', '待确认'))}${metricCell(Number(counts.skipped) || 0, T('cognition.nightly_metric_skipped', '跳过'))}${metricCell(Number(counts.failed) || 0, T('cognition.nightly_metric_failed', '失败'), Number(counts.failed) > 0)}</div>`;
    const pendingBeforeLine = `${Number(counts.pendingBefore) > 0
      ? `<p class="note">${esc(T('cognition.nightly_pending_before', '此前已有 {n} 条待确认建议，本轮已一并对照。', { n: String(Number(counts.pendingBefore)) }))}</p>` : ''}${showOutsideCandidates
      ? `<p class="note">${esc(T('cognition.nightly_outside_candidates', '本轮还有 {n} 条建议未列在明细中，可在审批页查看。', { n: String(outsideItemCandidates) }))}</p>` : ''}`;
    const filterControl = window.uiSegmentedControl({
      ariaLabel: T('cognition.nightly_filter', '筛选'), value: filter,
      items: [
        { label: T('cognition.nightly_filter_all', '全部'), value: 'all', count: items.length, attrs: { 'data-act': 'nightly-run-filter', 'data-filter': 'all' } },
        { label: T('cognition.nightly_filter_awaiting', '待处理'), value: 'awaiting', count: awaitingItems, attrs: { 'data-act': 'nightly-run-filter', 'data-filter': 'awaiting' } },
        { label: T('cognition.nightly_filter_blocked', '阻塞'), value: 'blocked', count: counts.blocked, attrs: { 'data-act': 'nightly-run-filter', 'data-filter': 'blocked' } },
        { label: T('cognition.nightly_filter_failed', '失败'), value: 'failed', count: counts.failed, attrs: { 'data-act': 'nightly-run-filter', 'data-filter': 'failed' } },
      ],
    });
    const historySelect = recentRuns.length > 1 ? window.uiSelect({
      native: true, id: 'ca-nightly-run-select', ariaLabel: T('cognition.nightly_history', '运行历史'),
      value: useLast ? (lastRun?.runId || '') : selectedRunId,
      options: recentRuns.map((run) => ({ value: run.runId, label: `${shortStamp(run.startedAt)} · ${triggerLabel(run.trigger)} · ${run.counts?.scanned || 0} 项` })),
      attrs: { 'data-nightly-run-select': '' },
    }) : '';
    const bannerState = runDetail?.interrupted ? 'interrupted' : runDetail?.aborted ? 'aborted' : Number(counts.failed) > 0 ? 'partial' : '';
    const bannerNotes = {
      interrupted: T('cognition.nightly_banner_interrupted', '上次运行被中断，已完成的部分保留在下方。'),
      aborted: T('cognition.nightly_banner_aborted', '上次运行被手动停止，已完成的部分保留在下方。'),
      partial: T('cognition.nightly_banner_partial', '本轮有失败项；检查原因后可再次运行。'),
    };
    const banner = bannerState ? `<div class="ca-run-banner is-warn" role="status"><strong>${esc(windowLabels[bannerState] || '')}</strong><span>${esc(bannerNotes[bannerState])}</span></div>` : '';
    const runReason = runDetail
      ? String(runDetail.reason || (runDetail.sweep?.ran === false ? runDetail.sweep?.reason : '') || '')
      : '';
    const runReasonHtml = runReason
      ? `<p class="note" role="status">${esc(T('cognition.nightly_run_reason_line', '本轮说明：{reason}', { reason: reasonText(runReason) }))}</p>${runReason === 'model_failure_held'
        ? `<p class="note">${esc(T('cognition.nightly_run_retry_hint', '点“立即运行”会重试失败的会话，并解除连续失败暂停。'))}</p>` : ''}`
      : '';
    const footer = hasReviewableItems ? `<div class="actions">${window.uiButton({
      label: T('cognition.nightly_view_results', '查看本轮结果'), role: 'primary', size: 'sm',
      attrs: { 'data-act': 'go-run-review', ...(runDetail?.runId ? { 'data-id': runDetail.runId } : {}) },
    })}</div>` : '';
    let recentBody;
    if (runLoading) recentBody = `<p class="note" role="status">${esc(T('cognition.nightly_loading', '正在读取运行记录…'))}</p>`;
    else if (runError) recentBody = `<p role="alert">${esc(T('cognition.nightly_load_failed', '运行记录暂时无法读取。'))}</p>`;
    else if (!runDetail) recentBody = window.uiEmptyState({
      title: T('cognition.nightly_empty_title', '还没有运行记录'),
      hint: T('cognition.nightly_empty_hint', '首次运行后，这里会列出查看了哪些会话、形成了哪些建议，以及每条结果和原因。'),
    });
    else {
      const itemNotice = items.length
        ? (filtered.length ? '' : `<p class="note">${esc(T('cognition.nightly_no_items', '当前筛选下没有记录。'))}</p>`)
        : (Number(counts.scanned) > 0
          ? `<p class="note" role="status">${esc(T('cognition.nightly_legacy_no_items', '这轮运行来自旧版本，只有汇总计数，没有逐条明细。下次运行起会记录每条结果。'))}</p>`
          : `<p class="note">${esc(T('cognition.nightly_no_tasks', '本轮没有需要处理的任务。'))}</p>`);
      const accordion = filtered.length ? window.uiAccordion({
        items: accordionItems, className: 'ca-nightly-items', defaultOpen: [], attrs: { 'aria-label': T('cognition.nightly_items', '本轮明细') },
      }) : itemNotice;
      recentBody = `${banner}${runReasonHtml}${metricsHtml}${pendingBeforeLine}<div class="ca-run-toolbar">${filterControl}${historySelect}</div>${accordion}${footer}`;
    }
    const recentPill = window.uiStatusPill({
      label: runDetail ? runStateLabel(runDetail) : T('cognition.nightly_never', '尚无运行记录'),
      tone: runDetail ? (runDetail.interrupted || runDetail.aborted ? 'attention' : Number(runDetail.counts?.failed) > 0 ? 'critical' : 'success') : 'neutral',
    });
    const runtimeCard = NS.assetSettings.settingCard({
      id: 'ca-settings-recent-run',
      title: T('cognition.settings_recent_run', '最近运行'),
      hint: runDetail ? `${shortStamp(runDetail.startedAt)} · ${triggerLabel(runDetail.trigger)}` : '',
      hintInline: true,
      controls: recentPill,
      bodyHtml: recentBody,
    });
    return `<section class="ca-settings-page"><div class="ca-settings-shell">
      ${overviewSummaryHtml()}
      <div class="ca-settings-cards" aria-label="${esc(T('cognition.nightly_page_label', '运行总控台'))}">
        ${NS.assetSettings.settingCard({
          id: 'ca-settings-organize',
          title: T('cognition.nightly_title', '夜间整理'),
          hint: T('cognition.nightly_hint', '每晚查看近期会话，对照已有本体与认知技能，生成新的待确认内容。'),
          controls: `${statusPill}${switchHtml}`,
          bodyHtml: nightlyBody,
        })}
        ${runtimeCard}
        ${NS.assetSettings.runSettingsCard({ id: 'ca-settings-run' })}
      </div>
    </div></section>`;
  }

  /* ────────────────────────── 视图：整理（任务流 + 策略） ──────────────────────────
   * 全模块重构：原「从历史会话整理」「整理记录」「设置与管理→
   * 整理方式」三处合并为一。一行 = 一个会话 × 它的整理任务（含无留存内容
   * 的静默记录）；策略收成页首抽屉；分桶筛选与批量入口保留。 */

  /** 整理报告：每项改动可核对、可回滚。
   *
   *  报告存在的意义是"用户能自己核对"——所以每一项都显示改了什么、为什么、
   *  以及一个回滚入口；拿不准的项单列，等用户给个处置意见（不擅自处置）。 */
  // 自动维护合并：inspectionSettingsCard 随之删除——巡检并入
  // 上方「自动维护」合并卡（开关同步 + 最近检查行 + 检查一次按钮），
  // 独立开关与「高级设置」折叠不再存在。

  function captureCandidateStatus(status) {
    const hit = CAPTURE_CANDIDATE_STATUS[String(status || '')];
    const label = hit ? T(hit[0], hit[1]) : T('cognition.capture_detail_candidate_other', '已处理');
    const tone = status === 'confirmed' ? 'green'
      : (status === 'rejected' || status === 'ignored') ? 'line'
        : status === 'pending_review' || status === 'deferred' ? 'amber' : '';
    return { label, tone };
  }

  /** 整理详情的候选来源：优先读 workflow
   *  记录自带的 candidateOutcomes 内联投影（主进程 summarize 全量读池后
   *  下发，与 confirmedAssetReceipts 同先例）——此前这里 join 渲染层候选
   *  队列，而队列（review-queue 视图）只含最近 5 条处理记录，旧任务的
   *  join 全落空，「整理结果」被误报成「没有发现值得留存的内容」，与同页
   *  「已保存资产」区自相矛盾。投影缺失时兜底原 join（防御性，不改变
   *  活任务的现有行为）。 */
  function captureCandidatesOf(capture) {
    if (Array.isArray(capture.candidateOutcomes)) return capture.candidateOutcomes;
    return (Array.isArray(capture.candidateIds) ? capture.candidateIds : [])
      .map((id) => (Array.isArray(S.candidates) ? S.candidates : []).find((row) => String(row.id) === String(id)))
      .filter(Boolean);
  }

  function captureResultSection(capture, messageBySourceId) {
    const vocab = NS.vocabulary;
    const candidates = captureCandidatesOf(capture);
    const running = ['queued', 'extracting', 'writing', 'waiting_quiet', 'waiting_completion', 'waiting_manual', 'scheduled'].includes(String(capture.status));
    const partial = capture.displayStatus === 'partial';
    const partialNotice = partial ? `<p role="status">${esc(T('cognition.capture_partial_hint', '部分建议已保留，其余内容未处理完成。可到资产设置点击“立即扫描”继续。'))}</p>` : '';
    // 确认动作收敛到待我处理页，不在整理详情就地编辑。结果按状态呈现：
    //  - 待确认候选 → 结果区一行摘要（标题 · 数量）+「去待我处理」按钮；
    //  - 已保存候选 → 成果在「已沉淀资产」区（含完整 statement），结果区不重复；
    //  - 未保存候选（拒绝/忽略/过期）→ 结果区展示**完整内容块**（判断全文 +
    //    类型/作用域 + 证据映射 + 未保存标记）——"不保存之后也要看得到
    //    当时整理出的具体内容"，不再只剩一行截断标题。
    const pendingCandidates = candidates.filter((candidate) => NS.candidate.pending(candidate));
    // 待确认候选也展示完整内容，避免摘要和跳转把待核对信息藏起来。
    // 内容块通过 open-candidate 深链直达该条的
    // 确认页（此前只能跳大队列页自己翻），「去待我处理」按钮保留作总览出口。
    const pendingSummaryHtml = pendingCandidates.length
      ? `<div class="notice-row ca-pending-summary">
          <div class="notice-copy"><div class="notice-title">${esc(T('cognition.capture_detail_pending_hint', '发现 {n} 条待确认内容', { n: String(pendingCandidates.length) }))}</div></div>
          <span class="sp"></span>${btn(T('cognition.overview_empty_go_review', '去待我处理'), 'go-review', { small: true, primary: true })}
        </div>`
      : '';
    const rejectedCandidates = candidates.filter((candidate) => !pendingCandidates.includes(candidate)
      && candidate.status !== 'confirmed');
    const savedCount = candidates.length - pendingCandidates.length - rejectedCandidates.length;
    /** 结果区内容块（未保存/待确认共用）：章行 + 全文 + 证据 chips；
     *  clickable 时挂 open-candidate 深链并加粗标题（待确认直达确认页）。 */
    const resultItemHtml = (candidate, statusChip, clickable) => {
      const scope = String(candidate.suggestedScope || '').trim();
      const evidenceBits = (candidate.evidenceRefs || candidate.sourceRefs || []).map((ref) => {
        const message = messageBySourceId.get(String(ref.id || ''));
        return message
          ? `<span class="tag gray">${esc(T('cognition.capture_detail_evidence_from', '来自消息 {label} · {when}', { label: message.label, when: fmtDate(message.ts) }))}</span>`
          : evidenceChip(ref);
      }).slice(0, 6).join(' ');
      const judgment = String(candidate.judgment || '').trim();
      return `<div class="ca-result-item${clickable ? ' is-clickable' : ''}"${clickable ? ` data-act="open-candidate" data-id="${esc(candidate.id)}" ${roleBtn()}` : ''}>
          <div class="ca-result-head">

            ${scope ? `<span class="note">${esc(scope)}</span>` : ''}
            <span class="right">${chip(statusChip.label, statusChip.tone)}</span>
          </div>
          ${clickable ? `<b class="ca-result-title">${esc(NS.candidate.title(candidate))}</b>` : ''}
          <p class="content-text">${esc(judgment || NS.candidate.title(candidate))}</p>
          ${evidenceBits ? `<div class="chips">${evidenceBits}</div>` : ''}
        </div>`;
    };
    let body = '';
    if (candidates.length) {
      const cardHtml = rejectedCandidates.map((candidate) => resultItemHtml(candidate, captureCandidateStatus(candidate.status), false)).join('');
      const pendingHtml = pendingCandidates.map((candidate) => resultItemHtml(candidate, { label: T('cognition.candidate_status_pending', '待确认'), tone: 'amber' }, true)).join('');
      body = `${pendingSummaryHtml}${pendingHtml}${cardHtml}${savedCount && !pendingCandidates.length && !rejectedCandidates.length
        ? `<div class="note">${esc(T('cognition.capture_detail_saved_hint', '这次整理出的内容已保存为认知资产，可在「我的认知」中查看和修改。'))}</div>`
        : ''}`;
    } else if (running || partial) {
      body = partial ? '' : `<div class="note">${esc(T('cognition.capture_detail_result_pending', '整理还在进行，完成后这里会列出从这段对话发现的内容。'))}</div>`;
    } else {
      const modelReason = String(capture.noCandidateReason || '').trim();
      const filterText = vocab && capture.filterReason ? vocab.captureFilterReasonText(capture.filterReason) : '';
      body = `
      ${empty(T('cognition.capture_detail_result_none_title', '没有发现值得留存的内容'))}
      ${filterText ? `<div class="note">${esc(T('cognition.capture_detail_filter_label', '筛选原因'))}：${esc(filterText)}</div>` : ''}
      ${modelReason ? `<blockquote class="ca-quote">${esc(modelReason)}</blockquote>` : ''}`;
    }
    /* 单卡版式：分区不再各包一张 card 散在外面，
     * 统一收进主体卡内做分节（分隔线区隔）——整页=页头 + 一张完整内容卡，
     * 与建议详情同构。 */
    return `<div class="ca-capture-sec">${sectionHead(T('cognition.capture_detail_result_title', '整理结果'))}${partialNotice}${body}</div>`;
  }

  /* 对话上下文区：参与角色 + 消息时间线（展示口径 = 本次整理实际读到的消息，
   *  与模型看到的一致）；价值信号 chips 说明「为什么是这段」。 */
  function captureConversationSection(capture, context) {
    const vocab = NS.vocabulary;
    const signals = (Array.isArray(capture.screeningSignals) ? capture.screeningSignals : [])
      .filter((signal) => signal !== 'manual_selection');
    const signalChips = signals.length
      ? `<span class="chips">${signals.map((signal) => chip(vocab ? vocab.captureSignalText(signal) : T('cognition.capture_signal_other', '其他信号'), 'line')).join(' ')}</span>`
      : '';
    if (!context || context.loading) {
      const hint = context && context.loading
        ? T('cognition.capture_detail_context_loading', '正在读取对话上下文…')
        : T('cognition.capture_detail_context_unavailable', '消息内容不可用（会话可能已被清理或迁移）。');
      return `<div class="ca-capture-sec">${sectionHead(T('cognition.capture_detail_context_title', '对话上下文'), '', signalChips)}<div class="note">${esc(hint)}</div></div>`;
    }
    const nameById = new Map((context.participants || []).map((p) => [String(p.id), p]));
    const actorName = (actorId) => {
      if (actorId === 'user') return T('cognition.capture_detail_you', '你');
      if (actorId === 'commander') return T('cognition.capture_detail_commander', '指挥官');
      const participant = nameById.get(String(actorId));
      return participant ? participant.name : T('cognition.capture_detail_actor_unknown', '未知参与者');
    };
    const rows = (context.messages || []).map((message) => {
      const text = String(message.text || '');
      const oneLine = text.replace(/\s+/g, ' ').trim();
      const isShort = text.length <= 200 && !text.includes('\n');
      const bodyHtml = isShort
        ? `<div class="ca-tl-text">${esc(text)}</div>`
        : `<details class="ca-tl-body"><summary>${esc(oneLine.slice(0, 140))}${oneLine.length > 140 ? '…' : ''}</summary><div class="ca-tl-text">${esc(text)}</div></details>`;
      const artifacts = (message.artifacts || []);
      return `
      <div class="ca-tl-row is-${message.role === 'user' ? 'user' : 'assistant'}">
        <span class="ca-tl-dot" aria-hidden="true"></span>
        <div class="ca-tl-main">
          <div class="ca-tl-head"><b>${esc(actorName(message.from))}</b><span class="note">${esc(message.label)} · ${esc(fmtDate(message.ts))}</span></div>
          ${bodyHtml}
          ${message.truncated ? `<div class="note">${esc(T('cognition.capture_detail_msg_truncated', '内容过长，已截断'))}</div>` : ''}
          ${artifacts.length ? `<div class="chips">${artifacts.map((artifact) => chip(artifact.title || artifact.id, 'line')).join(' ')}</div>` : ''}
        </div>
      </div>`;
    }).join('');
    const participantsHtml = (context.participants || []).length
      ? `<div class="chips ca-participants">${(context.participants || []).map((p) => chip(actorName(p.id), p.kind === 'user' ? 'green' : '')).join(' ')}</div>`
      : '';
    return `<div class="ca-capture-sec">
      ${sectionHead(T('cognition.capture_detail_context_title', '对话上下文'), '', signalChips)}
      ${participantsHtml ? `${sectionHead(T('cognition.capture_detail_participants_title', '参与角色'))}${participantsHtml}` : ''}
      ${sectionHead(T('cognition.capture_detail_messages_title', '消息时间线'))}
      <div class="ca-tl">${rows}</div>
    </div>`;
  }

  /** 整理过程五步进度条：stage 驱动（extracting 期间 4s 轮询自推进），
   *  当前步高亮、已过步打勾感（is-done）；非提炼期不显示（结果区已终态）。 */
  const CAPTURE_STAGE_ORDER = ['model_check', 'recall_view', 'model_extraction', 'candidate_save', 'asset_write'];
  function captureStageStepper(stage) {
    if (!stage) return '';
    const vocab = NS.vocabulary;
    const currentAt = CAPTURE_STAGE_ORDER.indexOf(String(stage));
    if (currentAt < 0) return '';
    return `<div class="ca-steps-bar" role="progressbar" aria-label="${esc(T('cognition.capture_detail_stage', '当前步骤'))}">
      ${CAPTURE_STAGE_ORDER.map((id, index) => `<span class="ca-step${index === currentAt ? ' is-current' : ''}${index < currentAt ? ' is-done' : ''}">${esc(vocab ? vocab.captureStageText(id) : id)}</span>`).join('<i class="ca-step-arrow" aria-hidden="true">→</i>')}
    </div>`;
  }

  function viewCaptureDetail(route) {
    const vocab = NS.vocabulary;
    const backHtml = btn(`← ${T('common.back', '返回')}`, 'go-back', { className: 'backlink' });
    const capture = (Array.isArray(S.captures) ? S.captures : [])
      .find((row) => String(row.id) === String(route.captureId));
    if (!capture) {
      return `${backHtml}${empty(T('cognition.capture_detail_missing', '这条整理任务不存在或已被清理'), '')}`;
    }
    // 上下文缓存命中当前任务才用（防串页）；sourceId 索引供证据映射。
    const contextHit = S.captureContext
      && String(S.captureContext.captureId) === String(route.captureId)
      ? S.captureContext : null;
    const context = contextHit ? contextHit.data : null;
    const messageBySourceId = new Map(
      ((context && context.messages) || []).map((message) => [String(message.sourceId), message]),
    );
    const summary = capture.reviewSummary || {};
    /** 卡头元信息项：浅色标签 + 墨色值，流式排（空值不占位）。 */
    const metaItem = (label, value) => (value
      ? `<span class="meta-item"><i>${esc(label)}</i>${esc(value)}</span>`
      : '');
    const totalSec = Number(capture.durationMs) > 0 ? Math.round(Number(capture.durationMs) / 1000) : 0;
    const durationText = totalSec > 0
      ? (totalSec < 60
        ? T('cognition.capture_duration_sec', '{n} 秒', { n: String(totalSec) })
        : T('cognition.capture_duration_min', '{n} 分 {s} 秒', { n: String(Math.floor(totalSec / 60)), s: String(totalSec % 60) }))
      : '';
    const tokens = Number(capture.modelUsage && capture.modelUsage.totalTokens) || 0;
    const statusTone = capture.displayStatus === 'failed' ? 'red'
      : (capture.displayStatus === 'completed' || capture.displayStatus === 'review_ready') ? 'green' : 'amber';
    const receipts = Array.isArray(capture.confirmedAssetReceipts) ? capture.confirmedAssetReceipts : [];
    // 卡头状态三态：已完成 · 已保存（有沉淀资产）/
    // 已完成 · 未保存（候选被拒且无资产）/ 原状态文案。文案复用候选状态键。
    // 候选来源与「整理结果」区同改为 workflow 记录内联投影，
    // 旧任务的卡头「未保存」徽标不再因队列窗口截断而丢失。
    const settledRows = captureCandidatesOf(capture);
    const hasSaved = receipts.length > 0 || (Number(summary.promoted) || 0) > 0;
    const hasUnsaved = !hasSaved && settledRows.some((row) => ['rejected', 'ignored', 'expired'].includes(String(row.status)));
    const statusLabel = vocab
      ? vocab.captureDisplayStatusText(capture.displayStatus)
      : T('cognition.capture_display_status_other', '状态未知');
    const headStatus = capture.displayStatus === 'completed'
      ? (hasSaved
        ? { label: `${statusLabel} · ${T('cognition.capture_detail_candidate_confirmed', '已保存')}`, tone: 'green' }
        : hasUnsaved
          ? { label: `${statusLabel} · ${T('cognition.capture_detail_candidate_rejected', '未保存')}`, tone: 'amber' }
          : { label: statusLabel, tone: statusTone })
      : { label: statusLabel, tone: statusTone };
    // 已沉淀资产：直接展示沉淀的正文
    //（statement 取自 S.assets 快照，零后端改动），「查看资产」降为项内次级
    // 入口；快照缺该资产（已删除等）时退回「类型 · 版本」，不裸出内部 id。
    const depositBlocks = receipts.map((receipt) => {
      const asset = (Array.isArray(S.assets) ? S.assets : [])
        .find((row) => String(row.id) === String(receipt.assetId));
      const title = asset && asset.title
        ? String(asset.title)
        : `${categoryLabel(receipt.assetType)} · v${String(receipt.version || '1')}`;
      const statement = String((asset && asset.statement) || '').trim();
      return `<div class="ca-deposit-item">
        <div class="ca-deposit-head">${chip(categoryLabel(receipt.assetType))}<b>${esc(title)}</b></div>
        ${statement ? `<p class="content-text">${esc(statement)}</p>` : ''}
        <div class="ca-deposit-foot"><span class="note">v${esc(String(receipt.version || '1'))}</span>${btn(T('cognition.capture_action_view_assets', '查看资产'), 'open-asset', { id: receipt.assetId, small: true })}</div>
      </div>`;
    }).join('');
    /* 整页版式：页头 = 返回行 + 固定标题
     * 「整理任务详情」+ 一行说明；此前把会话标题、触发原因、统计卡全塞进
     * 页头（仪表盘版式），与建议详情（固定标题 → 进卡片）两套观感。会话
     * 标题降为卡片内 h2（同建议详情的内容标题位）；统计卡撤掉——待确认数
     * 看下方整理结果区、已保存资产看沉淀区，尝试次数与触发原因进元信息行。
     * 下方整理结果、对话上下文同为卡内分节（单卡文档式，不再散板双栏）。 */
    const recordTitleText = vocab
      ? vocab.recordTitle(capture)
      : String(capture.conversationTitle || T('cognition.capture_untitled_record', '未命名会话的整理'));
    return `${backHtml}
    ${hero(
      T('cognition.capture_detail_title', '整理任务详情'),
      T('cognition.capture_detail_hint', '查看这场对话的整理任务、进度和结果。'),
    )}
    <div class="card ca-capture-panel">
      <div class="ca-capture-head">
        ${chip(headStatus.label, headStatus.tone)}
        <div class="meta-row">
          ${metaItem(T('cognition.capture_detail_created', '创建于'), fmtDate(capture.createdAt))}
          ${metaItem(T('cognition.capture_detail_started', '开始时间'), fmtDate(capture.startedAt))}
          ${metaItem(T('cognition.capture_detail_finished', '结束时间'), fmtDate(capture.finishedAt))}
          ${metaItem(T('cognition.capture_detail_duration', '耗时'), durationText)}
          ${metaItem(T('cognition.capture_detail_tokens', '模型用量（token）'), tokens ? String(tokens) : '')}
          ${metaItem(T('cognition.capture_detail_attempt', '尝试次数'), String(Number(capture.attempt) || 1))}
          ${metaItem(T('cognition.capture_detail_reason', '触发'), capture.displayReason && vocab ? vocab.captureReasonText(capture.displayReason) : '')}
        </div>
      </div>
      <h2 class="cand-title">${esc(recordTitleText)}</h2>
      ${depositBlocks ? `<div class="ca-deposit">${sectionHead(T('cognition.capture_detail_assets', '已保存资产'))}${depositBlocks}</div>` : ''}
      <div class="ca-capture-sections">
        ${captureResultSection(capture, messageBySourceId)}
        ${captureConversationSection(capture, contextHit ? (contextHit.loading ? { loading: true } : context) : null)}
      </div>
      <div class="ca-capture-foot">
        ${captureStageStepper(capture.stage)}
        ${captureActionButtonsHtml(capture)}
      </div>
    </div>`;
  }

  /** 卡底一行：五步进度条靠左、操作按钮靠右，同一行；
   *  窄窗放不下时按钮换行到进度条下方、仍右对齐（actions-right 的 auto 边距）。
   *  动线=先看状态与内容，最后是过程与操作。 */
  function captureActionButtonsHtml(capture) {
    return `<div class="actions actions-right">
      ${capture.displayStatus === 'partial' ? btn(T('cognition.capture_partial_continue', '前往资产设置继续'), 'go-organize-settings', { small: true }) : ''}
      ${btn(T('cognition.capture_action_open_conversation', '打开会话'), 'open-conversation', { id: capture.conversationId || '', small: true })}
    </div>`;
  }

  /* ────────────────────────── 渲染入口 ────────────────────────── */

  /** 上一帧的路由指纹与本页滚动位置：同页重画（操作后刷新 / 4s 轮询）保持
   *  滚动位置（此前每次重画都弹回顶部——长列表里 4 秒一跳）；切换页面由
   *  router.go 归零，这里不恢复。 */
  let lastRenderKey = '';
  function routeKey(route) {
    return [route.name, route.assetId, route.objectId, route.candidateId, route.moduleId, route.recordId, route.recordVersion, route.captureId, route.inboxId, route.poCandidateId, route.activityView, route.activityPage, route.activityFilter, route.category, route.captureBucket, route.activityDone].join('|');
  }

  function render(opts) {
    const options = opts || {};
    const root = document.getElementById('ca-root');
    if (!root) return;
    let route = S.route;
    // 旧深链统一到当前页面入口：router.go 已在
    // 入栈前归一，这里兜住直接写 store 的路径（持久化恢复/测试装配）。只归一
    // 渲染视角、不回写 store。
    if (route.name === 'overview') route = Object.assign({}, route, { name: 'ontology' });
    else if (route.name === 'organize' || route.name === 'review') route = Object.assign({}, route, { name: 'activity' });
    else if (route.name === 'organize-settings') route = Object.assign({}, route, { name: 'settings' });
    if (route.category === 'kstar') route = Object.assign({}, route, { category: '' });
    const key = routeKey(route);
    const previousScroll = document.getElementById('ca-scroll');
    const activityRenderState = route.name === 'activity' ? NS.activityController?.captureRenderState(previousScroll) : null;
    const libraryRenderState = null;
    NS.activityController?.closeFilters();
    const sameRoute = lastRenderKey === key && !!previousScroll;
    const restoreScroll = sameRoute ? previousScroll.scrollTop : 0;
    const disclosureSelectors = ['.ca-asset-page .ca-detail-history', '.ca-asset-page .ca-detail-governance', '.ca-asset-page .ca-asset-edit-advanced'];
    const openDisclosures = route.assetId && sameRoute && typeof previousScroll.querySelector === 'function'
      ? disclosureSelectors.filter((selector) => previousScroll.querySelector(selector)?.open)
      : [];
    lastRenderKey = key;
    // 五个顶级入口：认知树 / 运行总控台 / 审批 / 本体 / SKILL。
    // interactive-tour 靠 data-cognition-page-link="assets"/"captures" 定位 tab；
    // activity 承接候选详情与 captureId 深链；
    // overview 详情深链保留，但不再作为顶级页签。
    const activeTab = route.name === 'activity' || route.captureId || route.candidateId ? 'activity'
      : route.name === 'settings' ? 'settings'
        : route.name === 'skill' ? 'skill'
          : route.name === 'tree' ? 'tree' : 'ontology';
    renderPageHeader(activeTab);
    // 详情子界面（资产/整理详情）也走整页版式；候选详情
    // 复用旧 review 工作台的全宽态（候选卡类名同一套，layout 类名仅为宽度）。
    const isDetailRoute = Boolean(route.assetId || route.candidateId
      || (route.name === 'activity' && route.captureId));
    const layoutView = activeTab === 'overview' ? 'overview' : activeTab === 'ontology' || activeTab === 'settings' || activeTab === 'skill' ? activeTab
      : activeTab === 'overview' && !route.assetId ? 'overview'
        : activeTab === 'activity' && route.name === 'activity' && !route.captureId ? 'activity'
          : route.candidateId ? 'review'
            : isDetailRoute ? 'detail' : '';
    const layoutClass = layoutView ? ` ca-layout-${layoutView}` : '';
    // 角标口径：资产候选 + 本体
    // 候选，一个收件箱数得全。
    const pendingCount = Number(NS.stats().pending || 0) + (Array.isArray(S.poCandidates) ? S.poCandidates.length : 0);
    const tabBodies = new Map();
    const tabsInner = NS.TABS.map((tab) => {
      const active = !tab.disabled && activeTab === tab.id;
      const extra = tab.id === 'ontology' ? ' data-cognition-page-link="assets"' : (tab.id === 'activity' ? ' data-cognition-page-link="captures"' : '');
      // tab 只留标题，描述小字与 title 悬浮注释删除。
      // 待确认计数走原型 .bdg 角标。
      const badge = tab.id === 'activity' && pendingCount ? `<span class="bdg">${pendingCount}</span>` : '';
      const content = `<strong>${esc(T(tab.titleKey, tab.title))}</strong>${badge}`;
      tabBodies.set(tab.id, content);
      return `<div class="ca-tab${active ? ' is-on' : ''}${tab.disabled ? ' is-disabled' : ''}" data-act="tab" data-id="${tab.id}"${extra} ${tab.disabled ? `role="button" aria-disabled="true" tabindex="-1" title="${esc(T('cognition.tree_coming_soon', '敬请期待'))}"` : roleBtn()}>${content}</div>`;
    }).join('');
    let body = '';
    if (NS.isRouteLoading()) {
      // 首载骨架：结构化的三行占位（shimmer 由 CSS 驱动），比纯文字更快有页面感。
      body = `<div class="ca-loading"><div class="ca-skel-row"></div><div class="ca-skel-row"></div><div class="ca-skel-row"></div></div>`;
    } else if (route.name === 'ontology') body = viewOntology(route);
    else if (route.name === 'skill') body = viewSkillHome(route);
    else if (route.name === 'tree') body = viewTree(route);
    else if (route.name === 'activity') body = route.captureId ? viewCaptureDetail(route) : NS.viewActivity(route);
    else if (route.name === 'settings') body = viewOrganizeSettingsPage();
    else body = viewOntology(route);
    const errorBanner = S.errors.length && S.loaded
      ? `<div class="ca-banner">${esc(T('cognition.partial_load', '部分数据读取失败，页面已用可用数据渲染。'))}${btn(T('common.retry', '重试'), 'refresh', { small: true })}</div>`
      : '';
    // 离开本体路由时显式卸载本体工作台（清窗口级 i18n 监听与内部状态）；
    // 同一路由的后台重绘保留工作台节点与当前交互状态；显式深链变化才重新挂载。
    const enteringOntology = route.name === 'ontology' && S.prevRouteName !== 'ontology';
    if (S.prevRouteName === 'ontology' && route.name !== 'ontology'
      && typeof NS.unmountPersonalOntology === 'function') {
      NS.unmountPersonalOntology();
    }
    const ontologyRouteKey = JSON.stringify([route.objectId || '', route.moduleId || '', route.recordId || '', route.recordVersion || '', route.candidateId || '']);
    const preserveOntologyMount = route.name === 'ontology' && !enteringOntology && !options.rebuild
      && S.ontologyMountRouteKey === ontologyRouteKey && !!document.getElementById('ca-ontology-mount')?.querySelector?.('.ontology-workspace');
    S.ontologyMountRouteKey = route.name === 'ontology' ? ontologyRouteKey : null;
    S.prevRouteName = route.name;
    // 持久页面壳：ca-app 结构只建一次，此后每次
    // 渲染只更新页签态、横幅与内容区——壳不重建，事件委托与 tab 焦点稳定，
    // 本体挂载节点也不会被无谓地拔掉。语言切换等需要换壳文案时传 rebuild。
    // 壳节点用 id 取：测试沙箱只实现字符串级 innerHTML（getElementById 恒
    // null）时自然退回整串写入，两边行为一致。
    const tabsNav = document.getElementById('ca-tabs-nav');
    // 页签导航住在外壳侧栏（specs/008-shell-rail-layout，#sidebar-recall-nav）。
    // 测试沙箱取不到宿主（或宿主即 root）时退回写进 root，行为与旧壳一致。
    const navHostEl = document.getElementById('sidebar-recall-nav');
    const navHost = navHostEl && navHostEl !== root ? navHostEl : null;
    const navAria = esc(T('sidebar.recall', '认知资产'));
    const tabsNavHtml = `<nav class="ca-tabs sidebar-nav" id="ca-tabs-nav" aria-label="${navAria}">${tabsInner}</nav>`;
    const bannerSlot = document.getElementById('ca-banner-slot');
    const main = document.getElementById('ca-scroll');
    const oldSearch = route.name === 'activity' && !route.candidateId ? main?.querySelector?.('#ca-activity-search') : null;
    const searchSelection = oldSearch && oldSearch === document.activeElement ? { start: oldSearch.selectionStart, end: oldSearch.selectionEnd } : null;
    const focusedRunTab = route.name === 'settings' ? main?.querySelector?.('[data-ui-tab]:focus')?.id || '' : '';
    // 树页/本体页是「整页高度」型：滚动容器不收滚动、改由页面自己占满
    //（原型 .tree-stage/.onto-page 都是整屏高度，不随内容滚）。
    const stageScroll = route.name === 'tree' || route.name === 'ontology';
    // .wrap 统一管理内容区的内边距；主工作页通过 ca-layout-* 路由态铺满可用宽度，
    // 不参与这些布局的详情页继续沿用默认阅读栏宽度。
    if (!stageScroll) body = `<div class="wrap">${body}</div>`;
    if (options.rebuild || !tabsNav || !bannerSlot || !main) {
      if (navHost) navHost.innerHTML = tabsNavHtml;
      root.innerHTML = `
        <div class="ca-app">
          ${navHost ? '' : tabsNavHtml}
          <div class="ca-banner-slot" id="ca-banner-slot">${errorBanner}</div>
          <div class="ca-scroll${stageScroll ? ' is-stage' : ''}${layoutClass}" id="ca-scroll">${body}</div>
        </div>`;
    } else {
      // 后台首载/刷新到达时保留正在被点击或键盘聚焦的页签节点。
      // 只更新选中状态与有变化的标题/计数，避免替换节点吞掉切页操作。
      if (typeof tabsNav.querySelector === 'function') {
        for (const tab of NS.TABS) {
          const item = tabsNav.querySelector(`[data-act="tab"][data-id="${tab.id}"]`);
          if (!item) { tabsNav.innerHTML = tabsInner; break; }
          item.classList.toggle('is-on', !tab.disabled && activeTab === tab.id);
          if (item.innerHTML !== tabBodies.get(tab.id)) item.innerHTML = tabBodies.get(tab.id);
        }
      } else tabsNav.innerHTML = tabsInner;
      bannerSlot.innerHTML = errorBanner;
      // 测试沙箱的 getElementById 返回裸对象（只有 innerHTML，没有 classList）：
      // 取不到就跳过切类，与上面的「退回整串写入」同一条守则。
      if (main.classList) {
        main.classList.toggle('is-stage', stageScroll);
        ['overview', 'ontology', 'review', 'activity', 'settings', 'skill', 'detail'].forEach((layout) => {
          main.classList.toggle(`ca-layout-${layout}`, layoutView === layout);
        });
      }
      if (!preserveOntologyMount) main.innerHTML = body;
    }
    const scrollRoot = document.getElementById('ca-scroll');
    styleDetailDisclosures(scrollRoot);
    if (scrollRoot && typeof window.hydrateUiTabs === 'function') window.hydrateUiTabs(scrollRoot);
    if (focusedRunTab) scrollRoot?.querySelector?.(`#${focusedRunTab}`)?.focus?.({ preventScroll: true });
    const newSearch = searchSelection ? scrollRoot?.querySelector?.('#ca-activity-search') : null;
    if (newSearch) {
      newSearch.focus();
      if (typeof newSearch.setSelectionRange === 'function') newSearch.setSelectionRange(searchSelection.start, searchSelection.end);
    }
    if (route.assetId && scrollRoot && typeof scrollRoot.querySelector === 'function') {
      for (const selector of openDisclosures) {
        const disclosure = scrollRoot.querySelector(selector);
        if (disclosure) disclosure.open = true;
      }
    }
    if (scrollRoot && restoreScroll) scrollRoot.scrollTop = restoreScroll;
    else if (scrollRoot && ['activity', 'overview'].includes(route.name)) scrollRoot.scrollTop = 0;
    if (route.name === 'activity') {
      NS.activityController?.hydrateFilters(scrollRoot);
      NS.activityController?.restoreRenderState(scrollRoot, activityRenderState);
    }
    if (route.name === 'overview') {
    }
    // 进入本体路由：mount 点已在 body 里，交给 core 的挂载编排（加载特性组、
    // 移 section、渲染本体）。异步执行，不阻塞本轮渲染。
    if (preserveOntologyMount && typeof window.syncCognitionOntology === 'function' && S.ontologySnapshot) window.syncCognitionOntology(S.ontologySnapshot);
    if (route.name === 'ontology' && !preserveOntologyMount && typeof NS.mountPersonalOntology === 'function') {
      void NS.mountPersonalOntology({ resetToOverview: enteringOntology && !route.candidateId && !route.objectId && !route.moduleId && !route.recordId,
        ...(route.objectId ? { objectId: String(route.objectId) } : {}),
        ...(route.candidateId ? { candidateId: String(route.candidateId) } : {}),
        ...(route.moduleId ? { moduleId: String(route.moduleId) } : {}),
        ...(route.recordId ? { recordId: String(route.recordId) } : {}),
        ...(route.recordVersion ? { recordVersion: Number(route.recordVersion) } : {}),
      });
    }
    // 标签弹层接线：DOM 刚写完，就地过 uiModalController
    //（onChange 监听器注册顺序早于 boot 的渲染监听，不能放 app.js 的 notify 里）。
  }
  NS.render = render;
  // 认知生长·已处理视角复用的只读分区（改进分析： 随 viewOrganizeTasks
  // 退役自 activity 主视图迁出，仍由本文件渲染）。
  NS.improvementAnalysisSection = improvementAnalysisSection;
  // 认知生长·已处理视角的本体保存记录区（最近保存与纠正，精确版本链接；
  // 保存不代表任务已采用）。
  NS.ontologyActivitySection = () => ontologyDirectorySection(true);
  // 共享渲染件：个人本体页复用资产页同一套
  // 章/行形态。只有 IIFE 顶层的件可导出——plainRow/catalogRow 定义在
  // render 内部（闭包捕获每帧状态），不在此列。
  // resolveSourceRef 一并导出：五处来源展示与用例都
  // 认这一份解析结果，避免测试各自复制一套判据。
  NS.ui = { cognitionHistory, savedDecisionContent, cognitionSourceParts, cognitionSourceSection, cognitionSourceRows, cognitionContentFields, cognitionRelated, cognitionSources, versionContent, chip, assetStatusChip, resolveSourceRef, evidenceChip, btn, roleBtn, hero, empty, sectionHead, termNote, otherActions, CATEGORIES, categoryLabel, CONTENT_CATEGORIES, contentCategoryOf, contentCategoryLabel, contentCategorySelect, evidenceChipParts, isKstarEvidenceRef, isLiveKstarEvidenceRef, evidenceGroupsHtml, stripMarkdown, attributionLabel, sourceRefKind, sourceIndex, reviewOutcomeText, stripInternalIds, foldValue, kstarEpisodeSection, detailTitleActions };
})();
