const _convLog = createLogger('conversation');
let _conversationInlineRenameCid = null;
let _conversationHeaderRenameCid = null;
const _conversationExpandedBuckets = new Set();
let _conversationBucketDateKey = _conversationLocalDateKey();
let _conversationBucketDateRefreshTimer = null;
let _conversationBucketDateRefreshBound = false;
const _conversationMergeSelection = new Set();
let _conversationMergeSelectionActive = false;
let _conversationMergePickerOpen = false;
const _conversationResultCards = new Map();
let _latestCollaborationSnapshot = null;
// ── 侧栏三段结构（置顶 → 空间 → 最近，均支持折叠）─────────────────────────
let _sidebarSpaces = [];                 // SpaceWithMeta[]（spaces.list 缓存）
let _spaceRenameId = '';                 // 侧栏空间行内联重命名中的空间 id
let _spaceRenameValue = '';              // 重命名输入当前值
let _sidebarSpacesLoaded = false;        // 本次会话是否已拉取过空间列表
let _sidebarSpacesLoading = null;        // in-flight promise（防重入）

function _conversationSpaceDisplayName(space) {
  return typeof localizedSpaceName === 'function'
    ? localizedSpaceName(space, t)
    : ((space && (space.name || space.space_id)) || '');
}
const _SIDEBAR_COLLAPSE_KEY = 'chat.sidebar.collapse.v1';
// 分区折叠：{ pinned, spaces, recent } + 空间组折叠 spaceGroups[sid]。默认全展开。
let _sidebarCollapse = _loadSidebarCollapse();
function _loadSidebarCollapse() {
  try {
    const raw = JSON.parse(localStorage.getItem(_SIDEBAR_COLLAPSE_KEY) || '');
    if (raw && typeof raw === 'object') {
      return {
        pinned: raw.pinned === true,
        spaces: raw.spaces === true,
        recent: raw.recent === true,
        spaceGroups: (raw.spaceGroups && typeof raw.spaceGroups === 'object') ? raw.spaceGroups : {},
        channelGroups: (raw.channelGroups && typeof raw.channelGroups === 'object') ? raw.channelGroups : {},
      };
    }
  } catch (_) {}
  return { pinned: false, spaces: false, recent: false, spaceGroups: {}, channelGroups: {} };
}
function _saveSidebarCollapse() {
  try { localStorage.setItem(_SIDEBAR_COLLAPSE_KEY, JSON.stringify(_sidebarCollapse)); } catch (_) {}
}
// 「最近任务」分区内联新建任务输入条（＋ 展开，回车即建）
let _sidebarNewTaskOpen = false;
let _sidebarNewTaskValue = '';
// 「最近任务」条数分页（COGSEED-551）：首屏只铺 5 条，其余按页揭示。
// 置顶与渠道聚合不在此列——它们有各自的分区，不占这份配额。
const _SIDEBAR_RECENT_PAGE = 5;
let _sidebarRecentLimit = _SIDEBAR_RECENT_PAGE;
// 空间组内同样按页铺：组头计数是空间总数，组内每页 5 条，
// 按 space_id 记住各自已揭示到第几页。
const _SPACE_TASKS_PAGE = 5;
const _spaceTaskLimit = new Map();

function _convTrackClick(action, data) {
  try { if (window.Monitor) (() => {})(action, data || {}); } catch (_) {}
}

function _convTrackEvent(action, data) {
  try { if (window.Monitor) (() => {})(action, data || {}); } catch (_) {}
}

function _convTrackError(action, data) {
  try { if (window.Monitor) (() => {})(action, data || {}); } catch (_) {}
}

function _trackAgentRunResultTelemetry(cid, evData) {
  void cid;
  void evData;
}

function _maybeShowCogSeedCreditGuidance(rawError, source) {
  void rawError;
  void source;
}

function _trimTelemetryText(value, max) {
  const text = _normalizeFeedbackFieldText(value);
  const limit = Math.max(0, Number(max) || 0);
  if (!text || limit <= 0 || text.length <= limit) return text;
  return text.slice(0, limit) + '...';
}

function _handleModelOutputErrorForUi(cid, msgDiv, rawError, extra) {
  void cid;
  void msgDiv;
  void rawError;
  void extra;
}

function _uiIconHtml(name, className) {
  if (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function') return window.uiIconHtml(name, className || 'ui-icon');
  return '';
}

function _conversationLocalDateKey(now) {
  const d = now instanceof Date ? now : (now == null ? new Date() : new Date(now));
  if (!Number.isFinite(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function _refreshConversationBucketsForDateChange(now) {
  const nextKey = _conversationLocalDateKey(now);
  if (!nextKey || nextKey === _conversationBucketDateKey) return false;
  _conversationBucketDateKey = nextKey;
  if (typeof renderConversationList === 'function') renderConversationList();
  return true;
}

function _scheduleConversationBucketDateRefresh() {
  if (_conversationBucketDateRefreshTimer) clearTimeout(_conversationBucketDateRefreshTimer);
  _conversationBucketDateRefreshTimer = setTimeout(() => {
    _conversationBucketDateRefreshTimer = null;
    _refreshConversationBucketsForDateChange();
  }, 100);
}

function _bindConversationBucketDateRefresh() {
  if (_conversationBucketDateRefreshBound || typeof window === 'undefined' || typeof document === 'undefined') return;
  _conversationBucketDateRefreshBound = true;
  window.addEventListener('focus', _scheduleConversationBucketDateRefresh);
  window.addEventListener('pageshow', _scheduleConversationBucketDateRefresh);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) _scheduleConversationBucketDateRefresh();
  });
}

_bindConversationBucketDateRefresh();

// ─── @-mention highlighting (post-render DOM walk) ────────────────────────
// Wrap `@<token>` matches in a `<span class="msg-mention">` so the chat
// bubbles paint mentions in accent color. Done after markdown render via a
// TreeWalker so we don't double-process inside `<code>` / `<pre>` / `<a>`
// (links and code are protected — markdown owners).
//
// Names that contain whitespace or punctuation (e.g. "Software Requirements
// Analyst") can't fit in a static char-class regex. We resolve this by
// dynamically building the regex per call, alternating known agent names
// (longest-first so "Software Requirements Analyst" wins over "Software")
// with the fallback ASCII+CJK token. The fallback handles unknown / partial
// mentions and also matches the bus router's mention parser.
const _MENTION_FALLBACK_CLASS = '[A-Za-z0-9_一-鿿-]+';
const _MENTION_SKIP = new Set(['CODE', 'PRE', 'A', 'SCRIPT', 'STYLE']);

function _escapeForRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _buildMentionRe() {
  const names = (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache))
    ? _agentsCache.map((a) => a && a.name).filter((n) => typeof n === 'string' && n.length)
    : [];
  // Longest-first so multi-word names anchor before any single-word prefix
  // shared with another agent. Two agents named "Foo" and "Foo Bar" both
  // match correctly when the longer alternative is tried first.
  names.sort((a, b) => b.length - a.length);
  const namedAlt = names.length ? names.map(_escapeForRegex).join('|') + '|' : '';
  return new RegExp(`(^|[^A-Za-z0-9_一-鿿-])(@(?:${namedAlt}${_MENTION_FALLBACK_CLASS}))`, 'gu');
}

function _highlightMentionsIn(rootEl) {
  if (!rootEl) return;
  const re = _buildMentionRe();
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      let p = node.parentNode;
      while (p && p !== rootEl) {
        if (p.tagName && _MENTION_SKIP.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        p = p.parentNode;
      }
      re.lastIndex = 0;
      return re.test(node.nodeValue || '')
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const targets = [];
  let n;
  while ((n = walker.nextNode())) targets.push(n);
  for (const node of targets) {
    const text = node.nodeValue || '';
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const beforeStart = last;
      const beforeEnd = m.index + m[1].length;
      if (beforeEnd > beforeStart) {
        frag.appendChild(document.createTextNode(text.slice(beforeStart, beforeEnd)));
      }
      const span = document.createElement('span');
      span.className = 'msg-mention';
      span.textContent = m[2];
      frag.appendChild(span);
      last = re.lastIndex;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    if (node.parentNode) node.parentNode.replaceChild(frag, node);
  }
}

function _isFailedAssistantContent(rawContent, message = null) {
  if (message && (message.failed === true || message.error === true)) return true;
  const raw = String(rawContent || '');
  return /\bmsg-error\b/.test(raw)
    || /color\s*:\s*var\(--danger\)/i.test(raw)
    || /style=["'][^"']*var\(--danger\)/i.test(raw)
    || /(?:模型调用失败|model\s+(?:call|invocation)\s+failed)/i.test(raw);
}

function _normalizeFeedbackFieldText(value) {
  return String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function _skillsForDisplayNameRewrite() {
  return (typeof _skillsCache !== 'undefined' && Array.isArray(_skillsCache)) ? _skillsCache : [];
}

function _skillIdFromKnownSkillMdPath(p) {
  const s = String(p || '').replace(/\\/g, '/');
  if (!s.endsWith('/SKILL.md')) return '';
  const direct = /\/(?:cloud\/skills|local\/marketplace\/skills|local\/system\/skills)\/([^/]+)\/SKILL\.md$/.exec(s);
  if (direct) return direct[1] || '';
  const agentOwned = /\/(?:cloud\/agents|local\/marketplace\/agents)\/[^/]+\/(?:skills|private_skills)\/([^/]+)\/SKILL\.md$/.exec(s);
  return agentOwned ? (agentOwned[1] || '') : '';
}

function _skillDisplayNameFromReadFilePath(p) {
  const sid = _skillIdFromKnownSkillMdPath(p);
  if (!sid) return '';
  const skills = _skillsForDisplayNameRewrite();
  const found = skills.find((s) => s && s.id === sid);
  return (found && (found.name || found.id)) || sid;
}

function _agentIdFromKnownAgentJsonPath(p) {
  const s = String(p || '').replace(/\\/g, '/');
  const direct = /\/(?:cloud\/agents|local\/marketplace\/agents)\/([^/]+)\/agent\.json$/.exec(s);
  return direct ? (direct[1] || '') : '';
}

function _agentDisplayNameFromReadFilePath(p) {
  const aid = _agentIdFromKnownAgentJsonPath(p);
  if (!aid) return '';
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const found = _agentsCache.find((a) => a && a.agent_id === aid);
    return (found && (found.name || found.agent_id)) || aid;
  }
  return aid;
}

function _formatReadFileResourceDetail(data, args) {
  const explicit = data?.skill_name || data?.skillName || data?.skill_id || data?.skillId || '';
  const fromPath = explicit ? '' : _skillDisplayNameFromReadFilePath(args?.path || args);
  const name = String(explicit || fromPath || '').trim();
  if (name) {
    const label = (typeof t === 'function')
      ? t('skills.use_label', { skill: name })
      : `Skill: ${name}`;
    return `${label} · SKILL.md`;
  }

  const explicitAgent = data?.agent_name || data?.agentName || data?.agent_id || data?.agentId || '';
  const agentFromPath = explicitAgent ? '' : _agentDisplayNameFromReadFilePath(args?.path || args);
  const agentName = String(explicitAgent || agentFromPath || '').trim();
  if (!agentName) return '';
  const agentLabel = (typeof t === 'function')
    ? t('agents.use_label', { agent: agentName })
    : `Agent: ${agentName}`;
  return `${agentLabel} · agent.json`;
}

function _htmlMayContainKnownSkillIdForDisplay(html, skills) {
  if (!html || !Array.isArray(skills) || !skills.length) return false;
  return skills.some((s) => {
    const id = typeof s?.id === 'string' ? s.id : '';
    const name = typeof s?.name === 'string' ? s.name : '';
    return id && name && id !== name && html.indexOf(id) >= 0;
  });
}

function _replaceKnownSkillIdsIn(rootEl, skills) {
  if (!rootEl || typeof _replaceKnownSkillIdsForDisplay !== 'function') return;
  if (!Array.isArray(skills) || !skills.length) return;
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      let p = node.parentNode;
      while (p && p !== rootEl) {
        if (p.tagName && _MENTION_SKIP.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        p = p.parentNode;
      }
      const text = node.nodeValue || '';
      return _replaceKnownSkillIdsForDisplay(text, skills) !== text
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const targets = [];
  let n;
  while ((n = walker.nextNode())) targets.push(n);
  for (const node of targets) {
    node.nodeValue = _replaceKnownSkillIdsForDisplay(node.nodeValue || '', skills);
  }
}

// Wrap `renderMarkdownFull` so every chat-bubble render passes through the
// mention highlighter. Same signature as the underlying function so call
// sites just swap.
//
// Defensive structural-block strip at the single markdown-render chokepoint:
// most callers already pre-strip via `_stripSurvivingStructuralBlocks`
// (`appendChatMessage` / `_streamingSetFinal` / mid-stream error path), but
// a stray path that feeds raw `<agent>...</agent>` directly into markdown
// would let `renderMarkdownFull`'s HTML pass-through render the container's
// inner text without its wrapping tags — the user sees a bare agent_id +
// description_zh + description_en bubble appear next to the real reply.
// Strip here so the chokepoint is the safety net regardless of caller. Pure
// no-op for already-clean text; pinned in `strip-structural-blocks.test.ts`
// fixture A6 (commander `<agent>` container with `<agent_id>` /
// `<description_*>` / `<workflow>` sub-tags).
function _renderMessageMarkdown(text) {
  const skills = _skillsForDisplayNameRewrite();
  const cleaned = (typeof _stripSurvivingStructuralBlocks === 'function')
    ? _stripSurvivingStructuralBlocks(String(text || ''))
    : String(text || '');
  const raw = cleaned;
  const displayText = (skills.length && typeof _simplifyKnownSkillFollowPhrasesForDisplay === 'function')
    ? _simplifyKnownSkillFollowPhrasesForDisplay(raw, skills)
    : raw;
  // search_ability_assets 的引用标记 [asset:<id>]：先保护为占位符（避免被
  // markdown/autolink 处理成链接或转义），渲染后替换为可点击引用卡。
  const assetRefIds = [];
  const protectedText = String(displayText).replace(/\[asset:([A-Za-z0-9_-]{1,64})\]/g, (m, id) => {
    const idx = assetRefIds.length;
    assetRefIds.push(id);
    return `\x00ASSETREF${idx}\x00`;
  });
  // A saved candidate is already reviewable, but the old `[candidate:<id>]`
  // marker was plain text. Protect it through markdown and turn it into an
  // actionable button below, beside the existing asset citation handling.
  const candidateRefIds = [];
  const candidateText = protectedText.replace(/\[candidate:([A-Za-z0-9_-]{1,64})\]/g, (m, id) => {
    const idx = candidateRefIds.length;
    candidateRefIds.push(id);
    return `\x00CANDIDATEREF${idx}\x00`;
  });
  // [proposal:<id>] is the steward's entry to an existing governed decision.
  const proposalRefIds = [];
  const proposalText = candidateText.replace(/\[proposal:([A-Za-z0-9_-]{1,64})\]/g, (_marker, id) => {
    const idx = proposalRefIds.length;
    proposalRefIds.push(id);
    return `\uE000PROPOSALREF${idx}\uE001`;
  });
  // [[ontology:module/record@version]] opens that exact read-only record version.
  const ontologyRefs = [];
  const markdownInput = proposalText.replace(/\[\[ontology:([A-Za-z0-9_-]{1,160})\/([A-Za-z0-9_-]{1,160})@([1-9]\d{0,8})\]\]/g, (_marker, moduleId, recordId, version) => {
    const idx = ontologyRefs.length;
    ontologyRefs.push({ moduleId, recordId, version: Number(version) });
    return `\uE000ONTOLOGYREF${idx}\uE001`;
  });
  const html = renderMarkdownFull(markdownInput);
  const needsSkillRewrite = _htmlMayContainKnownSkillIdForDisplay(html, skills);
  // Mention highlighting requires DOM walking — do it on a detached
  // container, then return its innerHTML for the bubble to embed.
  if (!html || (html.indexOf('@') < 0 && !needsSkillRewrite && !assetRefIds.length && !candidateRefIds.length && !proposalRefIds.length && !ontologyRefs.length)) return html;
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  if (needsSkillRewrite) _replaceKnownSkillIdsIn(tmp, skills);
  _highlightMentionsIn(tmp);
  if (assetRefIds.length) _replaceAssetCitationsIn(tmp, assetRefIds);
  if (candidateRefIds.length) _replaceCandidateCitationsIn(tmp, candidateRefIds);
  if (proposalRefIds.length) {
    _replaceProposalCitationsIn(tmp, proposalRefIds);
    // 调用方在渲染后同步挂载这段 HTML：附着完成后才读宿主状态。
    Promise.resolve().then(() => window.ChatAssetApproval?.refreshVisible());
  }
  if (ontologyRefs.length) _replaceOntologyCitationsIn(tmp, ontologyRefs);
  return tmp.innerHTML;
}

// ── [asset:<id>] 引用卡：占位符 → 可点击 span（跳过 pre/code，避免污染代码块）──

let _abilityAssetTitleCache = null; // Map<id, title> | null；null = 未加载
let _abilityAssetTitleLoading = false;

/** 加载全局资产名映射（cognition.assets.list 全量只读；失败退化为空映射，不阻断渲染）。 */
async function _ensureAbilityAssetTitles() {
  if (_abilityAssetTitleCache || _abilityAssetTitleLoading) return;
  _abilityAssetTitleLoading = true;
  try {
    const res = await window.cogseed.invoke('cognition.assets.list', {});
    _abilityAssetTitleCache = new Map((res && Array.isArray(res.assets) ? res.assets : [])
      .map((a) => [a.id, (a && (a.title || a.id)) || a.id]));
  } catch (_) {
    _abilityAssetTitleCache = new Map();
  } finally {
    _abilityAssetTitleLoading = false;
    // 首次调用发生在渲染中（同步拿不到结果），那批引用卡当时只能显示原始 id；
    // 缓存就绪后就地补上真实标题（2026-09-28 修，841 次真实使用的旧链首屏观感）。
    // 前缀复用节点里已有的图钉 emoji（slice 到首个空格），不引入新的 emoji 字面量
    //（shared-ui-adoption-guard 的 emoji-as-icon 基线不许抬高）。
    if (_abilityAssetTitleCache) {
      document.querySelectorAll('.chat-asset-citation').forEach((el) => {
        const id = el.dataset.assetCitation;
        const title = id ? _abilityAssetTitleCache.get(id) : '';
        if (!title) return;
        const spaceAt = el.textContent.indexOf(' ');
        const icon = spaceAt >= 0 ? el.textContent.slice(0, spaceAt + 1) : '';
        if (el.textContent !== `${icon}${title}`) el.textContent = `${icon}${title}`;
      });
    }
  }
}

function _abilityAssetTitleById(id) {
  if (!_abilityAssetTitleCache) void _ensureAbilityAssetTitles();
  return (_abilityAssetTitleCache && _abilityAssetTitleCache.get(id)) || '';
}

/** 在渲染结果里把 \x00ASSETREFn\x00 占位符替换为引用卡；代码块（pre/code）内不替换。 */
function _replaceAssetCitationsIn(container, ids) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const p = node.parentElement;
      return p && p.closest('pre, code') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const node of textNodes) {
    const pattern = /\x00ASSETREF(\d+)\x00/g;
    if (!pattern.test(node.nodeValue)) continue;
    pattern.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m;
    while ((m = pattern.exec(node.nodeValue))) {
      if (m.index > last) frag.appendChild(document.createTextNode(node.nodeValue.slice(last, m.index)));
      const id = ids[Number(m[1])];
      if (id) {
        const span = document.createElement('span');
        span.className = 'chat-asset-citation';
        span.dataset.assetCitation = id;
        span.title = t('chat.asset_citation_tip', '查看资产详情');
        const name = _abilityAssetTitleById(id) || id;
        span.textContent = `📎 ${name}`;
        frag.appendChild(span);
      } else {
        frag.appendChild(document.createTextNode(`[asset:?]`));
      }
      last = m.index + m[0].length;
    }
    if (last < node.nodeValue.length) frag.appendChild(document.createTextNode(node.nodeValue.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
}

/** Replace `[candidate:<id>]` markers with a shared, accessible review button. */
function _replaceCandidateCitationsIn(container, ids) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const p = node.parentElement;
      return p && p.closest('pre, code') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const node of textNodes) {
    const pattern = /\x00CANDIDATEREF(\d+)\x00/g;
    if (!pattern.test(node.nodeValue)) continue;
    pattern.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let match;
    while ((match = pattern.exec(node.nodeValue))) {
      if (match.index > last) frag.appendChild(document.createTextNode(node.nodeValue.slice(last, match.index)));
      const id = ids[Number(match[1])];
      if (id) {
        const key = 'chat.candidate_citation_open';
        const translated = typeof t === 'function' ? t(key) : key;
        const label = translated && translated !== key ? translated : 'Review suggestion';
        const template = document.createElement('template');
        template.innerHTML = uiButton({
          label,
          role: 'ghost',
          size: 'sm',
          className: 'chat-candidate-citation',
          attrs: { 'data-candidate-citation': id },
        });
        frag.appendChild(template.content.cloneNode(true));
      } else {
        frag.appendChild(document.createTextNode('[candidate:?]'));
      }
      last = match.index + match[0].length;
    }
    if (last < node.nodeValue.length) frag.appendChild(document.createTextNode(node.nodeValue.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
}

// ── [proposal:<id>] 引用 → 打开既有审批提议的按钮（跳过 pre/code）──

function _replaceProposalCitationsIn(container, ids) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const pattern = /\uE000PROPOSALREF(\d+)\uE001/g;
    if (!pattern.test(node.nodeValue)) continue;
    pattern.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let match;
    while ((match = pattern.exec(node.nodeValue))) {
      if (match.index > last) frag.appendChild(document.createTextNode(node.nodeValue.slice(last, match.index)));
      const id = ids[Number(match[1])];
      if (node.parentElement?.closest('pre, code') || !id) {
        frag.appendChild(document.createTextNode(`[proposal:${id || '?'}]`));
      } else {
        const template = document.createElement('template');
        template.innerHTML = uiButton({
          label: t('chat.proposal_citation_open'),
          role: 'ghost',
          size: 'sm',
          attrs: { 'data-proposal-citation': id },
        });
        frag.appendChild(template.content.cloneNode(true));
      }
      last = match.index + match[0].length;
    }
    if (last < node.nodeValue.length) frag.appendChild(document.createTextNode(node.nodeValue.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
}

// ── [[ontology:module/record@version]] 引用 → 打开指定历史版本（跳过 pre/code）──

function _replaceOntologyCitationsIn(container, refs) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const pattern = /\uE000ONTOLOGYREF(\d+)\uE001/g;
    if (!pattern.test(node.nodeValue)) continue;
    pattern.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let match;
    while ((match = pattern.exec(node.nodeValue))) {
      if (match.index > last) frag.appendChild(document.createTextNode(node.nodeValue.slice(last, match.index)));
      const ref = refs[Number(match[1])];
      if (ref && node.parentElement?.closest('pre, code')) {
        frag.appendChild(document.createTextNode(`[[ontology:${ref.moduleId}/${ref.recordId}@${ref.version}]]`));
      } else if (ref) {
        const key = 'chat.ontology_citation_open';
        const translated = typeof t === 'function' ? t(key) : key;
        const label = translated && translated !== key ? translated : 'View ontology record';
        const template = document.createElement('template');
        template.innerHTML = uiButton({
          label: `${label} · v${ref.version}`,
          role: 'ghost',
          size: 'sm',
          attrs: {
            'data-ontology-citation': ref.recordId,
            'data-ontology-module': ref.moduleId,
            'data-ontology-version': String(ref.version),
          },
        });
        frag.appendChild(template.content.cloneNode(true));
      }
      last = match.index + match[0].length;
    }
    if (last < node.nodeValue.length) frag.appendChild(document.createTextNode(node.nodeValue.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
}

// Build the mention-highlight portion of the textarea mirror. Escapes
// everything EXCEPT `@<token>` matches, which become accent-coloured spans.
function _buildMentionMirrorHtml(text) {
  if (!text) return '';
  const re = _buildMentionRe();
  let html = '';
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const beforeStart = last;
    const beforeEnd = m.index + m[1].length;
    if (beforeEnd > beforeStart) html += escapeHtml(text.slice(beforeStart, beforeEnd));
    html += `<span class="msg-mention">${escapeHtml(m[2])}</span>`;
    last = re.lastIndex;
  }
  if (last < text.length) html += escapeHtml(text.slice(last));
  return html;
}

// Build the legacy mirror HTML for tests / fallback callers. The active
// composer now uses real DOM chips in `_initMentionMirror` below; this helper
// stays tiny because some focused renderer tests still extract it.
function _buildMirrorHtml(text) {
  if (!text) return '';
  const base = (typeof _renderChatUseMirrorHtml === 'function')
    ? _renderChatUseMirrorHtml(text, _buildMentionMirrorHtml)
    : _buildMentionMirrorHtml(text);
  return text.endsWith('\n') ? base + '​' : base;
}

const _chatRichComposers = new Map();

function _chatRichInputId(inputOrId) {
  if (!inputOrId) return '';
  if (typeof inputOrId === 'string') return inputOrId;
  return inputOrId.id || inputOrId.dataset?.richInputId || '';
}

function getChatRichComposerEditor(inputOrId) {
  const id = _chatRichInputId(inputOrId);
  return id ? (_chatRichComposers.get(id)?.editor || null) : null;
}

function getChatRichComposerSelection(inputOrId) {
  const id = _chatRichInputId(inputOrId);
  const api = id ? _chatRichComposers.get(id) : null;
  if (!api) return null;
  api.syncTextareaSelectionFromEditor();
  return {
    start: api.input.selectionStart || 0,
    end: api.input.selectionEnd || api.input.selectionStart || 0,
  };
}

function focusChatRichComposer(inputOrId) {
  const id = _chatRichInputId(inputOrId);
  const api = id ? _chatRichComposers.get(id) : null;
  if (!api) return false;
  api.focus();
  return true;
}

function syncChatRichComposerFromTextarea(inputOrId, opts) {
  const id = _chatRichInputId(inputOrId);
  const api = id ? _chatRichComposers.get(id) : null;
  if (!api) return false;
  api.renderFromTextarea(opts);
  return true;
}

function syncChatRichComposerHeight(inputOrId, maxPx) {
  const id = _chatRichInputId(inputOrId);
  const api = id ? _chatRichComposers.get(id) : null;
  if (!api) return false;
  api.renderFromTextarea();
  api.autoGrow(maxPx);
  return true;
}

function insertChatUseTokenIntoComposer(inputOrId, selection) {
  const id = _chatRichInputId(inputOrId);
  const api = id ? _chatRichComposers.get(id) : null;
  if (!api) return false;
  return api.insertUse(selection);
}

function _chatRichSerializeNode(node, isRoot = true) {
  if (!node) return '';
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
  if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return '';
  if (node.nodeType === Node.ELEMENT_NODE) {
    const el = node;
    if (el.dataset?.chatUseChip === '1') return el.dataset.token || '';
    // 点名标记与技能/连接器 chip 同构：序列化回 `@名字 `，隐藏 textarea 里
    // 始终是纯文本，主进程的 mention 解析与气泡高亮不需要认识 chip。
    if (el.dataset?.chatMentionChip === '1') return el.dataset.token || '';
    // A "bogus" <br> is a display-only filler that renders the trailing empty
    // line contenteditable would otherwise collapse; it carries no value, so a
    // render→serialize round-trip must not turn it back into a newline.
    if (el.tagName === 'BR') return el.dataset?.chatBogus === '1' ? '' : '\n';
  }
  let out = '';
  node.childNodes.forEach((child) => { out += _chatRichSerializeNode(child, false); });
  // The DIV/P newline separates *sibling* blocks (e.g. browser line-wrapping
  // divs). It must not fire for the root editor itself, or every non-empty
  // value would gain a phantom trailing "\n" that (a) makes "abc" and "abc\n"
  // serialize identically and (b) can't be told apart from a real trailing
  // newline when we decide whether to render a filler line.
  if (!isRoot && node.nodeType === Node.ELEMENT_NODE && /^(DIV|P)$/i.test(node.tagName || '')) {
    if (out && !out.endsWith('\n')) out += '\n';
  }
  return out;
}

function _chatRichTextLength(node) {
  return _chatRichSerializeNode(node).length;
}

/** 正文点名标记 chip：绿色文字（样式与原型 `.cm-mention-text` 一致），
 *  绑定稳定身份（agent_id）；DOM 上是不可编辑整体节点，所以整块删除。
 *  chip 只承载标记本身；token 的尾随空白由 `_chatRichRenderValue` 作为兄弟文本
 *  节点补回——见那里的注释（相邻标记之间必须留下可编辑插入点）。 */
function _chatRichCreateMentionChip(token) {
  const chip = document.createElement('span');
  chip.className = 'chat-rich-mention-chip';
  chip.contentEditable = 'false';
  chip.dataset.chatMentionChip = '1';
  chip.dataset.agentId = String(token.id || '');
  chip.dataset.agentName = String(token.name || '');
  const base = String(token.text || `@${token.name || ''}`).replace(/\s+$/, '');
  chip.dataset.token = base;
  chip.setAttribute('role', 'img');
  chip.setAttribute('aria-label', base);
  chip.textContent = base;
  return chip;
}

/** 合并技能/连接器 chip 与点名标记两类 token，按位置排序且互不重叠。 */
function _chatRichSegmentTokens(src, target = 'conversation') {
  const text = String(src || '');
  const out = [];
  const useTokens = (typeof _findChatUseTokens === 'function') ? _findChatUseTokens(text) : [];
  for (const token of useTokens) {
    out.push({ kind: 'use', start: token.start, end: token.end, raw: token.raw, selection: token.selection });
  }
  const members = (typeof window !== 'undefined') ? window.composerMembers : null;
  const mentionTokens = (members && typeof members.mentionTokensForTarget === 'function')
    ? members.mentionTokensForTarget(target, text)
    : [];
  for (const token of mentionTokens) {
    out.push({
      kind: 'mention',
      start: token.start,
      end: token.end,
      id: token.id,
      name: token.name,
      text: text.slice(token.start, token.end),
    });
  }
  out.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  let cursor = -1;
  for (const token of out) {
    if (token.start < cursor) continue;
    merged.push(token);
    cursor = token.end;
  }
  return merged;
}

function _chatRichRangeLength(editor, container, offset) {
  try {
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.setEnd(container, offset);
    const len = _chatRichSerializeNode(range.cloneContents()).length;
    if (typeof range.detach === 'function') range.detach();
    return len;
  } catch (_) {
    return editor ? _chatRichSerializeNode(editor).length : 0;
  }
}

function _chatRichSelectionIndexes(editor) {
  const sel = window.getSelection ? window.getSelection() : null;
  if (!sel || sel.rangeCount < 1) return null;
  const range = sel.getRangeAt(0);
  if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return null;
  const start = _chatRichRangeLength(editor, range.startContainer, range.startOffset);
  const end = _chatRichRangeLength(editor, range.endContainer, range.endOffset);
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

function _chatRichFindPosition(root, index) {
  let left = Math.max(0, Number(index) || 0);
  const visit = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const len = (node.nodeValue || '').length;
      if (left <= len) return { type: 'text', node, offset: left };
      left -= len;
      return null;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node;
      if (el.dataset?.chatUseChip === '1' || el.dataset?.chatMentionChip === '1' || el.tagName === 'BR') {
        const len = _chatRichTextLength(el);
        if (left <= len) return left <= len / 2
          ? { type: 'before', node: el }
          : { type: 'after', node: el };
        left -= len;
        return null;
      }
    }
    for (const child of Array.from(node.childNodes || [])) {
      const found = visit(child);
      if (found) return found;
    }
    return null;
  };
  return visit(root) || { type: 'end', node: root };
}

function _chatRichApplyBoundary(range, boundary, which) {
  const fn = which === 'start' ? 'setStart' : 'setEnd';
  if (!boundary || boundary.type === 'end') {
    range[fn](boundary?.node || range.commonAncestorContainer, (boundary?.node || range.commonAncestorContainer).childNodes.length);
  } else if (boundary.type === 'text') {
    range[fn](boundary.node, boundary.offset);
  } else if (boundary.type === 'before') {
    which === 'start' ? range.setStartBefore(boundary.node) : range.setEndBefore(boundary.node);
  } else if (boundary.type === 'after') {
    which === 'start' ? range.setStartAfter(boundary.node) : range.setEndAfter(boundary.node);
  }
}

function _chatRichSetSelection(editor, start, end = start) {
  if (!editor || !window.getSelection) return;
  const range = document.createRange();
  const startPos = _chatRichFindPosition(editor, start);
  const endPos = _chatRichFindPosition(editor, end);
  _chatRichApplyBoundary(range, startPos, 'start');
  _chatRichApplyBoundary(range, endPos, 'end');
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function _chatRichLabelParts(selection) {
  try {
    if (typeof _chatUseLabelParts === 'function') return _chatUseLabelParts(selection);
  } catch (_) {}
  const name = selection?.name || selection?.id || '';
  const prefix = selection?.kind === 'connector' ? 'Connector: ' : 'Skill: ';
  return { name, prefix, label: `${prefix}${name}` };
}

function _chatRichCreateUseChip(selection, rawToken) {
  const chip = document.createElement('span');
  chip.className = `chat-use-inline-chip chat-rich-use-chip ${selection?.kind === 'connector' ? 'is-connector' : 'is-skill'}`;
  chip.contentEditable = 'false';
  chip.dataset.chatUseChip = '1';
  chip.dataset.kind = selection?.kind || '';
  chip.dataset.itemId = selection?.id || selection?.name || '';
  chip.dataset.name = selection?.name || selection?.id || '';
  chip.dataset.token = rawToken || '';
  const parts = _chatRichLabelParts(selection);
  chip.title = parts.label || '';
  chip.innerHTML = '';
  const prefixEl = document.createElement('span');
  prefixEl.className = 'chat-use-inline-prefix';
  prefixEl.textContent = parts.prefix || '';
  const nameEl = document.createElement('span');
  nameEl.className = 'chat-use-inline-name';
  nameEl.textContent = parts.name || '';
  chip.append(prefixEl, nameEl);
  return chip;
}

// contenteditable + `white-space: pre-wrap` collapses a trailing newline: a
// value ending in "\n" (or a lone "\n" just typed) renders no empty last line,
// so the caret can't sit on it and the box never grows/scrolls to reveal it.
// Browsers solve this with a filler <br>; we mirror that with a marked "bogus"
// <br> that serialization drops (see _chatRichSerializeNode). Keep exactly one,
// always at the very end, and only when the content actually ends in a newline.
function _chatRichHasAuthoredContent(node) {
  if (!node) return false;
  if (node.nodeType === Node.TEXT_NODE) return !!(node.nodeValue || '');
  if (node.nodeType === Node.ELEMENT_NODE
    && (node.dataset?.chatUseChip === '1' || node.dataset?.chatMentionChip === '1')) return true;
  return Array.from(node.childNodes || []).some((child) => _chatRichHasAuthoredContent(child));
}

function _chatRichEnsureTrailingBreak(editor) {
  if (!editor) return;
  const stale = editor.querySelector ? editor.querySelector('br[data-chat-bogus="1"]') : null;
  if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
  // Chromium represents an emptied contenteditable as <br> (and sometimes
  // <div><br></div>) so the caret still has a line box. That node is browser
  // chrome, not user input: serializing it as "\n" makes an emptied composer
  // one line taller and persists a phantom newline in the hidden textarea.
  // Real newlines in this editor are text nodes created by render/keydown/paste,
  // so they count as authored content and remain intact.
  if (!_chatRichHasAuthoredContent(editor)) {
    if (editor.childNodes?.length) editor.textContent = '';
    return;
  }
  if (_chatRichSerializeNode(editor).endsWith('\n')) {
    const br = document.createElement('br');
    br.dataset.chatBogus = '1';
    editor.appendChild(br);
  }
}

/** 输入后修复合法的点名分隔：标记后面必须紧跟空白（或换行/行尾）。
 *
 *  用户把插入点落在分隔空格**之前**再打字时（点两个标记中间很容易发生），文字会
 *  与标记粘连成 `@Codex中间`——mention 边界随即失效、成员被静默撤销；相邻标记之间
 *  也会失去可编辑插入点。这里在标记与紧随其后的非空白文本之间补一个空格，使两种
 *  插入位置都得到可用结果（`@Codex 中间`）。幂等；行尾与换行不需要补。 */
function _chatRichNormalizeMentionGaps(editor) {
  if (!editor || !editor.childNodes || !document.createTextNode) return;
  for (const node of Array.from(editor.childNodes)) {
    if (node.nodeType !== Node.ELEMENT_NODE || node.dataset?.chatMentionChip !== '1') continue;
    const next = _chatRichNextSibling(node);
    if (!next) continue;
    if (next.nodeType === Node.ELEMENT_NODE && (next.tagName === 'BR' || next.dataset?.chatMentionChip === '1')) {
      // 相邻标记之间没有分隔空白时补一个：它同时充当可编辑插入点。
      if (next.dataset?.chatMentionChip === '1') {
        editor.insertBefore(document.createTextNode(' '), next);
      }
      continue;
    }
    if (next.nodeType !== Node.TEXT_NODE) continue;
    if (/^\s/.test(next.nodeValue || '')) continue;
    editor.insertBefore(document.createTextNode(' '), next);
  }
}

/** Reconcile every non-IME native edit before serializing it. The display-only trailing filler can
 * become stale when the user types after a trailing newline or deletes that newline with Backspace;
 * leaving it in the DOM creates a phantom visual line even though serialization correctly drops it. */
function _chatRichHandleEditorInput(api, inputType = '') {
  if (!api || api.composing) return;
  api.ensureTrailingBreak();
  _chatRichNormalizeMentionGaps(api.editor);
  api.syncFromEditor(true, { inputType });
}

function _chatRichRenderValue(editor, value, target = 'conversation') {
  const src = String(value || '');
  editor.textContent = '';
  const tokens = _chatRichSegmentTokens(src, target);
  let last = 0;
  tokens.forEach((token) => {
    if (token.start > last) editor.appendChild(document.createTextNode(src.slice(last, token.start)));
    if (token.kind === 'mention') {
      editor.appendChild(_chatRichCreateMentionChip(token));
      // 标记的尾随空白必须留在 chip **外面**：chip 是 contenteditable=false 的
      // 整体节点，两个标记连续出现时（`@A @B`）若把分隔空格吞进 chip 内部，
      // 它们之间就没有任何可编辑插入点——用户点不到中间，也就无法在两个智能体
      // 之间补内容/再点名。分开渲染后视觉上有真实间隙，光标可落在空格文本节点
      // 里，序列化仍是 chip + 空白 = 原文，无损往返。
      const trailing = (/(\s+)$/.exec(String(token.text || '')) || ['', ''])[1];
      if (trailing) editor.appendChild(document.createTextNode(trailing));
    } else {
      editor.appendChild(_chatRichCreateUseChip(token.selection, token.raw));
    }
    last = token.end;
  });
  if (last < src.length) editor.appendChild(document.createTextNode(src.slice(last)));
  _chatRichEnsureTrailingBreak(editor);
}

/** 下一个兄弟节点。真 DOM 走 nextSibling；隔离 renderer harness 的极简 DOM 没有
 *  该属性，回退到 parentNode.childNodes 查表，保持同一语义。 */
function _chatRichNextSibling(node) {
  if (!node) return null;
  if (node.nextSibling) return node.nextSibling;
  const list = node.parentNode && node.parentNode.childNodes;
  if (!list) return null;
  const index = Array.prototype.indexOf.call(list, node);
  return index >= 0 ? (list[index + 1] || null) : null;
}

function _chatRichMentionSidecarFromDom(editor, target = 'conversation', inputType = '') {
  const out = [];
  const members = (typeof window !== 'undefined') ? window.composerMembers : null;
  const active = members && typeof members.mentionSidecarSnapshot === 'function'
    ? members.mentionSidecarSnapshot(target).map((token) => ({ ...token }))
    : [];
  let offset = 0;
  const visit = (node, isRoot = false) => {
    if (!node) return;
    if (node.nodeType === Node.TEXT_NODE) {
      offset += (node.nodeValue || '').length;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
    if (node.nodeType === Node.ELEMENT_NODE && node.dataset?.chatMentionChip === '1') {
      const base = String(node.dataset.token || '');
      const id = String(node.dataset.agentId || '');
      const name = String(node.dataset.agentName || '');
      // 渲染时标记的尾随空白是 chip 的兄弟文本节点；sidecar 的 text 必须仍然是
      // 「标记 + 分隔空白」的原文（insertMention 记录的就是这个形状），否则身份
      // 匹配失败、成员会被误撤销。只吸收紧邻的前导空白，offset 仍按 DOM 顺序推进。
      const next = _chatRichNextSibling(node);
      const gap = (next && next.nodeType === Node.TEXT_NODE)
        ? (/^(\s+)/.exec(next.nodeValue || '') || ['', ''])[1]
        : '';
      // Extra user-authored whitespace belongs to the surrounding text, not
      // the chooser's identity atom. Keep its already-authorized separator
      // when that exact prefix is still present; never authorize a new chip.
      const authorized = active.find((token) => token.id === id && token.name === name
        && token.text.trimEnd() === base);
      const separator = authorized ? authorized.text.slice(base.length) : gap;
      const text = base + (gap.startsWith(separator) ? separator : gap);
      out.push({ id, name, start: offset, end: offset + text.length, text });
      offset += base.length;
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE
      && (node.dataset?.chatUseChip === '1' || node.tagName === 'BR')) {
      offset += _chatRichSerializeNode(node, false).length;
      return;
    }
    Array.from(node.childNodes || []).forEach((child) => visit(child, false));
    if (!isRoot && node.nodeType === Node.ELEMENT_NODE && /^(DIV|P)$/i.test(node.tagName || '')) {
      offset += 1;
    }
  };
  visit(editor, true);
  const candidates = out.filter((token) => token.id && token.name && token.text);
  if (members && typeof members.syncMentionSidecarFromDom === 'function') {
    return members.syncMentionSidecarFromDom(target, candidates, { inputType });
  }
  // Compatibility fallback for isolated renderer harnesses: DOM attributes
  // remain non-authoritative and may only consume an already-active token.
  const consumed = new Set();
  return candidates.filter((candidate) => {
    const matchIndex = active.findIndex((token, index) => (
      !consumed.has(index)
      && token.id === candidate.id
      && token.name === candidate.name
      && token.text === candidate.text
    ));
    if (matchIndex < 0) return false;
    consumed.add(matchIndex);
    return true;
  });
}

function _chatRichInputTarget(inputId) {
  if (inputId === 'new-chat-input') return 'new-chat';
  if (inputId === 'auto-task-input') return 'auto';
  return 'conversation';
}

function _chatRichAutoGrowMax(inputId) {
  if (inputId === 'new-chat-input') return 260;
  if (inputId === 'auto-task-input') return 220;
  return 200;
}

function _chatRichRecipientChipId(inputId) {
  if (inputId === 'new-chat-input') return 'new-chat-recipient-chip';
  if (inputId === 'auto-task-input') return 'auto-recipient-chip';
  if (inputId === 'chat-input') return 'chat-recipient-chip';
  return '';
}

function _chatRichUploadPasteFiles(inputId, files) {
  if (!files || !files.length || typeof _chatAttachUpload !== 'function') return false;
  if (inputId === 'new-chat-input') {
    _chatAttachUpload(DRAFT_CID, files, 'paste');
    return true;
  }
  if (inputId === 'chat-input' && currentCid) {
    _chatAttachUpload(currentCid, files, 'paste');
    return true;
  }
  if (inputId === 'auto-task-input' && typeof window._autoUploadFilesFromComposer === 'function') {
    window._autoUploadFilesFromComposer(files, 'paste');
    return true;
  }
  return false;
}

function _chatRichInsertText(editor, text) {
  const sel = window.getSelection ? window.getSelection() : null;
  if (!sel || sel.rangeCount < 1 || !editor.contains(sel.anchorNode)) {
    editor.focus();
    _chatRichSetSelection(editor, _chatRichSerializeNode(editor).length);
  }
  const range = window.getSelection().getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(String(text || ''));
  range.insertNode(node);
  range.setStart(node, node.nodeValue.length);
  range.setEnd(node, node.nodeValue.length);
  const next = window.getSelection();
  next.removeAllRanges();
  next.addRange(range);
}

/** 编辑器重新聚焦时修复被浏览器丢弃的插入点。
 *
 *  多选成员列表的勾选会把焦点交给选择器搜索框（设计上不关闭列表），关闭弹窗后再把
 *  焦点还给编辑器。这一来一回 Chromium 不一定保留 contenteditable 内的选区：focus
 *  后 caret 落到开头，随后被 focus 监听同步回 textarea，用户看到光标"跳回最左边"
 *  ——刚插入的点名标记还在，插入点却没了。
 *
 *  `recorded` 由 focus 监听在**浏览器放置默认 caret 之前**记下（textarea 是插入点的
 *  权威镜像：insertMention、键盘与选区路径都会同步它）。只在「当前插入点无效
 *  （选区不在编辑器内，或落在 0）」且记录位置不在开头时恢复；用户在编辑器内的真实
 *  点击由 mousedown 标记排除，不会进入这个分支。 */
function _chatRichRestoreCaretOnFocus(api, recorded) {
  const textarea = api && api.input;
  const editor = api && api.editor;
  if (!textarea || !editor) return;
  const start = (recorded && typeof recorded.start === 'number')
    ? recorded.start
    : (typeof textarea.selectionStart === 'number' ? textarea.selectionStart : null);
  if (start === null) return;
  const end = (recorded && typeof recorded.end === 'number') ? recorded.end : start;
  if (start === 0 && end === 0) return;
  const current = _chatRichSelectionIndexes(editor);
  if (current && (current.start !== 0 || current.end !== 0)) return;
  _chatRichSetSelection(editor, start, end);
}

function _chatRichCreateApi(textarea, editor) {
  const nativeSetSelectionRange = typeof textarea.setSelectionRange === 'function'
    ? textarea.setSelectionRange.bind(textarea)
    : null;
  const nativeFocus = typeof textarea.focus === 'function' ? textarea.focus.bind(textarea) : null;
  const api = {
    input: textarea,
    editor,
    lastValue: null,
    pendingSelection: null,
    syncingFromEditor: false,
    // True between compositionstart/compositionend (IME). While composing we
    // must not rebuild the editor DOM or thrash its layout, or the in-flight
    // composition gets dropped and the user has to retype — hence the guards in
    // renderFromTextarea/the input listeners and a single reconcile on end.
    composing: false,
    focus() {
      editor.focus();
      const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : (textarea.value || '').length;
      const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
      _chatRichSetSelection(editor, start, end);
    },
    setTextareaSelection(start, end = start, opts = {}) {
      const next = { start, end: typeof end === 'number' ? end : start };
      if (nativeSetSelectionRange) {
        try { nativeSetSelectionRange(next.start, next.end); } catch (_) {}
      } else {
        textarea.selectionStart = next.start;
        textarea.selectionEnd = next.end;
      }
      if (!opts || opts.pending !== false) {
        this.pendingSelection = next;
      }
    },
    syncTextareaSelectionFromEditor() {
      const sel = _chatRichSelectionIndexes(editor);
      if (!sel) return;
      // This mirrors the browser-owned contenteditable caret into the hidden
      // textarea. It must not schedule a reverse editor selection update,
      // otherwise normal ArrowLeft/ArrowRight movement gets snapped back by
      // the next sync tick.
      this.setTextareaSelection(sel.start, sel.end, { pending: false });
    },
    renderFromTextarea(opts = {}) {
      // Rebuilding the contenteditable mid-composition drops the IME buffer;
      // compositionend runs one reconcile once the text has committed.
      if (this.composing) return;
      const value = String(textarea.value || '');
      const changed = value !== this.lastValue || !!opts.force;
      let shouldAutoGrow = !!(opts && opts.forceHeight);
      if (changed) {
        shouldAutoGrow = true;
        this.lastValue = value;
        const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : value.length;
        const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
        _chatRichRenderValue(editor, value, _chatRichInputTarget(textarea.id));
        if (document.activeElement === editor || this.pendingSelection) {
          const sel = this.pendingSelection || { start, end };
          _chatRichSetSelection(editor, sel.start, sel.end);
          this.pendingSelection = null;
        }
      } else if (this.pendingSelection && document.activeElement === editor) {
        _chatRichSetSelection(editor, this.pendingSelection.start, this.pendingSelection.end);
        this.pendingSelection = null;
      }
      if (shouldAutoGrow) this.autoGrow(_chatRichAutoGrowMax(textarea.id));
    },
    syncFromEditor(emit, opts = {}) {
      this.syncTextareaSelectionFromEditor();
      const value = _chatRichSerializeNode(editor);
      const members = window.composerMembers;
      const target = _chatRichInputTarget(textarea.id);
      const syncedByMembers = members && typeof members.syncMentionSidecarFromDom === 'function';
      const mentionSidecar = _chatRichMentionSidecarFromDom(
        editor,
        target,
        opts && typeof opts.inputType === 'string' ? opts.inputType : '',
      );
      if (!syncedByMembers && members && typeof members.setMentionSidecar === 'function') {
        members.setMentionSidecar(
          target,
          mentionSidecar,
        );
      }
      if (value === this.lastValue && !emit) return;
      this.lastValue = value;
      textarea.value = value;
      this.syncingFromEditor = true;
      if (emit) {
        try {
          const inputType = opts && typeof opts.inputType === 'string' ? opts.inputType : '';
          const event = inputType && typeof InputEvent === 'function'
            ? new InputEvent('input', { bubbles: true, inputType })
            : new Event('input', { bubbles: true });
          textarea.dispatchEvent(event);
        } catch (_) {}
      }
      this.syncingFromEditor = false;
      this.autoGrow(_chatRichAutoGrowMax(textarea.id));
    },
    autoGrow(maxPx) {
      const max = Number(maxPx) || _chatRichAutoGrowMax(textarea.id);
      editor.style.height = 'auto';
      const next = Math.min(editor.scrollHeight || 0, max);
      if (next > 0) editor.style.height = `${next}px`;
      const overflow = (editor.scrollHeight || 0) > max;
      editor.style.overflowY = overflow ? 'auto' : 'hidden';
      // Once the editor scrolls internally, growing/wrapping no longer keeps the
      // caret in view on its own (resetting height to 'auto' above also resets
      // scrollTop), so the newly typed line ends up clipped below the fold.
      if (overflow && document.activeElement === editor) this.scrollCaretIntoView();
    },
    // Keep the caret's line inside the scroll viewport. Range client rects are
    // empty exactly at a trailing <br> boundary (the just-created empty line),
    // so fall back to scrolling to the bottom when the caret is at content end.
    scrollCaretIntoView() {
      const sel = window.getSelection ? window.getSelection() : null;
      if (!sel || sel.rangeCount < 1) return;
      const range = sel.getRangeAt(0);
      if (!editor.contains(range.endContainer)) return;
      const editorRect = editor.getBoundingClientRect();
      const rects = range.getClientRects();
      let rect = rects && rects.length ? rects[rects.length - 1] : null;
      if (!rect || !rect.height) {
        const bounding = range.getBoundingClientRect();
        if (bounding && bounding.height) rect = bounding;
      }
      if (rect && rect.height) {
        if (rect.bottom > editorRect.bottom) editor.scrollTop += (rect.bottom - editorRect.bottom) + 2;
        else if (rect.top < editorRect.top) editor.scrollTop -= (editorRect.top - rect.top) + 2;
        return;
      }
      const idx = _chatRichSelectionIndexes(editor);
      if (idx && idx.end >= _chatRichSerializeNode(editor).length) editor.scrollTop = editor.scrollHeight;
    },
    ensureTrailingBreak() {
      _chatRichEnsureTrailingBreak(editor);
    },
    insertUse(selection) {
      if (typeof _chatUseTokenFor !== 'function') return false;
      const token = _chatUseTokenFor(selection);
      if (!token) return false;
      this.syncTextareaSelectionFromEditor();
      const value = String(textarea.value || '');
      const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : value.length;
      const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
      const before = value.slice(0, start);
      const after = value.slice(end);
      const leading = before && !/\s$/.test(before) ? ' ' : '';
      const trailing = after && /^\s/.test(after) ? '' : ' ';
      const replacement = `${leading}${token}${trailing}`;
      textarea.value = `${before}${replacement}${after}`;
      const caret = start + replacement.length;
      this.setTextareaSelection(caret, caret);
      this.lastValue = null;
      this.renderFromTextarea();
      try { textarea.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
      return true;
    },
  };

  textarea.addEventListener('input', () => {
    if (api.syncingFromEditor || api.composing) return;
    api.renderFromTextarea();
  });
  editor.addEventListener('input', (event) => {
    // Native IME keeps mutating the editor while composing; stay out of its way
    // and reconcile once on compositionend.
    _chatRichHandleEditorInput(api, event && typeof event.inputType === 'string' ? event.inputType : '');
  });
  editor.addEventListener('compositionstart', () => { api.composing = true; });
  editor.addEventListener('compositionend', () => {
    api.composing = false;
    // The committed text is now in the editor DOM; mirror it into the textarea
    // and recompute height/scroll exactly once. IME 提交也必须走分隔修复：
    // 中文输入落在标记与空格之间时同样会粘连，而这条路径不经过 input 监听。
    api.ensureTrailingBreak();
    _chatRichNormalizeMentionGaps(editor);
    api.syncFromEditor(true);
  });
  editor.addEventListener('focus', () => {
    api.renderFromTextarea();
    // 浏览器在 focus 事件**之后**才放置默认 caret（落在开头）：同步阶段的恢复会被它
    // 覆盖，若此刻就同步 textarea，还会把"假的开头"写成权威插入点——随后 api.focus()
    // 读到 0，光标就停在最左边（真机现象：选完 agent 光标跳回开头）。
    //
    // 因此分两步：先记下 focus 前的权威插入点，再把校正推迟到浏览器的默认 caret 就位
    // 之后（宏任务 + 帧各试一次，函数本身幂等：只在当前插入点无效时才恢复），最后才
    // 回写 textarea。程序化归还焦点（focusChatRichComposer）会在 focus 之后显式设置，
    // 这里只是兜底。
    const recorded = {
      start: typeof textarea.selectionStart === 'number' ? textarea.selectionStart : null,
      end: typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : null,
    };
    const settle = () => {
      if (document.activeElement !== editor) return;
      if (!api.pointerSelecting) _chatRichRestoreCaretOnFocus(api, recorded);
      api.syncTextareaSelectionFromEditor();
    };
    setTimeout(settle, 0);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(settle);
  });
  // 鼠标点进编辑器时由浏览器按点击位置定位，延后校正必须让位（否则会把用户刚点的
  // 插入点拉回上一次记录的位置）。
  editor.addEventListener('mousedown', () => { api.pointerSelecting = true; });
  editor.addEventListener('keyup', () => api.syncTextareaSelectionFromEditor());
  editor.addEventListener('mouseup', () => {
    api.pointerSelecting = false;
    api.syncTextareaSelectionFromEditor();
  });
  editor.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (cd?.files?.length && _chatRichUploadPasteFiles(textarea.id, cd.files)) {
      e.preventDefault();
      return;
    }
    // Never let contenteditable perform its native HTML paste. Foreign DOM
    // can carry forged mention-chip data attributes. We accept only inert
    // clipboard plain text; HTML-only/empty payloads insert nothing.
    e.preventDefault();
    const text = cd?.getData ? cd.getData('text/plain') : '';
    if (!text) return;
    _chatRichInsertText(editor, text);
    api.ensureTrailingBreak();
    _chatRichNormalizeMentionGaps(editor);
    api.syncFromEditor(true);
  });
  editor.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    api.syncTextareaSelectionFromEditor();
    if (e.key === 'Backspace' || e.key === 'Delete') {
      const direction = e.key === 'Delete' ? 'forward' : 'backward';
      if (typeof _deleteChatUseTokenAtCaret === 'function'
        && _deleteChatUseTokenAtCaret(textarea, direction)) {
        e.preventDefault();
        return;
      }
      // Mention chips are contenteditable=false atoms. Chromium must own their
      // Backspace/Delete default action so the node removal enters native undo
      // history; the following input event archives the active sidecar, and a
      // later historyUndo can restore that exact authorized atom. The legacy
      // textarea helper remains available to non-rich/programmatic callers.
    }
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && typeof _moveChatUseTokenCaret === 'function') {
      const direction = e.key === 'ArrowRight' ? 'forward' : 'backward';
      if (_moveChatUseTokenCaret(textarea, direction)) {
        e.preventDefault();
        api.pendingSelection = {
          start: textarea.selectionStart || 0,
          end: textarea.selectionEnd || textarea.selectionStart || 0,
        };
        api.renderFromTextarea();
        return;
      }
    }
    if (e.key !== 'Enter') return;
    if (textarea.id === 'auto-task-input') return;
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      e.preventDefault();
      _chatRichInsertText(editor, '\n');
      // A lone trailing "\n" renders no line; add the filler <br> before we
      // measure height so the new line shows and the caret scrolls into view.
      api.ensureTrailingBreak();
      api.syncFromEditor(true);
      return;
    }
    if (e.altKey) return;
    e.preventDefault();
    if (textarea.id === 'new-chat-input' && typeof handleNewChatSubmit === 'function') handleNewChatSubmit();
    else if (typeof handleChatSubmit === 'function') handleChatSubmit();
  });

  if (nativeFocus) {
    try {
      textarea.focus = function focus(options) {
        if (editor.isConnected) {
          api.focus();
          return;
        }
        nativeFocus(options);
      };
    } catch (_) {}
  }
  if (nativeSetSelectionRange) {
    try {
      textarea.setSelectionRange = function setSelectionRange(start, end, direction) {
        nativeSetSelectionRange(start, end, direction);
        api.pendingSelection = { start, end: typeof end === 'number' ? end : start };
        if (document.activeElement === editor) {
          _chatRichSetSelection(editor, api.pendingSelection.start, api.pendingSelection.end);
          api.pendingSelection = null;
        }
      };
    } catch (_) {}
  }
  return api;
}

// Replace the old transparent-textarea mirror with a real rich editor. The
// textarea remains the source-of-truth compatibility layer for send/draft/
// voice code; the visible caret and chip blocks now belong to contenteditable
// DOM, so browser selection can cross non-editable chips atomically.
function _initMentionMirror(textarea) {
  if (!textarea || textarea.dataset.mentionMirror === '1') return;
  if (!textarea.parentNode) return;
  textarea.dataset.mentionMirror = '1';

  const wrap = document.createElement('div');
  wrap.className = 'chat-input-rich-wrap';
  const editor = document.createElement('div');
  editor.className = 'chat-rich-editor';
  editor.contentEditable = 'true';
  editor.setAttribute('role', 'textbox');
  editor.setAttribute('aria-multiline', 'true');
  editor.dataset.richInputId = textarea.id || '';
  editor.dataset.placeholder = textarea.getAttribute('placeholder') || '';
  editor.setAttribute('aria-label', textarea.getAttribute('aria-label') || editor.dataset.placeholder);

  // Insert wrap in place of textarea, move textarea inside.
  textarea.parentNode.insertBefore(wrap, textarea);
  wrap.appendChild(editor);
  wrap.appendChild(textarea);
  textarea.classList.add('chat-rich-source');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.tabIndex = -1;

  let lastPlaceholder = '';
  const api = _chatRichCreateApi(textarea, editor);
  _chatRichComposers.set(textarea.id, api);
  const sync = () => {
    const placeholder = textarea.getAttribute('placeholder') || '';
    if (placeholder !== lastPlaceholder) {
      lastPlaceholder = placeholder;
      editor.dataset.placeholder = placeholder;
      editor.setAttribute('aria-label', textarea.getAttribute('aria-label') || placeholder);
    }
    api.renderFromTextarea();
  };
  window.addEventListener('i18n-change', () => {
    api.lastValue = null;
    sync();
  });
  const chipId = _chatRichRecipientChipId(textarea.id);
  if (chipId && typeof bindRecipientAnchor === 'function') {
    try { bindRecipientAnchor(chipId, textarea.id); } catch (_) {}
  }
  // 会话成员与正文标记联动（FR-002）：只有用户真实编辑草稿才可能取消成员；
  // 发送后的自动清空走 resetDraftTracking，不算手动删除标记。
  const memberTarget = _chatRichInputTarget(textarea.id);
  if (memberTarget !== 'auto') {
    textarea.addEventListener('input', () => {
      if (typeof _markA2AComposerChanged === 'function') {
        _markA2AComposerChanged(
          memberTarget,
          memberTarget === 'new-chat' ? DRAFT_CID : currentCid,
        );
      }
    });
  }
  if (memberTarget !== 'auto' && window.composerMembers) {
    const members = window.composerMembers;
    members.seedDraftTracking(memberTarget, textarea.value);
    textarea.addEventListener('input', (event) => {
      members.syncFromDraft(memberTarget, textarea.value, {
        inputType: event && typeof event.inputType === 'string' ? event.inputType : '',
      });
    });
  }
  // Programmatic value changes (send-clears the input, agent-picker
  // inserts `@<name>`, draft restore on conv switch) don't fire `input`
  // natively. Most call sites dispatch one explicitly, but a 100ms
  // safety poll catches any we missed without per-callsite plumbing.
  // String-compare cost is negligible; we only do real work when the
  // value actually drifted from the last paint.
  setInterval(sync, 100);
  sync();
}

// Set up rich composers for the chat panels that participate in the group-
// chat `@` semantics. Other chat panels (skill-edit, agent-edit) don't route
// via the bus's mention parser, so they keep the plain textarea.
function _initAllMentionMirrors() {
  const chatInput = document.getElementById('chat-input');
  if (chatInput) _initMentionMirror(chatInput);
  const newChatInput = document.getElementById('new-chat-input');
  if (newChatInput) _initMentionMirror(newChatInput);
  const autoTaskInput = document.getElementById('auto-task-input');
  if (autoTaskInput) _initMentionMirror(autoTaskInput);
}

const CHAT_INPUT_RESERVE_FALLBACK = 140;
let _chatInputReserveLast = 0;
let _chatInputReserveObserver = null;
function _updateChatInputReserve() {
  const pane = document.querySelector('#panel-conversation .chat-main-pane')
    || document.querySelector('#panel-conversation .chat-container');
  const wrap = document.querySelector('#panel-conversation .chat-input-wrapper');
  if (!pane || !wrap) return;
  const measured = Math.ceil(wrap.offsetHeight || 0);
  const reserve = Math.max(CHAT_INPUT_RESERVE_FALLBACK, measured);
  if (reserve === _chatInputReserveLast) return;
  _chatInputReserveLast = reserve;
  pane.style.setProperty('--chat-input-reserve', `${reserve}px`);

  const history = document.getElementById('chat-history');
  requestAnimationFrame(() => {
    if (!history || !history.isConnected) return;
    if (history._stickyEnabled === true && !history._scrollPinActive) _stickBottomIfPinned(history);
  });
}

function _initChatInputReserveObserver() {
  const wrap = document.querySelector('#panel-conversation .chat-input-wrapper');
  if (!wrap || wrap.dataset.reserveObserver === '1') return;
  wrap.dataset.reserveObserver = '1';
  _updateChatInputReserve();
  if (typeof ResizeObserver === 'function') {
    _chatInputReserveObserver = new ResizeObserver(() => _updateChatInputReserve());
    _chatInputReserveObserver.observe(wrap);
  }
  window.addEventListener('resize', _updateChatInputReserve);
}

if (typeof window !== 'undefined') {
  document.addEventListener('click', (e) => {
    if (!_agentStatusPopover || _agentStatusPopover.hidden) return;
    const target = e.target;
    if (_agentStatusPopover.contains(target)) return;
    if (target && target.closest && target.closest('#chat-agent-status-btn')) return;
    _closeAgentStatusPopover();
  }, true);
  window.addEventListener('resize', () => {
    if (_agentStatusPopover && !_agentStatusPopover.hidden) _closeAgentStatusPopover();
  });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      _initAllMentionMirrors();
      _initChatInputReserveObserver();
      _initSessionImportEvents();
    }, { once: true });
  } else {
    _initAllMentionMirrors();
    _initChatInputReserveObserver();
    _initSessionImportEvents();
  }
}

// ── B+ fast import: background extraction events ──────────────────────────
// `sessionImport.events` fires when a background extraction finishes. We
// swap the "正在提炼" placeholder welcome panel for the real carry details
// (and toast the user) — the user opened the conversation while extraction
// was still running, so the assets arrive after the welcome reply.
let _sessionImportEventsBound = false;
let _sessionImportEventsHandle = null;

function _initSessionImportEvents() {
  if (_sessionImportEventsBound) return;
  _sessionImportEventsBound = true;
  if (!window.cogseed || typeof window.cogseed.stream !== 'function') return;
  try {
    _sessionImportEventsHandle = window.cogseed.stream('sessionImport.events', {}, (ev) => {
      const event = ev && ev.event ? ev.event : ev;
      if (!event || !event.cid) return;
      if (event.type === 'extraction_done') _handleExtractionDone(event);
      else if (event.type === 'extraction_failed') _handleExtractionFailed(event);
    });
    if (_sessionImportEventsHandle && typeof _sessionImportEventsHandle.catch === 'function') {
      _sessionImportEventsHandle.catch(() => { /* 流断开静默，下次启动重连 */ });
    }
  } catch (_) { /* 无事件通道时静默降级（导入仍正常，只是不实时提示） */ }
}

function _handleExtractionDone(event) {
  const { cid, welcome, cognitions } = event;
  if (cid === currentCid) _upgradeWelcomePanel(cid, welcome);
  // 提炼完成 → 刷新右侧「运行上下文」：四类资产段的「正在提炼」状态结束，
  // 计数随最新资产更新（候选确认后进入正式资产才会变化，刷新保持数据新鲜）。
  if (cid === currentCid && window.ConversationInfo && typeof window.ConversationInfo.refresh === 'function') {
    try { window.ConversationInfo.refresh(cid, { silent: true }); } catch (_) {}
  }
  if (typeof uiToast === 'function') {
    const total = cognitions
      ? (cognitions.personal || 0) + (cognitions.fact || 0) + (cognitions.rule || 0) + (cognitions.template || 0) + (cognitions.skill_method || 0)
      : 0;
    const msg = total > 0
      ? t('chat.welcome_extraction_done_with_count', '导入会话已完成提炼：{count} 条认知候选可到认知沉淀确认', { count: total })
      : t('chat.welcome_extraction_done', '导入会话已完成提炼，可查看携带明细');
    uiToast(msg, { variant: 'success', timeoutMs: 5000 });
  }
}

function _handleExtractionFailed(event) {
  const { cid } = event;
  if (cid === currentCid) {
    const panel = document.querySelector(`.chat-message[data-cid="${cid}"] .welcome-carry.is-pending`);
    if (panel) {
      panel.classList.remove('is-pending');
      const badge = panel.querySelector('.welcome-carry-pending-badge');
      if (badge) badge.textContent = t('chat.welcome_extraction_failed', '提炼失败');
    }
    // 失败同样结束「正在提炼」状态：刷新四类资产段。
    if (window.ConversationInfo && typeof window.ConversationInfo.refresh === 'function') {
      try { window.ConversationInfo.refresh(cid, { silent: true }); } catch (_) {}
    }
  }
  if (typeof uiToast === 'function') {
    uiToast(t('chat.welcome_extraction_failed_toast', '导入会话提炼失败，可稍后在设置中检查模型配置'), { variant: 'warning', timeoutMs: 5000 });
  }
}

/** 提炼完成：用事件携带的 welcome 数据替换「正在提炼」占位面板。 */
function _upgradeWelcomePanel(cid, welcome) {
  const panel = document.querySelector(`.chat-message[data-cid="${cid}"] .welcome-carry.is-pending`);
  if (!panel || !welcome) return;
  const carry = Array.isArray(welcome.carry) ? welcome.carry : [];
  const resumeJson = JSON.stringify({
    restatement: welcome.restatement || '',
    carry,
    boundary: welcome.boundary || '',
    plan: Array.isArray(welcome.plan) ? welcome.plan : [],
    summary: welcome.summary || '',
    currentRequest: welcome.currentRequest || '',
  });
  panel.outerHTML = _renderWelcomeCarryHtml(carry, resumeJson);
}

// ─── Recipient chip — per-cid for conversations, ephemeral for new-chat ──
// Each persisted conversation remembers its own last-picked recipient (so
// switching between conversations restores their distinct contexts) and
// stays sticky on view-enter — the only thing that overrides it is the
// auto-switch to a live interactive agent (see `_evaluateAutoRecipient`).
// The new-chat (commander landing) resets to commander only when its input
// box is empty; otherwise the user's in-progress draft keeps its target.
const _COMMANDER = { kind: 'commander', id: '', name: '' };
const _RECIPIENT_LS_KEY = 'chat.recipientByCid';
let _recipientByCid = {};       // { [cid]: {kind,id,name} } — agents only; commander = absence
let _newChatRecipient = { ..._COMMANDER }; // ephemeral, reset on view-enter
let _pendingNewChatRecipient = null;        // captured at send time, transferred to new cid
let _projectChatRecipient = { ..._COMMANDER }; // ephemeral recipient for project detail composer
const _autoRecipientByCid = new Map(); // cid → transient agent recipient while plan waits on user input

// ─── Unified execution entry: per-task execution overrides ───
// A task-level override captures what the user picked for THIS conversation
// in the execution-config chip (model / reasoning effort). It layers on top
// of the recipient's own defaults (agent.json default_model/default_thinking
// for agents, global entry rank-1 + global thinking preference otherwise)
// and never writes back to those defaults — switching conversations or
// agents leaves them untouched. Persisted per-cid like the recipient map.
const _EXEC_OVERRIDE_LS_KEY = 'chat.execOverrideByCid';
let _execOverrideByCid = {};     // { [cid]: {provider?, model?, modelLabel?, effort?} }
let _newChatExecOverride = null; // ephemeral, transferred to the new cid at send
let _projectExecOverride = null;

function _loadExecOverrideMap() {
  try {
    const raw = localStorage.getItem(_EXEC_OVERRIDE_LS_KEY);
    if (!raw) return;
    const v = JSON.parse(raw);
    if (v && typeof v === 'object') _execOverrideByCid = v;
  } catch (_) { /* corrupt entry — start fresh */ }
}
_loadExecOverrideMap();

function _saveExecOverrideMap() {
  try { localStorage.setItem(_EXEC_OVERRIDE_LS_KEY, JSON.stringify(_execOverrideByCid)); } catch (_) {}
}

/** Normalise an override patch: keep only usable fields, drop empties. */
function _normExecOverride(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  if (raw.provider && typeof raw.provider === 'string' && raw.model && typeof raw.model === 'string') {
    out.provider = raw.provider;
    out.model = raw.model;
    if (typeof raw.modelLabel === 'string' && raw.modelLabel) out.modelLabel = raw.modelLabel;
  } else if (raw.model && typeof raw.model === 'string') {
    // CLI-agent override shape: bare model id handed to the external CLI.
    out.model = raw.model;
    if (typeof raw.modelLabel === 'string' && raw.modelLabel) out.modelLabel = raw.modelLabel;
  }
  if (raw.effort === 'off' || raw.effort === 'low' || raw.effort === 'high') {
    out.effort = raw.effort;
  }
  return Object.keys(out).length ? out : null;
}

function _activeExecOverride(target) {
  if (target === 'new-chat') return _newChatExecOverride;
  if (target === 'project') return _projectExecOverride;
  if (currentCid) return _execOverrideByCid[currentCid] || null;
  return null;
}

/** Read the CURRENT override (no snapshot variant) — for the config chip UI. */
function getExecOverride(target) {
  const ov = _activeExecOverride(target || 'conversation');
  return ov ? { ...ov } : null;
}

/** Write / merge the task-level override. `patch === null` clears it. */
function setExecOverride(target, patch) {
  const tg = target || 'conversation';
  window.composerDraftState?.changed(tg);
  if (patch === null || patch === undefined) {
    if (tg === 'new-chat') _newChatExecOverride = null;
    else if (tg === 'project') _projectExecOverride = null;
    else if (currentCid) {
      delete _execOverrideByCid[currentCid];
      _saveExecOverrideMap();
    }
    if (typeof window !== 'undefined' && typeof window.refreshExecConfigChip === 'function') window.refreshExecConfigChip();
    return;
  }
  const base = _activeExecOverride(tg) || {};
  const next = _normExecOverride({ ...base, ...patch });
  if (tg === 'new-chat') _newChatExecOverride = next;
  else if (tg === 'project') _projectExecOverride = next;
  else if (currentCid) {
    if (next) _execOverrideByCid[currentCid] = next;
    else delete _execOverrideByCid[currentCid];
    _saveExecOverrideMap();
  }
  if (typeof window !== 'undefined' && typeof window.refreshExecConfigChip === 'function') window.refreshExecConfigChip();
}

/** Build the `execution_config` send payload for a target. Returns undefined
 *  when nothing is overridden (turn falls back to agent/global defaults).
 *  - recipient kind 'model' (API-connection pick): always sends the chosen
 *    provider+model — that IS the execution target.
 *  - otherwise: only fields present in the task-level override travel. */
function _executionConfigForSend(target, snapshot) {
  const snap = snapshot || _activeRecipient(target);
  const ov = _activeExecOverride(target) || {};
  if (snap && snap.kind === 'model' && snap.provider && snap.model) {
    return {
      provider: snap.provider,
      model: snap.model,
      ...(ov.effort ? { effort: ov.effort } : {}),
    };
  }
  const cfg = {};
  // 外接智能体执行控制：模型随 execution_config 通用下发——网关按「模型
  // 参数模板」（预设或 P3394_AGENT_MODEL_ARGS 自定义声明）消费，无通道的
  // CLI 安全忽略（跟随自身默认），所以这里不设白名单。effort 同理
  // （P3394_AGENT_EFFORT_ARGS 自定义声明；网关无模板即忽略信封字段）。
  const recipientAgent = snap && snap.kind === 'agent' && snap.id
    ? (() => {
      const list = (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) ? _agentsCache : [];
      return list.find((x) => x && x.agent_id === snap.id) || null;
    })()
    : null;
  const isCliAgentRecipient = !!(recipientAgent && recipientAgent.runtime
    && (recipientAgent.runtime.kind === 'cli' || recipientAgent.runtime.kind === 'p3394-gateway'));
  const cliExec = (typeof window !== 'undefined' && window.cliExecControl && isCliAgentRecipient && recipientAgent.runtime)
    ? window.cliExecControl.effortControllableFor(recipientAgent.runtime.cli) : null;
  if (ov.provider && ov.model) { cfg.provider = ov.provider; cfg.model = ov.model; }
  else if (ov.model) { cfg.model = ov.model; }
  // effort：CLI 智能体按网关协商（effort_controllable，自建智能体经
  // P3394_AGENT_EFFORT_ARGS 声明即 true）下发；未协商走兜底表（未知 CLI
  // 乐观放开）。网关无模板时信封字段安全忽略——与 model 同一模式。
  if (ov.effort && (!isCliAgentRecipient || cliExec)) cfg.effort = ov.effort;
  return Object.keys(cfg).length ? cfg : undefined;
}
// The conversation "floor": server-authoritative `StateFile.active_recipient`,
// mirrored here from every `state_changed` event. The commander sets it via
// `hand_off_to` (model-decided); the agent's `<handback />`, the user's
// `@commander`, or the picker's return-to-commander reset it. This is the SINGLE
// source of truth for "who the user is talking to" — `_evaluateAutoRecipient`
// derives the composer target from it instead of guessing client-side.
const _serverFloorByCid = new Map();   // cid → agent id ('' / absent ⇒ commander)
// A manual draft choice is not an execution grant. Keep it over stale floor
// snapshots until this exact choice was accepted and the host floor catches up.
const _recipientDraftPicks = new Map();
let _recipientDraftAccount = null;
function _recipientDraftPick(cid) {
  const uid = typeof currentUserId === 'string' ? currentUserId : '';
  if (_recipientDraftAccount !== uid) { _recipientDraftPicks.clear(); _recipientDraftAccount = uid; }
  return _recipientDraftPicks.get(cid);
}
function _rememberRecipientDraftPick(cid, recipient) {
  _recipientDraftPick(cid);
  _recipientDraftPicks.set(cid, { recipient: { ...recipient }, accepted: false });
}
// One-shot: the user picked "commander" in the composer while an agent held the
// floor. The next send injects `@commander` (the server parses it and resets the
// floor); the auto-target evaluation respects this until the reset is confirmed.
const _pendingFloorResetByCid = new Set();

function _loadRecipientMap() {
  try {
    const raw = localStorage.getItem(_RECIPIENT_LS_KEY);
    if (!raw) return;
    const v = JSON.parse(raw);
    if (v && typeof v === 'object') _recipientByCid = v;
  } catch (_) { /* corrupt entry — start fresh */ }
}
_loadRecipientMap();

function _saveRecipientMap() {
  try { localStorage.setItem(_RECIPIENT_LS_KEY, JSON.stringify(_recipientByCid)); } catch (_) {}
}

// Quote-reply state (per-cid, in-memory). Declared early so the
// DOMContentLoaded init branch below — which may invoke _renderQuotePreview
// synchronously when the document is already loaded — doesn't hit a TDZ on
// the binding. The helper functions live further down with the rest of the
// quote infrastructure (_addQuote / _getQuotes / _clearQuotes / _renderQuotePreview).
const _quotesByCid = new Map();   // cid → Array<{ fromActor, fromName, msgId, text, produced[] }>

function _normRecipient(next) {
  if (!next) return null;
  if (next.kind === 'commander') return { ..._COMMANDER };
  if (next.kind === 'model') {
    // Unified execution entry: an API-connection model picked as the
    // execution target. provider+model identify it; name is the display
    // label (model name); providerLabel powers tooltips.
    const provider = String(next.provider || '').trim();
    const model = String(next.model || '').trim();
    if (!provider || !model) return null;
    return {
      kind: 'model',
      id: `${provider}/${model}`,
      provider,
      model,
      name: String(next.name || model),
      ...(next.providerLabel ? { providerLabel: String(next.providerLabel) } : {}),
    };
  }
  if (next.kind !== 'agent') return null;
  const origin = next.origin === 'cli_fallback' || next.origin === 'active_floor'
    ? next.origin
    : undefined;
  return {
    kind: 'agent',
    id: String(next.id || ''),
    name: String(next.name || next.id || ''),
    ...(origin ? { origin } : {}),
  };
}

function _activeRecipient(target) {
  if (target === 'new-chat') return _newChatRecipient;
  if (target === 'project') return _projectChatRecipient;
  if (currentCid && _autoRecipientByCid.has(currentCid)) return _autoRecipientByCid.get(currentCid);
  if (currentCid && _recipientByCid[currentCid]) return _recipientByCid[currentCid];
  return _COMMANDER;
}

function getChatRecipient(target) { return { ..._activeRecipient(target) }; }

function _projectIdForConversation(cid) {
  if (!cid || !Array.isArray(conversations)) return '';
  const conv = conversations.find((c) => c && c.conversation_id === cid);
  return (conv && conv.project_id) || '';
}

function _onRecipientChanged(_target, options = {}) {
  if (_target === 'new-chat' && _newTaskDraftRestoring) return;
  if (typeof _markA2AComposerChanged === 'function') {
    _markA2AComposerChanged(
      _target,
      _target === 'new-chat' ? DRAFT_CID : currentCid,
    );
  }
  // Unified execution entry: the exec-config chip resolves its display from
  // the active recipient (agent defaults / API model pick), so it must
  // re-render on every recipient change.
  try {
    window.dispatchEvent(new CustomEvent('cogseed:recipient-changed', { detail: { target: _target, restoreTaskDraft: options.restoreTaskDraft === true, recipientIdentityChanged: options.recipientIdentityChanged } }));
  } catch (_) { /* non-DOM context */ }
}

/** When the active project's bindings change (commander chip → switch
 *  project, or project rename/binding edit while a chat is open), the
 *  current recipient may no longer be a valid agent for the new scope.
 *  Reset to commander silently — the user will see the chip flip on next
 *  render. No-op for `commander` recipients and for orphan contexts (pid empty). */
function setChatRecipient(target, next, _opts = {}) {
  const r = _normRecipient(next);
  if (!r) return;
  const priorDraftRecipient = _activeRecipient(target);
  const recipientIdentityChanged = ['kind','id','provider','model','origin'].some(field => priorDraftRecipient?.[field] !== r[field]);
  if (target === 'conversation' && currentCid && _opts.auto !== true
    && ['kind','id','provider','model'].some(field => priorDraftRecipient?.[field] !== r[field])) {
    _rememberRecipientDraftPick(currentCid, r);
  }
  // 任务级执行配置跟随「当前选中的接收者」：换执行者（含切回指挥官）即清空
  // 旧的临时覆盖，否则「给上一个目标调的模型/强度」会被新目标继承——验收中
  // 「选中 ClaudeCode 却显示 deepseek」就是这条泄漏。三个 target 统一处理，
  // auto（楼层驱动）切换不动用户的手动配置。
  if (_opts.auto !== true) {
    const prev = _activeRecipient(target);
    const targetChanged = !prev
      || prev.kind !== r.kind
      || (r.kind === 'agent' ? prev.id !== r.id : true);
    if (targetChanged) setExecOverride(target, null);
  }
  if (target === 'new-chat') {
    _newChatRecipient = r;
  } else if (target === 'project') {
    _projectChatRecipient = r;
  } else if (currentCid) {
    if (_opts.auto === true) {
      if (r.kind === 'agent') _autoRecipientByCid.set(currentCid, { ...r, origin: 'active_floor' });
      else _autoRecipientByCid.delete(currentCid);
    } else {
      _autoRecipientByCid.delete(currentCid);
      if (r.kind === 'commander') {
        delete _recipientByCid[currentCid];
        // Returning to the commander while an agent holds the floor: arm a
        // one-shot `@commander` on the next send so the server resets the floor
        // (the model-owned floor can only be moved by a routed message).
        if (_serverFloorByCid.get(currentCid)) _pendingFloorResetByCid.add(currentCid);
      } else if (r.kind === 'model') {
        // Unified execution entry: an API-connection model executes on the
        // commander path (no agent actor). Like an explicit return-to-
        // commander, arm the one-shot floor reset so the message isn't
        // hijacked by whichever agent currently holds the floor.
        _recipientByCid[currentCid] = r;
        if (_serverFloorByCid.get(currentCid)) _pendingFloorResetByCid.add(currentCid);
      } else {
        _recipientByCid[currentCid] = r;
        _pendingFloorResetByCid.delete(currentCid);
      }
      _saveRecipientMap();
    }
  }
  _renderRecipientChip(target);
  _onRecipientChanged(target, { recipientIdentityChanged });
}

// Called by the new-chat send path *after* the new conv id is known so the
// freshly-created conversation inherits the recipient the user picked on
// the landing page (otherwise the chip would snap back to commander as
// soon as the conversation panel takes over).
function _transferNewChatRecipientTo(cid) {
  if (!cid) { _pendingNewChatRecipient = null; return; }
  // Preparation ends when the draft is adopted by a persisted conversation.
  _newTaskDraftPreparedOwner = null;
  // 降级标记也要一并转移：new-chat 发送时 CLI fallback 是 applied 到 DRAFT_CID
  // （main_chat）的，而新会话 cid 不同，controller 守卫 `_cliFallbackApplied === id`
  // 会失配 → 又弹「配置 API」。把降级标记和 recipient 一起迁到新 cid。
  if (_cliFallbackApplied === DRAFT_CID) {
    _cliFallbackApplied = cid;
    if (!_recipientByCid[cid] && _recipientByCid[DRAFT_CID]) {
      _recipientByCid[cid] = _recipientByCid[DRAFT_CID];
      _saveRecipientMap();
    }
  }
  if (!_pendingNewChatRecipient) { _pendingNewChatRecipient = null; return; }
  const r = _pendingNewChatRecipient;
  _pendingNewChatRecipient = null;
  if (r.kind === 'agent' || r.kind === 'model') {
    _recipientByCid[cid] = r;
    _rememberRecipientDraftPick(cid, r);
    _saveRecipientMap();
  }
  // The task-level execution override picked on the landing page follows the
  // message into the new conversation (unified execution entry).
  if (_newChatExecOverride) {
    _execOverrideByCid[cid] = _newChatExecOverride;
    _saveExecOverrideMap();
    _newChatExecOverride = null;
  }
}

/** `A +2` 摘要里的 `+N`：一位成员时不渲染（FR-003），零位时移除残留。 */
function _renderRecipientMoreBadge(chipHost, extra) {
  if (!chipHost) return;
  const badge = chipHost.querySelector('.chat-recipient-more');
  if (!extra) {
    if (badge) badge.remove();
    return;
  }
  const el = badge || document.createElement('span');
  el.className = 'chat-recipient-more';
  el.textContent = `+${extra}`;
  if (!badge) chipHost.appendChild(el);
}

/** 成员名单变化 → 回写单接收者语义，并重绘入口摘要。
 *  1 位 agent 成员＝该成员（沿用既有单接收者路由）；2 位以上＝commander 按
 *  分工编排（FR-017：选择顺序不代表执行顺序，独立工作可并行）。
 *  已绑定/明确准备的主助手以及默认助手独立于协作者选择；旧群聊沿用原路由。 */
function _syncRecipientFromMembers(target) {
  if (target === 'new-chat' && _newTaskDraftRestoring) return;
  const cm = window.composerMembers;
  if (!cm || typeof cm.getMembers !== 'function') return;
  const tg = target === 'new-chat' ? 'new-chat' : 'conversation';
  const storedOwner = tg === 'conversation' && typeof conversations !== 'undefined'
    ? conversations.find(row => row.conversation_id === currentCid)?.personal_bot_agent_id : null;
  const binding = tg === 'conversation' && (window.getPersonalBotConversationBinding?.(currentCid)
    || (storedOwner ? { agentId: storedOwner } : null));
  if (binding?.agentId) {
    // Collaborators are next-turn participants, never a replacement for the
    // persisted owner. Keep the original form/worker continuation paths intact.
    const recipient = getChatRecipient(tg);
    if (recipient.kind !== 'agent' || recipient.id !== binding.agentId) {
      setChatRecipient(tg, { kind: 'agent', id: binding.agentId, name: binding.bot?.name || binding.agentId });
    }
    _renderRecipientChip(tg);
    return;
  }
  const members = cm.getMembers(tg);
  const preparedOwner = tg === 'new-chat'
    && _newTaskDraftPreparedOwner?.userId === currentUserId
    && _newTaskDraftPreparedOwner.id === getChatRecipient(tg).id
    && !!window.getNewTaskAssistant?.();
  if (preparedOwner || window.getDefaultAssistantForTarget?.(tg)) {
    // Members are collaborators, not an implicit owner picker. Explicit
    // assistant navigation still switches and restores its own draft context.
    _renderRecipientChip(tg);
    return;
  }
  if (members.length === 1 && members[0].kind === 'agent') {
    setChatRecipient(tg, { kind: 'agent', id: members[0].id, name: members[0].name });
  } else if (!preparedOwner) {
    // Keep the mounted native draft's owner/key, space and execution override.
    // Member/mention payloads still control dispatch on the first user send.
    setChatRecipient(tg, { kind: 'commander' });
  }
  _renderRecipientChip(tg);
}

if (typeof window !== 'undefined') {
  // 会话成员只在**下一次提交**生效：取消/新增成员不改变已提交运行（PRD FR-014
  // 「提交冻结当次成员与配置，后续修改不改变已提交运行」；验收报告 MA-02）。
  // 这里只同步底部入口的接收者显示。停止当前工作走显式停止入口（FR-020），
  // 不再由成员编辑联动触发——否则「编辑下一条消息」会被误当成「停止当前工作」。
  window.addEventListener('composer-members-change', (event) => {
    const detail = event && event.detail ? event.detail : {};
    _syncRecipientFromMembers(detail.target);
  });
  window.addEventListener('cogseed:view-changed', () => {
    _markA2ASurfaceChanged();
  });
}

function _renderRecipientChip(target) {
  const targets = target ? [target] : ['conversation', 'new-chat'];
  for (const tg of targets) {
    const id = tg === 'new-chat' ? 'new-chat-recipient-name' : 'chat-recipient-name';
    const nameEl = document.getElementById(id);
    if (!nameEl) continue;
    // Stale tooltips from a previous model-recipient render must not linger
    // on agent/commander renders — reset first, model branch re-sets it.
    nameEl.closest('.chat-recipient-chip')?.removeAttribute('title');
    const chipHost = nameEl.closest('.chat-recipient-chip');
    const storedOwner = tg === 'conversation' && typeof conversations !== 'undefined'
      ? conversations.find(row => row.conversation_id === currentCid)?.personal_bot_agent_id : null;
    const binding = tg === 'conversation' && (window.getPersonalBotConversationBinding?.(currentCid)
      || (storedOwner ? { agentId: storedOwner } : null));
    const defaultOwner = window.getDefaultAssistantForTarget?.(tg);
    if (binding?.agentId || defaultOwner) {
      const memberList = window.composerMembers?.getMembers(tg) || [];
      const ownerId = binding?.agentId || defaultOwner.id;
      const ownerName = binding?.bot?.name || defaultOwner?.name || ownerId;
      const collaborators = memberList.filter(member => member.id !== ownerId && member.kind !== 'commander');
      nameEl.textContent = ownerName;
      nameEl.removeAttribute('data-i18n');
      _renderRecipientMoreBadge(chipHost, collaborators.length);
      if (chipHost) {
        chipHost.removeAttribute('data-i18n-title');
        chipHost.title = t('composer.members.entry_title', {
          names: [ownerName, ...collaborators.map(member => member.name)].join('、'), n: collaborators.length + 1,
        });
      }
      continue;
    }
    // 会话成员名单优先：底部入口显示首位成员 + 其余人数（FR-002/FR-008）。
    // 名单为空时保留原有单接收者渲染（默认由 CogSeed 接收）。
    const memberList = (window.composerMembers && tg !== 'auto')
      ? window.composerMembers.getMembers(tg)
      : [];
    if (memberList.length) {
      // Resolve display copies only; stored member identities/config stay intact.
      const recipient = tg === 'new-chat' && typeof _newTaskDraftUserId !== 'undefined'
        && typeof currentUserId === 'string' && _newTaskDraftUserId === currentUserId
        ? _activeRecipient(tg) : null;
      const displayMembers = tg === 'new-chat' ? memberList.map(member => {
        if (member.kind !== 'agent') return member;
        const registered = typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)
          ? _agentsCache.find(agent => agent && agent.agent_id === member.id) : null;
        const name = registered?.name || (recipient?.kind === 'agent' && recipient.id === member.id
          && recipient.name !== recipient.id ? recipient.name : '');
        return name ? { ...member, name } : member;
      }) : memberList;
      const summary = window.composerMembers.memberSummary(displayMembers);
      nameEl.textContent = summary.name;
      nameEl.removeAttribute('data-i18n');
      _renderRecipientMoreBadge(chipHost, summary.extra);
      if (chipHost) {
        chipHost.title = t('composer.members.entry_title', {
          names: displayMembers.map((m) => m.name).join('、'),
          n: summary.total,
        });
      }
      continue;
    }
    _renderRecipientMoreBadge(chipHost, 0);
    // 名单为空＝默认由 CogSeed 接收：入口用说明文案交代，而不是在列表里假装勾选
    // 一个并不存在的成员（原型：aria-label「默认由 CogSeed 接收，点击选择成员。」）。
    if (chipHost) chipHost.title = t('composer.members.entry_default_title');
    const r = _activeRecipient(tg);
    if (r.kind === 'agent' && r.id) {
      // Resolve name from the live registry first — the `r.name` field is
      // a snapshot taken at picker time and stays stale after rename. Fall
      // back to the snapshot only when the registry doesn't know the agent
      // (e.g. it was deleted), then to the id as a last resort.
      let display = '';
      if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
        const a = _agentsCache.find((x) => x && x.agent_id === r.id);
        if (a && a.name) display = a.name;
      }
      if (!display) display = r.name || r.id;
      nameEl.textContent = display;
      nameEl.removeAttribute('data-i18n');
      if (chipHost) {
        chipHost.removeAttribute('data-i18n-title');
        chipHost.title = t('composer.members.entry_title', { names: display, n: 1 });
      }
    } else if (r.kind === 'model' && r.model) {
      // Unified execution entry: an API-connection model is the execution
      // target — show the model name; the provider rides the tooltip.
      nameEl.textContent = r.name || r.model;
      const chipHost = nameEl.closest('.chat-recipient-chip');
      if (chipHost) chipHost.title = r.providerLabel
        ? `${r.providerLabel} · ${r.model}`
        : `${r.provider} · ${r.model}`;
      nameEl.removeAttribute('data-i18n');
    } else if (typeof currentCid === 'string' && currentCid
      && typeof conversations !== 'undefined' && Array.isArray(conversations)
      && conversations.find((c) => c && c.conversation_id === currentCid && c.kind === 'space_builder')) {
      // 空间模式会话：接收者是空间构建师（会话内置角色，不在 AI 团队列表）。
      nameEl.textContent = t('chat.recipient_space_builder', '空间构建师');
      nameEl.removeAttribute('data-i18n');
    } else {
      nameEl.setAttribute('data-i18n', 'chat.recipient_commander');
      nameEl.textContent = t('chat.recipient_commander');
    }
  }
}

// Hooks called by setView (boot.js) so the chip mirrors the active context.

/**
 * Drop the side column when the mounted conversation changes.
 *
 * Tracked by cid rather than closed unconditionally: `onEnterConversationView`
 * also fires on re-entering the same conversation, and collapsing the panel the
 * user just opened would be hostile.
 */
let _sideColumnCid = null;
function _resetSideColumnForConversation() {
  const cid = typeof currentCid === 'string' ? currentCid : '';
  if (_sideColumnCid === cid) return;
  _sideColumnCid = cid;
  if (typeof closeSideBrowser === 'function') closeSideBrowser();
  if (typeof closeChatAside === 'function') closeChatAside();
  if (typeof closeSideHost === 'function') closeSideHost();
}

function onEnterNewChatView(options = {}) {
  if (typeof _exitMessageSelection === 'function') _exitMessageSelection();
  // The new-chat input is the only place the recipient is ephemeral. Reset
  // to commander only when the textarea is empty — if the user has typed
  // anything, treat that as an in-progress message whose target they
  // already chose, and leave the chip alone.
  const input = document.getElementById('new-chat-input');
  const hasDraft = !!(input && input.value);
  if (!hasDraft && options.preserveTaskContext !== true) {
    _newTaskDraftPreparedOwner = null;
    _newChatRecipient = { ..._COMMANDER };
    // The landing execution override is as ephemeral as the recipient —
    // a fresh visit starts from defaults (unified execution entry).
    _newChatExecOverride = null;
    // 新建任务恢复默认：CogSeed 接收 + 既有默认模型配置；旧会话的选择不受
    // 影响（FR-016 / US3-08）。草稿仍在时保留用户已选成员与配置。
    if (window.composerMembers && typeof window.composerMembers.resetTarget === 'function') {
      window.composerMembers.resetTarget('new-chat');
    }
  }
  _renderRecipientChip('new-chat');
  // Empty-state greeting / clock / ready-count — refresh on each view enter
  // so the time-of-day greeting is correct after a long idle session.
  _refreshEmptyStateAll();
  _initEmptyStateScenarios();
}

// New-task draft contexts — memory-only snapshots; persisted conversation drafts
// and the shared main_chat attachment pool keep their existing storage paths.
const _newTaskDraftContexts = new Map();
// Renderer scripts load before initUser resolves the initial uid.
let _newTaskDraftUserId = typeof currentUserId === 'string' && currentUserId ? currentUserId : null;
let _newTaskDraftEpoch = 0;
let _newTaskDraftContextsEnabled = false;
let _newTaskDraftRestoring = false;
// Only explicit task preparation establishes native ownership; member picks do not.
let _newTaskDraftPreparedOwner = null;

function _newTaskDraftKey(recipient = getChatRecipient('new-chat'), spaceId = window.getNewChatSpaceId?.() || '') {
  return JSON.stringify([typeof currentUserId === 'string' ? currentUserId : '', recipient.kind, recipient.id || '', spaceId || '']);
}

// Receipt fences use the stable owner of the existing draft context.
window.composerNewTaskKey = () => _newTaskDraftKey();
window.composerDraftIsRestoring = () => _newTaskDraftRestoring;

function _newTaskDraftAttachmentContext(cid) {
  if (cid !== DRAFT_CID) return null;
  if (_newTaskDraftUserId === null && currentUserId) _newTaskDraftUserId = currentUserId;
  return { key: _newTaskDraftKey(), userId: currentUserId, epoch: _newTaskDraftEpoch };
}

function _newTaskDraftAttachmentValid(owner) {
  return !owner || (owner.userId === currentUserId && owner.userId === _newTaskDraftUserId && owner.epoch === _newTaskDraftEpoch);
}

// null means the owner was discarded (account change), never the active list.
function _newTaskDraftAttachmentSaved(owner) {
  if (!_newTaskDraftAttachmentValid(owner)) return null;
  return _newTaskDraftContexts.get(owner.key) || null;
}

function switchNewTaskDraftContext(agentId, spaceId, knownIdentity) {
  const userId = typeof currentUserId === 'string' ? currentUserId : '';
  const accountChanged = _newTaskDraftUserId !== null && userId !== _newTaskDraftUserId;
  _newTaskDraftContextsEnabled = true;
  if (accountChanged) {
    _newTaskDraftContexts.clear();
    ++_newTaskDraftEpoch;
  }
  _newTaskDraftUserId = userId || null;
  // Directory/creation names are display snapshots, valid only for this uid
  // and stable target id. They never participate in draft keys or routing.
  const knownName = agentId && knownIdentity?.agent_id === String(agentId) && knownIdentity.userId === userId
    && typeof knownIdentity.name === 'string' && knownIdentity.name.trim() && knownIdentity.name !== String(agentId)
    ? knownIdentity.name : '';
  const recipient = agentId
    ? { kind: 'agent', id: String(agentId), name: knownName || (typeof agents !== 'undefined' && agents.find(a => a.agent_id === agentId)?.name) || String(agentId) }
    : { ..._COMMANDER };
  const targetKey = _newTaskDraftKey(recipient, spaceId);
  const sourceKey = _newTaskDraftKey();
  _newTaskDraftPreparedOwner = agentId ? { userId, id: String(agentId) } : null;
  if (!accountChanged && sourceKey === targetKey) {
    // Refresh only identity: do not restore members, selection or config again.
    if (knownName && getChatRecipient('new-chat').name !== knownName) {
      setChatRecipient('new-chat', { ...getChatRecipient('new-chat'), name: knownName });
    }
    return;
  }

  const input = document.getElementById('new-chat-input');
  const members = window.composerMembers;
  if (!accountChanged) {
    const selection = getChatRichComposerSelection(input) || {
      start: input?.selectionStart || 0, end: input?.selectionEnd || 0,
    };
    const snapshot = _clonePendingSubmitDraft({
      text: input?.value || '', composer: members?.draftSelectionSnapshot?.('new-chat'),
      attachments: _chatAttachList(DRAFT_CID), quotes: _getQuotes(DRAFT_CID),
    });
    _newTaskDraftContexts.set(sourceKey, {
      ...snapshot,
      recipient: getChatRecipient('new-chat'), exec: getExecOverride('new-chat'),
      selection: { ...selection, direction: input?.selectionDirection || 'none' },
    });
  }
  const saved = _newTaskDraftContexts.get(targetKey);
  const savedRecipient = saved?.recipient;
  // Recover legacy id-only names, but never let an old snapshot retarget a draft.
  const restoredRecipient = savedRecipient?.kind === recipient.kind && savedRecipient.id === recipient.id
    ? { ...savedRecipient, name: knownName || (savedRecipient.name && savedRecipient.name !== recipient.id ? savedRecipient.name : recipient.name) }
    : recipient;
  const restored = saved ? _clonePendingSubmitDraft(saved) : null;
  // Member restoration emits synchronous change events. Keep the selected
  // assistant authoritative until all draft atoms are ready for observers.
  _newTaskDraftRestoring = true;
  try {
    if (input) input.value = restored?.text || '';
    window.setNewChatSpaceId?.(spaceId || null);
    setChatRecipient('new-chat', restoredRecipient);
    // The setter merges patches; a restored snapshot must replace all fields.
    setExecOverride('new-chat', null);
    if (saved?.exec) setExecOverride('new-chat', saved.exec);
    if (restored?.composer) members?.restoreDraftSnapshot?.('new-chat', restored.composer);
    else members?.resetTarget?.('new-chat');
    members?.seedDraftTracking?.('new-chat', input?.value || '');
    const selection = saved?.selection || { start: 0, end: 0, direction: 'none' };
    input?.setSelectionRange?.(selection.start, selection.end, selection.direction);
    syncChatRichComposerFromTextarea(input, { force: true });
    syncChatRichComposerHeight(input, 260);
    _chatAttachSet(DRAFT_CID, restored?.attachments || []);
    if (restored?.quotes.length) _quotesByCid.set(DRAFT_CID, restored.quotes);
    else _quotesByCid.delete(DRAFT_CID);
    if (typeof _persistQuoteDraft === 'function') _persistQuoteDraft(DRAFT_CID);
    _renderQuotePreview(DRAFT_CID);
  } finally {
    _newTaskDraftRestoring = false;
  }
  _renderRecipientChip('new-chat');
  _onRecipientChanged('new-chat', { restoreTaskDraft: true });
}
window.switchNewTaskDraftContext = switchNewTaskDraftContext;
window.invalidatePersonalBotThreadDrafts = () => {
  ++_newTaskDraftEpoch;
  _newTaskDraftPreparedOwner = null;
  _newTaskDraftContexts.clear();
  _personalThreadIntents.clear();
  const input = document.getElementById('new-chat-input');
  if (input) {
    input.value = '';
    syncChatRichComposerFromTextarea(input, { force: true });
  }
  window.composerMembers?.resetTarget?.('new-chat');
  _chatAttachSet(DRAFT_CID, []);
  _clearQuotes(DRAFT_CID);
};
// End new-task draft contexts

// ── Empty-state landing helpers ──────────────────────────────────────────
// Surface B per PC/docs/design/PATTERNS.md. The time-of-day greeting
// (early-morning / morning / afternoon / evening) refreshes every 60s
// while the panel is visible so it stays current across midnight.

let _emptyStateClockTimer = null;
const _SCENARIO_CONFIGS = {
  data: {
    templateKey: 'new_chat.quick.tmpl.data',
    agentId: '78900d8758bc',
    agentNames: ['DeepResearcher'],
  },
  ui_design: {
    templateKey: 'new_chat.quick.tmpl.ui_design',
    agentId: 'bcfcb4921dce',
    agentNames: ['UIDesigner'],
  },
  seo_geo: {
    templateKey: 'new_chat.quick.tmpl.seo_geo',
    agentId: 'e064dca9e1bd',
    agentNames: ['SeoGeoAgent'],
  },
  office: {
    templateKey: 'new_chat.quick.tmpl.office',
    agentId: 'a19101ba698a',
    agentNames: ['OfficeWriter'],
  },
  rnd: {
    templateKey: 'new_chat.quick.tmpl.rnd',
    agentId: 'a316881746f9',
    agentNames: ['ProductDeveloper'],
  },
  // T4 目标模式：不绑智能体（_scenarioApplyAgent 落 commander 收件人）。
  // 模板激活"目标→拆解→审核→派发"链：KStar 自动追踪 goalText、
  // commander 出子任务计划、
  // 每次派发的智能体唤醒经用户审批（wake gate）。
  goal: {
    templateKey: 'new_chat.quick.tmpl.goal',
  },
};
// English fallback templates — used when the i18n table doesn't yet carry
// the scenario template key (Step 9 backfills the full set). Each template
// has at least one `[...]` placeholder that scenario-click jumps the caret to.
const _SCENARIO_TEMPLATES_FALLBACK_EN = {
  data: 'Deep research [topic]: gather recent sources, compare evidence, cite links, and produce a structured report.',
  ui_design: 'Design the UI for [screen / product / workflow]: define the layout, visual direction, states, responsive behavior, and deliver an HTML-first draft.',
  seo_geo: 'Analyze SEO and GEO for [website/page URL]: crawl the page, diagnose technical/content/schema issues, find opportunities, and produce an action plan.',
  office: 'Organize [document/materials]: turn it into a polished document, table, presentation, or PDF-ready deliverable.',
  rnd: 'Build [software/app/feature]: clarify requirements, design the implementation plan, write the code, test it, and verify completion.',
  goal: 'Goal: [describe what you want to achieve]. First break this goal into a sub-task plan (milestones and steps) and show it to me for confirmation; after I confirm, dispatch each step to the right agents. Every agent wake-up goes through my approval.',
};

function _pickGreetingKey(date) {
  const h = (date || new Date()).getHours();
  if (h < 6)  return 'new_chat.greeting_early';      // 0-5
  if (h < 12) return 'new_chat.greeting_morning';    // 6-11
  if (h < 18) return 'new_chat.greeting_afternoon';  // 12-17
  return 'new_chat.greeting_evening';                // 18-23
}
// Mirrors the latest account-status payload when an account layer exists.
// the open-source build has no bundled account backend, so this path stays empty.
let _emptyStateAccountStatus = null;
let _emptyStateAccountSubBound = false;
function _ensureEmptyStateAccountSub() {
  if (_emptyStateAccountSubBound) return;
  _emptyStateAccountSubBound = true;
}
function _emptyStateUserDisplayName() {
  const u = (_emptyStateAccountStatus && _emptyStateAccountStatus.userInfo) || null;
  if (!u) return '';
  // Prefer nickname; fall back to the email local-part so the greeting never
  // shows a full email address (privacy + visual).
  const raw = String(u.nickname || u.email || '').trim();
  return raw.split('@')[0].trim();
}
function _refreshEmptyStateGreeting() {
  const el = document.getElementById('new-chat-greeting');
  if (!el) return;
  const key = _pickGreetingKey();
  const name = _emptyStateUserDisplayName();
  const vars = { name: name || (t('common.user_fallback') !== 'common.user_fallback' ? t('common.user_fallback') : 'there') };
  const raw = t(key, vars);
  // i18n miss: render a stable English fallback so the prefix doesn't show
  // the raw key. Step 9 adds the keys and this branch becomes dead code.
  if (raw && raw !== key) { el.textContent = raw; return; }
  const fallbacks = {
    'new_chat.greeting_early':      `Up early, ${vars.name}`,
    'new_chat.greeting_morning':    `Good morning, ${vars.name}`,
    'new_chat.greeting_afternoon':  `Good afternoon, ${vars.name}`,
    'new_chat.greeting_evening':    `Good evening, ${vars.name}`,
  };
  el.textContent = fallbacks[key] || `Hello, ${vars.name}`;
}
function _refreshEmptyStateAll() {
  _ensureEmptyStateAccountSub();
  _refreshEmptyStateGreeting();
  // Boot once: schedule the recurring tick that keeps the greeting honest
  // across hour / midnight boundaries. 60s cadence; the greeting only
  // shifts a few times a day, so this is cheap.
  if (!_emptyStateClockTimer) {
    _emptyStateClockTimer = setInterval(() => {
      _refreshEmptyStateGreeting();
    }, 60 * 1000);
  }
}

window.addEventListener('i18n-change', _refreshEmptyStateGreeting);

// ── Conversation header (Surface C top) ─────────────────────────────────
// Title + project swatch + project name + stacked agent avatars
// + message count + 详情 toggle. Driven by the same data sources the sidebar
// already consumes (conversations[] cache, _groupMembersCache, pendingConvs)
// so the header stays consistent across refreshes without new IPC.

/** 会话顶部的返回面包屑：工作空间 / 我的空间 / <空间名>（会话名由标题行承担）。 */
function _refreshChatBreadcrumb() {
  const crumbEl = document.getElementById('chat-header-breadcrumb');
  if (!crumbEl) return;
  const cid = currentCid;
  const conv = Array.isArray(conversations)
    ? conversations.find((c) => c && c.conversation_id === cid)
    : null;
  const spaceId = (conv && conv.space_id) || '';
  if (!cid || !spaceId) {
    crumbEl.hidden = true;
    crumbEl.innerHTML = '';
    return;
  }
  let spaceName = (conv && conv.space_name) || '';
  if (!spaceName) {
    const sp = Array.isArray(_sidebarSpaces)
      ? _sidebarSpaces.find((s) => s && s.space_id === spaceId)
      : null;
    if (sp) spaceName = _conversationSpaceDisplayName(sp);
  }
  if (!spaceName) spaceName = spaceId;
  const rootLabel = t('ws.center_title', '工作空间');
  const spacesLabel = t('ws.my_spaces', '我的空间');
  crumbEl.innerHTML =
    `<button type="button" class="chat-header-breadcrumb-link" data-breadcrumb-nav="workspace">${escapeHtml(rootLabel)}</button>` +
    `<span class="chat-header-breadcrumb-sep">/</span>` +
    `<button type="button" class="chat-header-breadcrumb-link" data-breadcrumb-nav="workspace">${escapeHtml(spacesLabel)}</button>` +
    `<span class="chat-header-breadcrumb-sep">/</span>` +
    `<button type="button" class="chat-header-breadcrumb-link" data-breadcrumb-nav="space" data-space-id="${escapeHtml(spaceId)}">${escapeHtml(spaceName)}</button>`;
  crumbEl.hidden = false;
  crumbEl.querySelectorAll('[data-breadcrumb-nav]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const nav = btn.getAttribute('data-breadcrumb-nav');
      if (nav === 'workspace') {
        window.setView('workspace');
      } else if (nav === 'space') {
        const sid = btn.getAttribute('data-space-id');
        if (typeof window.openWorkspaceSpace === 'function') {
          window.openWorkspaceSpace(sid);
        } else {
          // workspace.js 是懒加载的：首次点击时可能还没注册 openWorkspaceSpace。
          // 先暂存目标空间 id，等 renderWorkspace 加载完成后消费它打开指定空间。
          window.__cogseedPendingOpenSpace = sid;
          window.setView('workspace');
        }
      }
    });
  });
}

function _refreshChatHeader() {
  _refreshChatBreadcrumb();
  const cid = currentCid;
  const conv = Array.isArray(conversations)
    ? conversations.find((c) => c && c.conversation_id === cid)
    : null;
  const titleEl = document.getElementById('chat-header-title');
  const titleInput = document.getElementById('chat-header-title-input');
  const metaEl = document.getElementById('chat-header-meta');
  const actionsEl = document.querySelector('.chat-header-actions');
  const menuBtn = document.getElementById('chat-header-menu-btn');
  if (actionsEl) actionsEl.hidden = !cid;
  const editingTitle = !!(cid && _conversationHeaderRenameCid === cid);
  if (titleEl) {
    titleEl.textContent = (conv && conv.title) || t('chat.new_conv_title');
    titleEl.hidden = editingTitle;
  }
  if (titleInput) {
    titleInput.hidden = !editingTitle;
    if (editingTitle && document.activeElement !== titleInput) {
      titleInput.value = (conv && conv.title) || t('chat.new_conv_title');
    }
  }
  if (menuBtn) {
    const label = t('project.menu.more_actions');
    menuBtn.title = label;
    menuBtn.setAttribute('aria-label', label);
  }
  if (metaEl) {
    const parts = [];
    // Project swatch + name (when conv belongs to a project).
    const pid = (conv && conv.project_id) || '';
    if (pid && typeof getCommanderProjectIdName === 'function') {
      const pname = getCommanderProjectIdName(pid);
      if (pname) {
        parts.push('<span class="chat-header-meta-project-swatch" aria-hidden="true"></span>');
        parts.push(`<span class="chat-header-meta-text">${escapeHtml(pname)}</span>`);
      }
    }
    const binding = window.getPersonalBotConversationBinding?.(cid);
    const botAgentId = binding?.agentId || conv?.personal_bot_agent_id;
    metaEl.toggleAttribute('data-personal-bot', !!botAgentId);
    if (botAgentId) {
      const bot = binding ? binding.bot : (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)
        ? _agentsCache.find((agent) => agent?.agent_id === botAgentId)
        : null);
      if (parts.length) parts.push('<span class="chat-header-meta-sep">·</span>');
      const avatar = renderAvatarHtml(bot?.icon, bot?.color, {
        size: 16,
        seed: botAgentId,
        extraClass: 'chat-header-meta-member',
      });
      parts.push(`<span class="chat-header-meta-members">${avatar}</span>`);
      const name = escapeHtml(bot?.name || t('personal_bot.workbench_tab'));
      parts.push(`<span class="chat-header-meta-text" title="${name}">${name}</span>`);
      metaEl.innerHTML = window.personalBotNavigation
        ? window.personalBotNavigation.identityHtml(parts.join(''), binding?.spaceName || conv?.space_name
          || (typeof _sidebarSpaces !== 'undefined' && _sidebarSpaces.find(space => space.space_id === conv?.space_id)?.name))
        : parts.join('');
      return;
    }
    // Stacked actor avatars: commander only when it actually participated
    // in this conv (`conv.commander_in_chat`, backend-derived from a
    // <cid>.jsonl scan — `members.json` always carries commander via
    // `seedReservedActors` so it's not a usable signal). Dispatched
    // agents (kind==='agent') stack after it. Same `renderAvatarHtml`
    // path as the sidebar conv row + chat-msg avatar — uniform icon
    // style across surfaces. The trailing "N agents" count only counts
    // real agents.
    // 空间可用智能体：空间会话按「空间可用智能体清单」渲染头像与数量（与是否对话过无关，
    // CogSeed 主智能体恒计入）；非空间会话维持原有参与者名单逻辑。
    const spaceMeta = conv && conv.space_id ? _spaceById(conv.space_id) : null;
    const usableAgents = (spaceMeta && Array.isArray(spaceMeta.usable_agents) && spaceMeta.usable_agents.length)
      ? spaceMeta.usable_agents
      : null;
    const slots = [];
    let agentCount = 0;
    if (usableAgents) {
      agentCount = usableAgents.length;
      for (const id of usableAgents) {
        slots.push(id === 'commander' ? { kind: 'commander', id: 'commander' } : { kind: 'agent', id });
      }
    } else {
      const members = _groupMembersCache.get(cid) || [];
      const agents = members.filter((a) => a && a.id && a.kind === 'agent');
      // 与左侧会话列表对齐：commander（参与时）+ 真实 Agent 头像，多 Agent 各显示一个。
      if (conv && conv.commander_in_chat) slots.push({ kind: 'commander', id: 'commander' });
      for (const a of agents) slots.push({ kind: 'agent', id: a.id });
      // 无任何参与头像时回退显示 CogSeed 图标（与左侧列表一致）。
      if (!slots.length) slots.push({ kind: 'commander', id: 'commander' });
      agentCount = agents.length;
    }
    const visibleSlots = slots.slice(0, 4);
    if (visibleSlots.length) {
      if (parts.length) parts.push('<span class="chat-header-meta-sep">·</span>');
      const memberHtml = visibleSlots.map((s) => {
        if (s.kind === 'commander') {
          const av = (typeof _commanderAvatar === 'function') ? _commanderAvatar() : { icon: '', color: '' };
          return renderAvatarHtml(av.icon, av.color, {
            size: 16,
            seed: 'commander',
            extraClass: 'chat-header-meta-member',
          });
        }
        let icon, color;
        if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
          const ag = _agentsCache.find((x) => x && x.agent_id === s.id);
          if (ag) { icon = ag.icon; color = ag.color; }
        }
        return renderAvatarHtml(icon, color, {
          size: 16,
          seed: s.id || 'agent',
          extraClass: 'chat-header-meta-member',
        });
      }).join('');
      parts.push(`<span class="chat-header-meta-members">${memberHtml}</span>`);
      if (agentCount) {
        const countTxt = t('chat.header.agent_count', { n: agentCount });
        const countLabel = (countTxt && countTxt !== 'chat.header.agent_count')
          ? countTxt
          : `${agentCount} agents`;
        parts.push(`<span class="chat-header-meta-text">${escapeHtml(countLabel)}</span>`);
      }
    }
    metaEl.innerHTML = parts.join('');
  }
  // Reflect drawer-open state on the details button (existing toggle id is
  // reused; _syncChrome in conversation-info toggles is-active automatically).
}

function _scenarioFindAgent(config) {
  if (!config) return null;
  const list = (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) ? _agentsCache : [];
  const byId = config.agentId
    ? list.find((a) => a && a.enabled !== false && a.agent_id === config.agentId)
    : null;
  if (byId) return byId;
  const names = Array.isArray(config.agentNames) ? config.agentNames : [];
  return list.find((a) => a && a.enabled !== false && names.includes(a.name || '')) || null;
}

async function _scenarioApplyAgent(config) {
  if (!config || typeof setChatRecipient !== 'function') return null;
  let agent = _scenarioFindAgent(config);
  if (!agent && typeof loadAgents === 'function') {
    try {
      await loadAgents(false);
      agent = _scenarioFindAgent(config);
      if (!agent) {
        await loadAgents(true);
        agent = _scenarioFindAgent(config);
      }
    } catch (_) { /* keep commander when the registry is unavailable */ }
  }
  if (!agent) {
    setChatRecipient('new-chat', { kind: 'commander' });
    return { kind: 'commander' };
  }
  setChatRecipient('new-chat', {
    kind: 'agent',
    id: agent.agent_id,
    name: agent.name || agent.agent_id,
  });
  return { kind: 'agent', agent };
}

// Scenario chips — bound once in init() (state.js calls into here via
// _initEmptyStateScenarios). Click pre-fills the textarea with the per-chip
// template, switches the new-chat recipient to the matching installed agent
// when available (otherwise commander handles it), and moves the caret to
// the first `[...]` placeholder so the user keeps typing the specific
// question, not editing scaffolding.
async function _applyEmptyStateScenario(id) {
  // 空间模式：不填模板，直接创建 space_builder 会话并打开。
  if (id === 'space_builder') {
    await _startSpaceBuilderConversation();
    return;
  }
  const config = _SCENARIO_CONFIGS[id];
  const key = config && config.templateKey;
  const raw = key ? t(key) : '';
  const tmpl = (raw && raw !== key) ? raw : (_SCENARIO_TEMPLATES_FALLBACK_EN[id] || '');
  if (!tmpl) return;
  const applied = await _scenarioApplyAgent(config);
  if (!applied) return;
  const input = document.getElementById('new-chat-input');
  if (!input) return;
  input.value = tmpl;
  input.focus();
  const m = tmpl.match(/\[[^\]]*\]/);
  if (m && typeof m.index === 'number') {
    input.setSelectionRange(m.index, m.index + m[0].length);
  } else {
    input.setSelectionRange(tmpl.length, tmpl.length);
  }
  try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
}

let _emptyStateSecondaryActionsI18nBound = false;
function _renderEmptyStateSecondaryActions() {
  const root = document.getElementById('new-chat-secondary-actions');
  if (!root || typeof uiButton !== 'function') return;
  root.innerHTML = uiButton({
    label: t('new_chat.quick.goal'),
    role: 'ghost',
    size: 'sm',
    icon: 'target',
    className: 'new-chat-goal-mode-btn',
    attrs: { id: 'new-chat-goal-mode-btn' },
  });
  root.querySelector('#new-chat-goal-mode-btn')?.addEventListener('click', () => {
    void _applyEmptyStateScenario('goal');
  });
  if (!_emptyStateSecondaryActionsI18nBound) {
    _emptyStateSecondaryActionsI18nBound = true;
    window.addEventListener('i18n-change', _renderEmptyStateSecondaryActions);
  }
}

function _initEmptyStateScenarios() {
  const row = document.getElementById('new-chat-scenarios');
  if (!row || row.dataset.bound === '1') return;
  row.dataset.bound = '1';
  row.querySelectorAll('.new-chat-scenario-chip').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await _applyEmptyStateScenario(btn.dataset.scenario || '');
    });
  });
  _renderEmptyStateSecondaryActions();
  _initContinueWorkChip();
  _initScenariosFold();
}

// WorkBuddy-style fold toggle for the quick-scenario line: the chips run in a
// single horizontally scrollable row, and the toggle collapses the whole row
// into the button. Collapsed state persists across sessions.
function _initScenariosFold() {
  const wrap = document.getElementById('new-chat-scenarios-wrap');
  if (!wrap || wrap.dataset.bound === '1') return;
  wrap.dataset.bound = '1';

  const row = document.getElementById('new-chat-scenarios');
  if (!row) return;

  // Vertical wheel over the chip line scrolls it horizontally while it still
  // has room to scroll; at either end the page keeps its normal wheel
  // behavior.
  row.addEventListener('wheel', (e) => {
    if (row.scrollWidth <= row.clientWidth + 1) return;
    const dy = e.deltaY;
    if (Math.abs(dy) <= Math.abs(e.deltaX)) return;
    const atStart = row.scrollLeft <= 0 && dy < 0;
    const atEnd = row.scrollLeft + row.clientWidth >= row.scrollWidth - 1 && dy > 0;
    if (atStart || atEnd) return;
    row.scrollLeft += dy;
    e.preventDefault();
  }, { passive: false });

  // Seamless drag-to-scroll: press and drag left/right to move the row with a
  // soft damped follow. A small movement threshold keeps clicks on a chip
  // intact (they prefill the composer) instead of being swallowed by the drag.
  let dragStartX = 0;
  let dragStartLeft = 0;
  let dragging = false;
  let moved = 0;
  row.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    dragStartX = e.clientX;
    dragStartLeft = row.scrollLeft;
    dragging = true;
    moved = 0;
    row.style.cursor = 'grabbing';
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragStartX;
    moved = Math.max(moved, Math.abs(dx));
    // Damped follow: the row moves a fraction of the pointer delta so the
    // gesture feels soft / subtle rather than jumpy 1:1 tracking.
    row.scrollLeft = dragStartLeft - dx * 0.6;
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    row.style.cursor = '';
    // If the user dragged more than a click, suppress the chip click that
    // follows the mouseup (only when a real drag happened).
    if (moved > 6) {
      row.addEventListener('click', suppressOnce, { capture: true });
    }
  });
  function suppressOnce(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    row.removeEventListener('click', suppressOnce, { capture: true });
  }
}

// ── Continue-previous-work importer ───────────────────────────────────────
// The chip next to the scenario row opens the standalone session import
// wizard (`modules/continue-work.js`) so users can import and continue
// conversations from other agents at any time, not just during onboarding.
function _initContinueWorkChip() {
  const chip = document.getElementById('continue-work-chip');
  if (!chip || chip.dataset.bound === '1') return;
  chip.dataset.bound = '1';

  chip.addEventListener('click', (e) => {
    e.stopPropagation();
    if (window.continueWork && typeof window.continueWork.open === 'function') {
      try {
        window.continueWork.open();
      } catch (err) {
        console.error('[CW] continueWork.open threw:', err);
      }
    } else {
      console.error('[CW] window.continueWork.open is not available');
    }
  });
}
/** 提取构建师消息里的 space-draft JSON 块；无/解析失败返回 null。
 *  容错：LLM 在中文语境下常输出全角引号/冒号/逗号，先做字符规范化再解析。 */
function _extractSpaceDraft(text) {
  if (!text || typeof text !== 'string') return null;
  // 兼容 ```space-draft 后跟换行或直接跟 JSON 两种写法
  const m = text.match(/```space-draft[\s\n]*([\s\S]*?)```/);
  if (!m) return null;
  return _parseSpaceDraftJson(m[1]);
}

function _parseSpaceDraftJson(raw) {
  const parse = (s) => {
    try { return JSON.parse(s.trim()); } catch (_) { return null; }
  };
  let draft = parse(raw);
  if (draft) return draft && typeof draft === 'object' ? draft : null;
  // 全角 → 半角规范化（中文引号/冒号/逗号/括号），再试一次。
  const normalized = String(raw)
    .replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
    .replace(/：/g, ':').replace(/，/g, ',')
    .replace(/[｛｝]/g, (c) => (c === '｛' ? '{' : '}'))
    .replace(/[［］]/g, (c) => (c === '［' ? '[' : ']'));
  draft = parse(normalized);
  return draft && typeof draft === 'object' ? draft : null;
}

/** 创建空间按钮卡：标题 + 目标段落 + 配置明细行 + 创建动作。id 优先显示中文名。 */
function _renderSpaceDraftButtonHtml(draft) {
  const name = String(draft.name || t('new_chat.space_draft_unnamed', '我的空间'));
  const outcome = String(draft.sustained_outcome || '').trim();
  // 版本号可能自带 v 前缀（v1.0.0），展示时统一补一个 v 即可。
  const fmtVersion = (v) => {
    const s = String(v || '').trim();
    return s ? `v${s.replace(/^v/i, '')}` : '';
  };
  const rows = [];
  if (draft.primary_template_id) {
    const tplName = _spaceAssetNames.templates[draft.primary_template_id] || draft.primary_template_id;
    rows.push({ label: t('new_chat.space_draft_template', '模板'), text: tplName });
  }
  // 副模板（新管线 1 主 + 2 副）：构建师草稿可带 secondary_template_ids
  const secondaryTplNames = (Array.isArray(draft.secondary_template_ids) ? draft.secondary_template_ids : [])
    .map((id) => _spaceAssetNames.templates[id] || id);
  if (secondaryTplNames.length) {
    rows.push({ label: t('new_chat.space_draft_secondary', '副模板'), text: secondaryTplNames.join('、') });
  }
  if (draft.main_skill_ref && draft.main_skill_ref.asset_id) {
    const skillName = _spaceAssetNames.skills[draft.main_skill_ref.asset_id] || draft.main_skill_ref.asset_id;
    const ver = fmtVersion(draft.main_skill_ref.version);
    rows.push({ label: t('new_chat.space_draft_main_skill', '主技能'), text: ver ? `${skillName} ${ver}` : skillName });
  }
  const extraSkillNames = (Array.isArray(draft.extra_skill_ids) ? draft.extra_skill_ids : [])
    .map((id) => _spaceAssetNames.skills[id] || id);
  const extraAgentNames = (Array.isArray(draft.extra_agent_ids) ? draft.extra_agent_ids : [])
    .map((id) => _spaceAssetNames.agents[id] || id);
  if (extraSkillNames.length) rows.push({ label: t('new_chat.space_draft_skills', '能力'), text: extraSkillNames.join('、') });
  if (extraAgentNames.length) rows.push({ label: t('new_chat.space_draft_agents', '帮手'), text: extraAgentNames.join('、') });
  const rowsHtml = rows.length
    ? `<div class="space-draft-rows">${rows.map((r) => `
        <div class="space-draft-row">
          <span class="space-draft-row-label">${escapeHtml(r.label)}</span>
          <span class="space-draft-row-text">${escapeHtml(r.text)}</span>
        </div>`).join('')}</div>`
    : '';
  return `<div class="space-draft-card" data-draft="${escapeHtml(JSON.stringify(draft))}">
    <div class="space-draft-head">
      <div class="space-draft-title">${escapeHtml(t('new_chat.space_draft_title', '空间配置草稿'))}</div>
      <div class="space-draft-name">${escapeHtml(name)}</div>
    </div>
    ${outcome ? `<div class="space-draft-goal">${escapeHtml(outcome)}</div>` : ''}
    ${rowsHtml}
    ${uiButton({
      label: t('new_chat.space_draft_create', '创建空间'),
      role: 'primary',
      size: 'sm',
      className: 'space-draft-create-btn',
      attrs: { 'data-space-draft-create': '' },
    })}
  </div>`;
}

/** 解析 welcome_carry（导入会话接续欢迎的「准备携带」元数据，JSON 字符串）。
 *  返回 items 数组；解析失败返回空数组（降级为不渲染携带条）。 */
function _parseWelcomeCarry(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

/** 渲染导入会话接续欢迎的「准备携带」条（查看依据 → 打开右栏展示完整来源；
 *  带着这些继续 → 执行最新用户目标）。resumeJson 为 commander 回复携带的
 *  welcome_resume（{restatement, carry, boundary, plan}），挂在 DOM 供事件委托用。 */
function _renderWelcomeCarryHtml(carry, resumeJson) {
  if (!Array.isArray(carry) || !carry.length) return '';
  const kindKeys = {
    personal: 'chat.welcome_carry_kind_personal',
    ability: 'chat.welcome_carry_kind_ability',
    snapshot: 'chat.welcome_carry_kind_snapshot',
  };
  const summary = carry.map((c) => {
    const labelKey = kindKeys[c && c.kind];
    const label = labelKey ? t(labelKey) : String((c && c.label) || '');
    return t('chat.welcome_carry_item', { label, count: Number(c && c.count) || 0 });
  }).join(' · ');
  const resumeAttr = (typeof resumeJson === 'string' && resumeJson.trim())
    ? ` data-welcome-resume="${escapeHtml(resumeJson)}"`
    : '';
  return `<div class="welcome-carry"${resumeAttr}>
    <div class="welcome-carry-head">
      <b>${escapeHtml(t('chat.welcome_carry_title', '准备携带'))}</b>
      <span>${summary}</span>
      ${uiButton({
        label: t('chat.welcome_carry_view_evidence', '查看依据'),
        role: 'ghost',
        size: 'sm',
        className: 'inline-link welcome-carry-toggle',
        attrs: { 'data-welcome-carry-toggle': '' },
      })}
    </div>
    <div class="welcome-carry-scope">${escapeHtml(t('chat.welcome_carry_scope', '只对目标任务生效'))}</div>
    <div class="welcome-carry-actions">
      ${uiButton({
        label: t('chat.welcome_continue', '带着这些继续'),
        role: 'primary',
        className: 'welcome-carry-continue',
        attrs: { 'data-welcome-continue': '' },
      })}
    </div>
  </div>`;
}

/** B+ 快速导入：后台提炼尚未完成时，欢迎回复渲染「正在提炼」占位条。
 *  提炼完成事件（sessionImport.events → extraction_done）携带真实
 *  welcome 数据，renderer 用 _renderWelcomeCarryHtml 原地替换。 */
function _renderWelcomePendingHtml(resumeJson) {
  const resumeAttr = (typeof resumeJson === 'string' && resumeJson.trim())
    ? ` data-welcome-resume="${escapeHtml(resumeJson)}"`
    : '';
  return `<div class="welcome-carry is-pending"${resumeAttr}>
    <div class="welcome-carry-head">
      <b>${escapeHtml(t('chat.welcome_carry_title', '准备携带'))}</b>
      <span class="welcome-carry-pending-badge">${escapeHtml(t('chat.welcome_extracting', '正在提炼…'))}</span>
    </div>
    <div class="welcome-carry-scope">${escapeHtml(t('chat.welcome_extracting_hint', '正在后台提炼认知资产，完成后自动更新携带明细。'))}</div>
  </div>`;
}

/** 资产 id → 名字映射（惰性加载一次，草稿卡友好显示用）。加载完成后
 *  自动刷新页面上已渲染的草稿卡（无论从哪个入口进入会话都会生效）。 */
let _spaceAssetNames = { templates: {}, skills: {}, agents: {} };
async function _ensureSpaceAssetNames() {
  try {
    const [tplRes, skillRes, agentRes] = await Promise.all([
      window.cogseed.invoke('personalOntology.templates.catalog'),
      window.cogseed.invoke('skills.list'),
      window.cogseed.invoke('agents.list'),
    ]);
    _spaceAssetNames.templates = Object.fromEntries((tplRes.templates || []).map((t) => [t.templateId, t.name || t.templateId]));
    _spaceAssetNames.skills = Object.fromEntries((skillRes.skills || []).map((s) => [s.id, s.name || s.id]));
    _spaceAssetNames.agents = Object.fromEntries((agentRes.agents || []).map((a) => [a.agent_id, a.name || a.agent_id]));
  } catch (_) { return; }
  // 映射就绪：刷新已渲染的草稿卡（id → 中文名）。
  try {
    document.querySelectorAll('.space-draft-card').forEach((card) => {
      if (!card.dataset.draft) return;
      let draft = null;
      try { draft = JSON.parse(card.dataset.draft); } catch (_) {}
      if (draft) card.outerHTML = _renderSpaceDraftButtonHtml(draft);
    });
  } catch (_) {}
}

/** 创建空间（用户点草稿卡按钮）：走后端 createFromDraft（资产存在性校验）。
 *  校验失败返回 null 并提示具体原因；成功返回创建的 space。 */
async function _createSpaceFromDraft(draft) {
  const payload = {
    name: String(draft.name || '').trim() || t('new_chat.space_draft_unnamed', '我的空间'),
  };
  if (typeof draft.space_type === 'string' && draft.space_type) payload.space_type = draft.space_type;
  if (typeof draft.sustained_outcome === 'string' && draft.sustained_outcome.trim()) payload.sustained_outcome = draft.sustained_outcome.trim();
  if (typeof draft.primary_template_id === 'string' && draft.primary_template_id) payload.primary_template_id = draft.primary_template_id;
  if (Array.isArray(draft.secondary_template_ids)) payload.secondary_template_ids = draft.secondary_template_ids;
  if (draft.main_skill_ref && typeof draft.main_skill_ref.asset_id === 'string' && typeof draft.main_skill_ref.version === 'string') {
    payload.main_skill_ref = { asset_id: draft.main_skill_ref.asset_id, version: draft.main_skill_ref.version };
  }
  if (Array.isArray(draft.extra_skill_ids)) payload.extra_skill_ids = draft.extra_skill_ids;
  if (Array.isArray(draft.extra_agent_ids)) payload.extra_agent_ids = draft.extra_agent_ids;
  try {
    const res = await window.cogseed.invoke('spaces.createFromDraft', { draft: payload });
    if (!res || res.error || !res.space) throw new Error((res && res.error) || 'create failed');
    // corrections：后端自动纠正/忽略的非法引用说明（LLM 幻觉 id → 按名称解析或丢弃）
    return { space: res.space, corrections: Array.isArray(res.corrections) ? res.corrections : [] };
  } catch (e) {
    const reason = (e && e.message) || String(e || '');
    if (typeof uiAlert === 'function') {
      uiAlert(t('new_chat.space_draft_failed', { reason }));
    }
    return null;
  }
}

/** 导入会话接续欢迎「带着这些继续」由主进程解析当前请求。 */
document.addEventListener('click', (e) => {
  const btn = e.target && e.target.closest ? e.target.closest('[data-welcome-continue]') : null;
  if (!btn || btn.disabled) return;
  const block = btn.closest('.welcome-carry');
  const msgEl = btn.closest('.chat-message');
  const cid = msgEl && msgEl.dataset ? msgEl.dataset.cid : null;
  if (!cid) return;
  btn.disabled = true;
  void _submitWelcomeContinue(cid, block, btn);
});

/** 事件委托：导入会话接续欢迎「查看依据」→ 打开右栏展示完整依据。 */
document.addEventListener('click', (e) => {
  const btn = e.target && e.target.closest ? e.target.closest('[data-welcome-carry-toggle]') : null;
  if (!btn) return;
  const block = btn.closest('.welcome-carry');
  if (!block) return;
  const msgEl = btn.closest('.chat-message');
  const cid = msgEl && msgEl.dataset ? msgEl.dataset.cid : null;
  let resume = null;
  try { resume = block.dataset.welcomeResume ? JSON.parse(block.dataset.welcomeResume) : null; } catch (_) { resume = null; }
  if (!resume) return;
  if (typeof window.ConversationInfo?.showResumeEvidence === 'function') {
    window.ConversationInfo.showResumeEvidence(resume, cid || undefined);
  }
});

/** 接续点击时的任务状态。欢迎卡里的计划留在历史上下文。 */
async function _submitWelcomeContinue(cid, block, btn) {
  const slowSwitchScope = _captureSlowSwitchEventScope();
  let summary = '';
  try {
    const raw = block && block.dataset.welcomeResume;
    if (raw) summary = String(JSON.parse(raw)?.summary || '');
  } catch (_) { /* keep empty summary */ }

  // 任务较长判定：摘要字符数超过阈值视为长任务（按任务长度判断）。
  const taskIsLong = summary.trim().length > 300;

  // 通知交互引导（onboarding 后的真实页面 tour）步骤 1 已完成；长任务才继续
  // 展示「认知资产」引导步骤。
  if (typeof window !== 'undefined' && window.interactiveTour
      && typeof window.interactiveTour.markWelcomeContinued === 'function') {
    try { window.interactiveTour.markWelcomeContinued({ taskIsLong }); } catch (_) {}
  }

  try {
    const target = await window.cogseed.invoke('chats.getImportedContinuationRequest', { conversationId: cid });
    if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
    if (!target?.ok) throw new Error(target?.error || 'continuation request unavailable');
    const showStatus = (status) => {
      if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
      if (status === 'running' && typeof _observeConversationRunFromPlanAction === 'function') {
        _observeConversationRunFromPlanAction(cid, { attachExisting: true, source: 'imported_welcome_continue', slowSwitchScope });
      }
      if (btn) btn.disabled = false;
      if (typeof uiToast === 'function') {
        uiToast(t('chat.welcome_continue_' + status), {
          variant: status === 'interrupted' || status === 'need_request' ? 'warning' : 'info',
          timeoutMs: 5000,
        });
      }
      if ((status === 'need_request' || status === 'interrupted')
        && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
        document.getElementById('chat-input')?.focus();
      }
    };
    if (target.status !== 'ready' && target.status !== 'retry') {
      showStatus(target.status);
      return;
    }
    const retry = target.status === 'retry';
    const message = retry ? t('chat.retry_user_message') : target.currentRequest;
    const extra = retry ? {
      retry_message_id: target.failedMessageId,
      retry_request_id: 'welcome-retry-' + target.failedMessageId,
    } : { submit_request_id: target.submitRequestId };
    const res = await sendInConversation(cid, message, extra, { queueIfBusy: false });
    if (res?.reason === 'busy') {
      showStatus('running');
      return;
    }
    if (res?.errored || res?.result === 'failure') throw new Error('continuation send failed');
    if (window.cogseed?.invoke) {
      try {
        await window.cogseed.invoke('chats.markWelcomeSeen', { conversationId: cid });
      } catch (_) {}
    }
  } catch (err) {
    _convLog.warn('welcome continue failed', { cid, error: err });
    if (btn) btn.disabled = false;
    if (typeof uiToast === 'function') {
      uiToast(t('chat.welcome_continue_failed', '发送失败，请检查模型配置或本机 Agent 后重试'), { variant: 'warning', timeoutMs: 5000 });
    }
  }
}

/** 事件委托：草稿卡「创建空间」按钮。 */
document.addEventListener('click', async (e) => {
  const btn = e.target && e.target.closest ? e.target.closest('[data-space-draft-create]') : null;
  if (!btn) return;
  const card = btn.closest('.space-draft-card');
  if (!card) return;
  btn.disabled = true;
  let draft = null;
  try { draft = card.dataset.draft ? JSON.parse(card.dataset.draft) : null; } catch (_) { draft = null; }
  if (!draft) { btn.disabled = false; return; }
  const created = await _createSpaceFromDraft(draft);
  btn.disabled = false;
  if (!created || !created.space) return;
  const space = created.space;
  const corrections = created.corrections || [];
  // 空间已建成：标记当前 space_builder 会话完成，下次点「空间模式」不再复用
  // 这个会话，而是新建引导会话（僵尸会话陷阱：旧会话无产出也会一直吸附点击）。
  if (typeof currentCid === 'string' && currentCid) {
    try {
      const doneRes = await window.cogseed.invoke('conversations.completeSpaceBuilder', { cid: currentCid });
      // 同步本地列表缓存：本次运行内再点「空间模式」不再复用该会话。
      if (doneRes && doneRes.conversation && Array.isArray(conversations)) {
        const idx = conversations.findIndex((c) => c && c.conversation_id === currentCid);
        if (idx >= 0) {
          conversations[idx] = { ...conversations[idx], space_builder_completed: doneRes.conversation.space_builder_completed };
          if (typeof renderConversationList === 'function') renderConversationList();
        }
      }
    } catch (_) { /* 标记失败不阻断——空间已创建成功 */ }
  }
  const createdText = t('new_chat.space_draft_created', { name: space.name || space.space_id });
  // 自动纠正提示（LLM 幻觉 id 已被后端按名称解析/忽略）：随成功 toast 展示，用户知道被修正了什么
  const correctionsText = corrections.length
    ? `（${corrections.join('；')}）`
    : '';
  if (typeof uiToast === 'function') {
    uiToast(correctionsText ? `${createdText}${correctionsText}` : createdText, { variant: 'success', timeoutMs: corrections.length ? 6000 : 3000 });
  }
  card.innerHTML = `<div class="space-draft-done">${escapeHtml(createdText)} ${escapeHtml(t('new_chat.space_draft_go'))}</div>`;
});

// [asset:<id>] 引用卡点击 → 懒加载认知资产页并打开资产详情。
document.addEventListener('click', (e) => {
  const el = e.target && e.target.closest ? e.target.closest('[data-asset-citation]') : null;
  if (!el) return;
  const assetId = el.dataset.assetCitation;
  if (!assetId) return;
  const home = String(el.dataset.citationHome || '');
  const targetId = String(el.dataset.citationTarget || assetId);
  const open = () => {
    if (home === 'skill' && typeof window.openSkillHomeById === 'function') {
      window.openSkillHomeById(targetId);
      return;
    }
    if (home === 'ontology' && typeof window.openCognitionObjectById === 'function') {
      window.openCognitionObjectById(targetId);
      return;
    }
    if (typeof window.openCognitionAssetById === 'function') window.openCognitionAssetById(assetId);
  };
  if (typeof window.openCognitionAssetById === 'function') {
    open();
    return;
  }
  // recall feature（cognition-assets/core.js 定义 opener）未加载：先懒加载再跳转
  const loader = typeof loadRendererFeature === 'function' ? loadRendererFeature : window.loadRendererFeature;
  if (typeof loader === 'function') {
    loader('recall').then(open).catch(() => {});
  }
});

// [candidate:<id>] review action → open the exact pending item in cognition assets.
document.addEventListener('click', (e) => {
  const el = e.target && e.target.closest ? e.target.closest('[data-candidate-citation]') : null;
  if (!el) return;
  const candidateId = el.dataset.candidateCitation;
  if (!candidateId) return;
  const open = () => {
    if (typeof window.openCognitionCandidateById !== 'function') return;
    window.openCognitionCandidateById(candidateId);
  };
  if (typeof window.openCognitionCandidateById === 'function') {
    open();
    return;
  }
  // recall feature 未加载：先懒加载（同上 asset 引用卡的 fallback），再打开评审详情。
  const loader = typeof loadRendererFeature === 'function' ? loadRendererFeature : window.loadRendererFeature;
  if (typeof loader === 'function') loader('recall').then(open).catch(() => {});
});

// [proposal:<id>] opens an existing governed decision; never resubmit it as an edit.
document.addEventListener('click', (e) => {
  const el = e.target && e.target.closest ? e.target.closest('[data-proposal-citation]') : null;
  if (!el) return;
  const proposalId = el.dataset.proposalCitation;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(proposalId || '')) return;
  const open = () => {
    if (typeof window.openCognitionApprovalById !== 'function') return;
    window.openCognitionApprovalById(proposalId);
  };
  if (typeof window.openCognitionApprovalById === 'function') {
    open();
    return;
  }
  const loader = typeof loadRendererFeature === 'function' ? loadRendererFeature : window.loadRendererFeature;
  if (typeof loader === 'function') loader('recall').then(open).catch(() => {});
});

// [[ontology:module/record@version]] → 同一权威记录的只读历史版本。
document.addEventListener('click', (e) => {
  const el = e.target && e.target.closest ? e.target.closest('[data-ontology-citation]') : null;
  if (!el) return;
  const { ontologyCitation: recordId, ontologyModule: moduleId, ontologyVersion } = el.dataset;
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(recordId || '') || !/^[A-Za-z0-9_-]{1,160}$/.test(moduleId || '')
    || !/^[1-9]\d{0,8}$/.test(ontologyVersion || '')) return;
  const open = () => {
    if (typeof window.openCognitionOntologyRecord !== 'function') return;
    window.openCognitionOntologyRecord(moduleId, recordId, Number(ontologyVersion));
  };
  if (typeof window.openCognitionOntologyRecord === 'function') {
    open();
    return;
  }
  const loader = typeof loadRendererFeature === 'function' ? loadRendererFeature : window.loadRendererFeature;
  if (typeof loader === 'function') loader('recall').then(open).catch(() => {});
});

async function _startSpaceBuilderConversation() {
  // 复用"进行中"的空间模式会话（用户再点卡片回到上次未完成的搭建）。
  // 已产出空间（space_builder_completed）或已删除的会话不复用——上次搭建
  // 已结束，点卡片应开新引导会话。
  if (typeof conversations !== 'undefined' && Array.isArray(conversations)) {
    const existing = conversations
      .filter((c) => c && c.kind === 'space_builder' && !c.deleted_at && !c.space_builder_completed)
      .sort((a, b) => String(b.last_active_at || b.created_at || '').localeCompare(String(a.last_active_at || a.created_at || '')))[0];
    if (existing) {
      // 先等资产名映射就绪再渲染（草稿卡需要中文名），再走正常会话加载。
      await _ensureSpaceAssetNames();
      setView('conversation', existing.conversation_id);
      _renderRecipientChip('conversation');
      return;
    }
  }
  let conv;
  try {
    const res = await apiFetch('/api/conversations/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'space_builder', title: t('new_chat.space_mode_title', '空间模式') }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || t('chat.create_conv_failed'));
    conv = data.conversation;
  } catch (e) {
    await uiAlert(t('chat.create_conv_failed_with_reason', { reason: (e && e.message) || e }));
    return;
  }
  conv.last_active_at = new Date().toISOString();
  conversations.unshift(conv);
  renderConversationList();
  // 先等资产名映射就绪再渲染（草稿卡需要中文名）。
  await _ensureSpaceAssetNames();
  setView('conversation', conv.conversation_id, { skipLoad: true });
  _renderRecipientChip('conversation');
  // 开场：让构建师自我介绍并引导（一次 LLM 调用换取完整首屏体验）。
  try {
    await sendInCurrentConversation(t('new_chat.space_builder_opener', '你好，我想搭建一个专属空间，请引导我。'));
  } catch (e) {
    _convLog?.warn('space builder opener failed', e);
  }
}

function onEnterConversationView() {
  if (_messageSelectionState && _messageSelectionState.cid !== currentCid) _exitMessageSelection();
  // 空间模式会话：确保资产名映射就绪（草稿卡显示中文名，加载完自动刷新）。
  if (typeof currentCid === 'string' && currentCid && typeof conversations !== 'undefined' && Array.isArray(conversations)
    && conversations.some((c) => c && c.conversation_id === currentCid && c.kind === 'space_builder')) {
    _ensureSpaceAssetNames();
  }
  // The side column is per-conversation: its aside thread is anchored to a
  // message here, and its preview is a file this conversation produced. Leaving
  // it mounted across a switch would show the previous conversation's content
  // under the new one's header.
  if (typeof _resetSideColumnForConversation === 'function') _resetSideColumnForConversation();
  _renderRecipientChip('conversation');
  _refreshChatHeader();
  // Workspace chip scope follows the active conv's project (resolved on
  // main side via cid → conv.project_id). Refresh whenever a conv mounts.
  if (typeof refreshWorkspaceChip === 'function') refreshWorkspaceChip();
  // 任务引用条（@ 产物/资产）随会话切换刷新（空间详情「＋引用」写入的也在此显示）
  if (typeof window !== 'undefined' && typeof window.renderChatTaskRefChips === 'function') {
    window.renderChatTaskRefChips();
  }
  // composer 占位符随会话空间状态更新（空间会话提示产物/资产可选）
  if (typeof window !== 'undefined' && typeof window.updateAgentPickerPlaceholders === 'function') {
    window.updateAgentPickerPlaceholders();
  }
  // Kick a one-shot evaluation so that a cid with a live interactive agent
  // picks it up as the composer target even if no state_changed event fires
  // before the user types. View-enter never reverts to commander (see
  // `_evaluateAutoRecipient`); the persisted per-cid pick stays sticky.
  if (currentCid) _evaluateAutoRecipient(currentCid);
  if (window.ConversationInfo) window.ConversationInfo.bind(currentCid || null);
  // Returning to a conversation while its original send-stream is still
  // alive can miss state/process events that fired while another view was
  // active (the cross-cid guard intentionally drops them). Ask main for the
  // current in-flight actors so the visible placeholders catch up
  // immediately, instead of waiting for the next tool event.
  if (currentCid && isConvPending(currentCid)) {
    _syncPendingActorsFromRuntime(currentCid, { allowController: true }).catch(() => {});
    const pendingState = pendingConvs.get(currentCid);
    if (pendingState?.loadingEl?.isConnected) {
      _replayBufferedGroupEvents(currentCid);
    }
  } else if (currentCid && typeof _rediscoverBackendRun === 'function') {
    // The send-stream already finalized (bus went quiescent) but a CogSeed
    // Backend task for this conversation may still be executing. Re-check
    // once on view enter so an in-flight Backend turn is picked up again
    // (running indicator + live process rail) instead of looking stopped.
    void _rediscoverBackendRun(currentCid);
  }
  // Quote preview is per-cid; rerender so a quote captured in another conv
  // doesn't bleed into this one (and a quote left in this conv reappears
  // when the user navigates back).
  _renderQuotePreview();
  const pendingDraft = currentCid ? _pendingSubmitDraftByCid.get(_submitDraftKey(currentCid)) : null;
  if (pendingDraft) _restorePendingSubmitDraft(currentCid, pendingDraft.draft);
  _updateChatInputReserve();
}

// Called by queue-draft.js::_forgetConvLocal when a conv is deleted so we
// don't accumulate dead entries in localStorage forever.
function _forgetCidRecipient(cid) {
  if (!cid) return;
  if (_recipientByCid[cid]) {
    delete _recipientByCid[cid];
    _saveRecipientMap();
  }
  if (_execOverrideByCid[cid]) {
    delete _execOverrideByCid[cid];
    _saveExecOverrideMap();
  }
  _autoRecipientByCid.delete(cid);
  _recipientDraftPicks.delete(cid);
  _serverFloorByCid.delete(cid);
  _pendingFloorResetByCid.delete(cid);
  _forgetChatStreamAnchors(cid);
  if (_agentStatusPopoverCid === cid) _closeAgentStatusPopover();
  setGroupConversationBusy(cid, false);
  _latestInFlight.delete(cid);
  _latestRuntimeActive.delete(cid);
  _runtimeSnapshotRevisions.delete(cid);
  _runtimeReadTokens.delete(cid);
  _conversationHistoryReads.delete(cid);
  _busTerminalRuntimeReads.delete(cid);
  // 会话被丢弃时要连"等批准"标记一起清：否则该 cid 的标签会留在内存里，
  // 一旦同一 cid 再次进入列表就会顶着一个过期状态。
  _latestWaitingApproval.delete(cid);
  _clearBackgroundGroupEvents(cid);
  const infoTimer = _conversationInfoFileRefreshTimers.get(cid);
  if (infoTimer) clearTimeout(infoTimer);
  _conversationInfoFileRefreshTimers.delete(cid);
  // Drop any pending quote for the deleted conv (memory only — no localStorage).
  _quotesByCid.delete(cid);
}

// ─── Auto-recipient: route genuine human-in-loop interactive threads ─────
// Goal: when an agent holds the conversation floor (the commander handed off to
// it via `hand_off_to`), keep the composer pointed at that agent so the user's
// next reply lands there without a manual @-mention. The floor is server state
// (`_serverFloorByCid`); `_evaluateAutoRecipient` mirrors it into the composer
// target. Transient UI state only — it does not overwrite the user's explicit
// pick, and it clears when the server resets the floor.
//
// Concurrency: re-entrancy guarded by `_autoEvalInflight` so back-to-back
// state_changed events coalesce.
const _autoEvalInflight = new Set(); // cid set
// Aggregate activity also covers native backend work with no bus actor ids.
const _latestRuntimeActive = new Map(); // cid → boolean
const _runtimeSnapshotRevisions = new Map();
const _runtimeReadTokens = new Map();
const _conversationHistoryReads = new Map();
const _busTerminalRuntimeReads = new Map();
const _latestInFlight = new Map();   // cid → string[] (mirrors state_changed.state.in_flight)
// cid → true 当且仅当 main 的 /runtime 报 waiting_approval：该会话只剩「等用户点
// 批准」这一件事（run 停在 running、actor 停在 pending，bus 不会收口，wake 也不会
// 过期）。这时它不是"在跑"，不该转圈；侧栏改用共享状态标签如实说明在等谁。
const _latestWaitingApproval = new Map(); // cid → boolean
const _runtimeRecoveryTimers = new Map(); // cid → timeout id
const _lastGroupWorkEventAt = new Map(); // cid → ms timestamp of process/artifact/assistant message
const _groupObserverCtrls = new Map();   // cid → recovery observer controller
const _groupEventDedupe = new Map();     // cid → recently handled visible group events
const _backgroundGroupEventBuffers = new Map(); // cid → GroupEvent[] captured while another cid owns the DOM
const _backgroundGroupEventKeys = new Map();    // cid → stable keys already buffered
const _conversationInfoFileRefreshTimers = new Map(); // cid → timeout id
const GROUP_EVENT_DEDUPE_LIMIT = 600;
const BACKGROUND_GROUP_EVENT_BUFFER_LIMIT = 1200;

function _scheduleConversationInfoFileRefresh(cid, delayMs = 180) {
  const target = cid || currentCid;
  if (!target) return;
  const prev = _conversationInfoFileRefreshTimers.get(target);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    _conversationInfoFileRefreshTimers.delete(target);
    try {
      const info = window.ConversationInfo;
      if (info && typeof info.refreshFiles === 'function') {
        info.refreshFiles(target, { silent: true });
      } else if (info && typeof info.refresh === 'function') {
        info.refresh(target, { silent: true });
      }
    } catch (_) {}
  }, delayMs);
  _conversationInfoFileRefreshTimers.set(target, timer);
}

function _groupEventDedupeKey(evData) {
  if (!evData || typeof evData !== 'object') return '';
  if (evData.type === 'message' && evData.msg) {
    const gm = evData.msg;
    const turnId = String(evData.turn_id || evData.turnId || '');
    if (gm.id) return `message:${gm.id}:${evData.turn_end ? 1 : 0}:${turnId}`;
    return `message:${gm.from || ''}:${gm.to || ''}:${gm.ts || ''}:${(gm.text || '').length}:${evData.turn_end ? 1 : 0}:${turnId}`;
  }
  if (evData.type === 'artifact_created') {
    const artifact = evData.artifact || {};
    if (artifact.id) return `artifact:${evData.actor || artifact.agent_id || ''}:${artifact.id}:${evData.turn_id || evData.turnId || ''}`;
  }
  if (evData.type === 'process') {
    const actor = String(evData.actor || '');
    const turnId = String(evData.turn_id || evData.turnId || '');
    const data = evData.data || {};
    if (data.type === 'delta') return '';
    if (data.type === 'progress' && data.text) {
      return `process:progress:${actor}:${turnId}:${String(data.text).slice(0, 500)}`;
    }
    if (data.type === 'event') {
      const evt = data.event || {};
      if (evt.stream === 'assistant') return '';
      const payload = evt.data || {};
      const eventId = payload.id || payload.call_id || payload.tool_call_id || payload.request_id || '';
      const phase = payload.phase || payload.status || payload.type || '';
      const name = payload.name || payload.tool || payload.command || '';
      if (evt.stream === 'compaction') {
        return `process:event:${actor}:${turnId}:compaction:${payload.tokensBefore || ''}:${payload.tokensAfter || ''}`;
      }
      if (evt.stream === 'context') {
        return `process:event:${actor}:${turnId}:context:${phase}:${payload.tokensBefore || ''}:${payload.tokensAfter || ''}`;
      }
      if (evt.stream === 'runtime') {
        return `process:event:${actor}:${turnId}:runtime:${payload.kind || ''}:${payload.duration_ms || payload.durationMs || payload.elapsedMs || ''}:${payload.phase || payload.status || ''}:${payload.attempt || ''}`;
      }
      if (evt.stream === 'tool' && String(phase) === 'progress') {
        const progressPhase = String(payload.progress_phase || '');
        const message = String(payload.message || '').slice(0, 500);
        let progressData = '';
        if (payload.progress_data != null) {
          try { progressData = JSON.stringify(payload.progress_data).slice(0, 500); }
          catch (_) { progressData = String(payload.progress_data).slice(0, 500); }
        }
        return `process:event:${actor}:${turnId}:${evt.stream || ''}:${eventId}:${phase}:${name}:${progressPhase}:${message}:${progressData}`;
      }
      if (eventId || phase || name) {
        return `process:event:${actor}:${turnId}:${evt.stream || ''}:${eventId}:${phase}:${name}`;
      }
    }
  }
  return '';
}

function _backgroundGroupEventDedupeKey(evData) {
  const stable = _groupEventDedupeKey(evData);
  if (stable) return stable;
  if (!evData || typeof evData !== 'object') return '';
  if (evData.type === 'state_changed') {
    const st = evData.state || {};
    const inFlight = Array.isArray(st.in_flight) ? st.in_flight.join(',') : '';
    const active = Array.isArray(evData.active_turns)
      ? evData.active_turns.map((t) => `${t?.actor || ''}:${t?.turn_id || t?.turnId || ''}`).join(',')
      : '';
    // Include the floor so a pure hand-off / hand-back (active_recipient flips
    // but status + in_flight are unchanged) isn't deduped away.
    return `state:${st.status || ''}:${inFlight}:${active}:${st.active_recipient || ''}`;
  }
  if (evData.type === 'member_joined') return `member:${evData.actor?.id || ''}`;
  if (evData.type === 'aborted') return 'aborted';
  if (evData.type === 'turn_silent') {
    return `turn_silent:${evData.actor || ''}:${evData.turn_id || evData.turnId || ''}`;
  }
  return '';
}

const _bufferedSlowSwitchScopes = new WeakMap();

function _cloneGroupEventForBuffer(evData) {
  try {
    if (typeof structuredClone === 'function') return structuredClone(evData);
  } catch (_) {}
  try { return JSON.parse(JSON.stringify(evData)); }
  catch (_) { return evData; }
}

function _trimBackgroundGroupEventKeys(cid, max = BACKGROUND_GROUP_EVENT_BUFFER_LIMIT) {
  const keys = _backgroundGroupEventKeys.get(cid);
  if (!keys) return;
  while (keys.size > max) {
    const oldest = keys.keys().next().value;
    if (oldest == null) break;
    keys.delete(oldest);
  }
}

function _bufferBackgroundGroupEvent(cid, evData, slowSwitchScope) {
  if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
  if (!cid || !evData || typeof evData !== 'object') return;
  if (evData.type === 'message' && evData.msg?.from === 'user') return;

  const eventKey = _backgroundGroupEventDedupeKey(evData);
  const stableKey = eventKey ? JSON.stringify([slowSwitchScope.userId, slowSwitchScope.lifecycle, eventKey]) : '';
  if (stableKey) {
    let keys = _backgroundGroupEventKeys.get(cid);
    if (!keys) {
      keys = new Map();
      _backgroundGroupEventKeys.set(cid, keys);
    }
    if (_slowSwitchEventScopeCurrent(keys.get(stableKey))) return;
    keys.set(stableKey, slowSwitchScope);
    _trimBackgroundGroupEventKeys(cid);
  }

  let buf = _backgroundGroupEventBuffers.get(cid);
  if (!buf) {
    buf = [];
    _backgroundGroupEventBuffers.set(cid, buf);
  }

  const isDelta = evData.type === 'process'
    && evData.data
    && evData.data.type === 'delta'
    && typeof evData.data.text === 'string';
  if (isDelta && buf.length) {
    const prev = buf[buf.length - 1];
    if (
      prev
      && _bufferedSlowSwitchScopes.get(prev) === slowSwitchScope
      && prev.type === 'process'
      && prev.actor === evData.actor
      && _eventTurnId(prev) === _eventTurnId(evData)
      && prev.data
      && prev.data.type === 'delta'
      && typeof prev.data.text === 'string'
    ) {
      prev.data.text += evData.data.text;
      return;
    }
  }

  const buffered = _cloneGroupEventForBuffer(evData);
  _bufferedSlowSwitchScopes.set(buffered, slowSwitchScope);
  buf.push(buffered);
  while (buf.length > BACKGROUND_GROUP_EVENT_BUFFER_LIMIT) buf.shift();
}

function _clearBackgroundGroupEvents(cid) {
  if (!cid) return;
  _backgroundGroupEventBuffers.delete(cid);
  _backgroundGroupEventKeys.delete(cid);
}

function _replayBufferedGroupEvents(cid, opts = {}) {
  if (!cid || cid !== currentCid) return false;
  const buf = _backgroundGroupEventBuffers.get(cid);
  if (!buf || !buf.length) return false;
  _backgroundGroupEventBuffers.delete(cid);
  _backgroundGroupEventKeys.delete(cid);
  const pendingState = (typeof pendingConvs !== 'undefined' && pendingConvs?.get)
    ? pendingConvs.get(cid)
    : null;
  const fallback = pendingState?.loadingEl || null;
  for (const ev of buf) {
    const slowSwitchScope = _bufferedSlowSwitchScopes.get(ev);
    if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) continue;
    if (cid !== currentCid) {
      _bufferBackgroundGroupEvent(cid, ev, slowSwitchScope);
      continue;
    }
    _handleGroupBusEvent(cid, fallback, ev, { archive: opts.archive !== false, slowSwitchScope });
  }
  return true;
}

// Mirror of the carve-outs in `_groupEventDedupeKey`: text-streaming events
// (per-token deltas and assistant-stream chunks) carry no stable ID, so they
// can't be deduped between the primary sendStream and the secondary observer.
// The observer uses this to drop them while the primary is still alive.
function _isUndedupableLiveEvent(evData) {
  if (!evData || evData.type !== 'process') return false;
  const data = evData.data || {};
  if (data.type === 'delta') return true;
  if (data.type === 'event' && data.event && data.event.stream === 'assistant') return true;
  return false;
}

function _rememberGroupEventIfDuplicate(cid, evData) {
  const key = _groupEventDedupeKey(evData);
  if (!cid || !key) return false;
  let seen = _groupEventDedupe.get(cid);
  if (!seen) {
    seen = new Map();
    _groupEventDedupe.set(cid, seen);
  }
  if (seen.has(key)) return true;
  seen.set(key, Date.now());
  while (seen.size > GROUP_EVENT_DEDUPE_LIMIT) {
    const oldest = seen.keys().next().value;
    if (oldest == null) break;
    seen.delete(oldest);
  }
  return false;
}

function _stopRuntimeActorRecovery(cid) {
  const timer = _runtimeRecoveryTimers.get(cid);
  if (timer) clearTimeout(timer);
  _runtimeRecoveryTimers.delete(cid);
}

function _stopGroupEventObserver(cid) {
  const ctrl = _groupObserverCtrls.get(cid);
  if (!ctrl) return;
  const owned = _slowSwitchEventScopeCurrent(ctrl.slowSwitchScope);
  _releaseConversationStopResource(cid, 'observer', ctrl);
  _groupObserverCtrls.delete(cid);
  if (owned) { try { ctrl.abort(); } catch (_) {} }
}

function _conversationRuntimeIsActive(data) {
  if (!data || data.ok === false) return false;
  const inFlight = Array.isArray(data.in_flight) ? data.in_flight.filter(Boolean) : [];
  const activeTurns = Array.isArray(data.active_turns) ? data.active_turns.filter(Boolean) : [];
  return data.processing === true
    || data.backend_active === true
    || inFlight.length > 0
    || activeTurns.length > 0;
}

// Missing fields are unknown, not an idle receipt. Positive activity always wins.
function _hasConversationRuntimeSnapshot(data) {
  return !!data && data.ok !== false && (
    typeof data.processing === 'boolean' || typeof data.backend_active === 'boolean'
    || Array.isArray(data.in_flight) || Array.isArray(data.active_turns));
}

function _captureConversationRuntimeRead(cid) {
  const token = {};
  _runtimeReadTokens.set(cid, token);
  const pending = pendingConvs.get(cid);
  return {
    token, revision: _runtimeSnapshotRevisions.get(cid), pending,
    controller: _convChatCtrls.get(cid), pendingController: pending?.controller,
    startedAtMs: pending?.startedAtMs,
    userId: typeof currentUserId === 'undefined' ? '' : currentUserId,
    slowSwitchScope: _captureSlowSwitchEventScope(),
  };
}

function _conversationRuntimeOwnerIsCurrent(cid, read) {
  const pending = pendingConvs.get(cid);
  return _slowSwitchEventScopeCurrent(read.slowSwitchScope) && pending === read.pending && pending?.controller === read.pendingController
    && pending?.startedAtMs === read.startedAtMs
    && _convChatCtrls.get(cid) === read.controller
    && (typeof currentUserId === 'undefined' ? '' : currentUserId) === read.userId;
}

function _conversationRuntimeReadIsCurrent(cid, read) {
  return _runtimeReadTokens.get(cid) === read.token
    && _runtimeSnapshotRevisions.get(cid) === read.revision
    && _conversationRuntimeOwnerIsCurrent(cid, read);
}

// Bus idle/abort has neither native-backend aggregation nor a generation.
// Coalesce each incoming terminal batch; a new trigger or owner transition
// permits a fresh read. A failed/stale query alone never retries.
function _reconcileBusTerminalRuntime(cid, onIdle, slowSwitchScope = _captureSlowSwitchEventScope()) {
  if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return Promise.resolve(false);
  const existing = _busTerminalRuntimeReads.get(cid);
  if (existing && _slowSwitchEventScopeCurrent(existing.slowSwitchScope)) {
    existing.triggerVersion += 1;
    existing.onIdle = onIdle;
    return existing.promise;
  }
  const entry = { promise: null, triggerVersion: 0, onIdle, slowSwitchScope };
  _busTerminalRuntimeReads.set(cid, entry);
  entry.promise = (async () => {
    try {
      while (true) {
        const triggerVersion = entry.triggerVersion;
        const read = _captureConversationRuntimeRead(cid);
        const data = await _readConversationRuntime(cid);
        if (!_slowSwitchEventScopeCurrent(slowSwitchScope) || _busTerminalRuntimeReads.get(cid) !== entry
            || (typeof currentUserId === 'undefined' ? '' : currentUserId) !== read.userId) return false;
        // A later terminal may have happened after this query took its
        // snapshot, even if no controller changed. Consume that latest batch.
        if (entry.triggerVersion !== triggerVersion || !_conversationRuntimeOwnerIsCurrent(cid, read)) continue;
        if (!_conversationRuntimeReadIsCurrent(cid, read)) return false;
        if (!_applyConversationRuntimeSnapshot(cid, data, read.slowSwitchScope)) return false;
        if (!_conversationRuntimeIsActive(data)) {
          _stopRuntimeActorRecovery(cid);
          const observer = _groupObserverCtrls.get(cid);
          entry.onIdle();
          if (_groupObserverCtrls.get(cid) === observer) _stopGroupEventObserver(cid);
        }
        return true;
      }
    } finally {
      if (_busTerminalRuntimeReads.get(cid) === entry) _busTerminalRuntimeReads.delete(cid);
    }
  })();
  return entry.promise;
}

// Every accepted snapshot updates the cache and the mounted row together.
function _applyConversationRuntimeSnapshot(cid, data, slowSwitchScope) {
  if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return false;
  if (!_hasConversationRuntimeSnapshot(data)) return false;
  _observeSlowSwitchTurns(cid, data.active_turns, slowSwitchScope.userId);
  const active = _conversationRuntimeIsActive(data);
  _runtimeSnapshotRevisions.set(cid, (_runtimeSnapshotRevisions.get(cid) || 0) + 1);
  _latestRuntimeActive.set(cid, active);
  if (Array.isArray(data.in_flight) || !active) {
    _latestInFlight.set(cid, active ? data.in_flight.filter(Boolean).map(String) : []);
  }
  if (typeof data.waiting_approval === 'boolean') {
    _setConvWaitingApproval(cid, data.waiting_approval);
  }
  setGroupConversationBusy(cid, active);
  _updateConvSidebarBadge(cid);
  return true;
}

async function _readConversationRuntime(cid) {
  if (!cid) return null;
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/runtime`);
    const data = await res.json();
    return data && data.ok !== false ? data : null;
  } catch (_) {
    return null;
  }
}

async function _syncPendingActorsFromRuntime(cid, opts = {}) {
  const slowSwitchScope = opts.slowSwitchScope || _captureSlowSwitchEventScope();
  if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return false;
  if (!cid || !isConvPending(cid)) return false;
  const state = pendingConvs.get(cid);
  if (!state || state.aborted) return false;
  // Runtime polling is recovery for renderer reload / lost local controller
  // cases. A live send-stream controller is already the authoritative event
  // source; letting this path finish it can manufacture empty loading bubbles
  // or clear pending in the middle of a plan handoff.
  const allowController = !!opts.allowController;
  const hasLiveController = !!state.controller && _convChatCtrls.has(cid);
  if (hasLiveController && !allowController) return false;
  const loadingEl = state.loadingEl;
  const runtimeRead = _captureConversationRuntimeRead(cid);
  const data = await _readConversationRuntime(cid);
  if (!_slowSwitchEventScopeCurrent(slowSwitchScope) || !data || !_conversationRuntimeReadIsCurrent(cid, runtimeRead)
      || !_hasConversationRuntimeSnapshot(data)) return false;
  if (cid === currentCid) _mountCollaborationStatusCard(document.getElementById('chat-history'), data.collaboration || null);
  if (!isConvPending(cid) || pendingConvs.get(cid)?.aborted) return false;
  const inFlight = Array.isArray(data.in_flight)
    ? data.in_flight.filter(Boolean).map(String)
    : [];
  const hasActiveTurnsField = Array.isArray(data.active_turns);
  const activeTurns = _normaliseActiveTurns(data.active_turns);
  const processing = _conversationRuntimeIsActive(data);
  // 等批准与"在跑"互斥：真在跑就转圈，只有等用户决定时才显示状态标签。
  _applyConversationRuntimeSnapshot(cid, data, runtimeRead.slowSwitchScope);
  if (window.ConversationInfo) {
    try { window.ConversationInfo.refreshFiles(cid, { silent: true }); } catch (_) {}
  }
  if (!processing) {
    _stopGroupEventObserver(cid);
    if (hasLiveController) {
      if (cid === currentCid) _updateConvSendUI(cid);
      return true;
    }
    if (cid === currentCid) {
      _scheduleHistoryReconcileAfterStream(cid, { force: true });
      _settleDanglingActorPlaceholders(cid);
      if (loadingEl && loadingEl.parentElement) _removeEmptyStreamingPlaceholder(loadingEl);
      _updateConvSendUI(cid);
    }
    _finishStreamingMsg(cid);
    return true;
  }

  _serverFloorByCid.set(cid, typeof data.active_recipient === 'string' ? data.active_recipient : '');
  if (cid === currentCid) _evaluateAutoRecipient(cid);
  startPolling(cid);
  if (cid === currentCid) _updateConvSendUI(cid);
  if (hasLiveController) {
    // Keep a second, read-only group event stream attached while a plan-driven
    // run is active. The request-scoped send stream can be interrupted by
    // renderer lifecycle / abort races; this observer is cheap and idempotent,
    // and process-event de-dupe below is now render-aware so duplicates are
    // less dangerous than a missing live rail.
    _observeConversationRunFromPlanAction(cid, {
      attachExisting: true,
      allowWithController: true,
      source: 'sync_pending_actors_with_controller', slowSwitchScope,
    });
  }
  if (!hasLiveController) {
    // Runtime polling can tell us who is working, but it does not carry
    // process/delta events. When the local send-stream was lost (refresh,
    // stale controller state, or reconnect), attach the group event stream
    // so plan-triggered agents keep streaming instead of only appearing
    // after the final history poll.
    _observeConversationRunFromPlanAction(cid, { attachExisting: true, source: 'sync_pending_actors', slowSwitchScope });
  }
  if (!inFlight.length && !activeTurns.length) return false;

  // Names/avatars are local data; warm members before revealing so the
  // placeholder does not flash as an unknown agent.
  try { await _refreshGroupMembers(cid); } catch (_) { /* best effort */ }
  if (!_slowSwitchEventScopeCurrent(slowSwitchScope) || !isConvPending(cid) || pendingConvs.get(cid) !== state || state.aborted) return false;
  if (cid !== currentCid) return true;
  if (hasActiveTurnsField) {
    const activeCommander = activeTurns.some((t) => t.actor === 'commander');
    if (!activeCommander) _removeEmptyActorPlaceholder(cid, 'commander');
    for (const turn of activeTurns) {
      _ensureActorPlaceholder(cid, turn.actor, loadingEl, turn.turn_id, turn.msg_id, turn.started_at_ms);
    }
  } else {
    if (!inFlight.includes('commander')) _removeEmptyActorPlaceholder(cid, 'commander');
    for (const actorId of inFlight) {
      _ensureActorPlaceholder(cid, actorId, loadingEl);
    }
  }
  return true;
}

function _startRuntimeActorRecovery(cid) {
  if (!cid) return;
  const ownerState = pendingConvs.get(cid);
  const slowSwitchScope = _captureSlowSwitchEventScope(() => pendingConvs.get(cid) === ownerState);
  _stopRuntimeActorRecovery(cid);
  let attempts = 0;
  const tick = async () => {
    if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
    attempts += 1;
    if (!isConvPending(cid) || pendingConvs.get(cid)?.aborted) {
      _stopRuntimeActorRecovery(cid);
      return;
    }
    const recovered = await _syncPendingActorsFromRuntime(cid, { allowController: true, slowSwitchScope });
    if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
    if (!isConvPending(cid) || pendingConvs.get(cid)?.aborted) {
      _stopRuntimeActorRecovery(cid);
      return;
    }
    // Keep this alive for genuinely long plan steps. The timer is tied to
    // pending state and stops as soon as the controller / runtime settles;
    // capping at two minutes stranded long agent runs with a permanent
    // loading bubble after their final message landed on disk.
    if (attempts >= 1800) {
      _stopRuntimeActorRecovery(cid);
      return;
    }
    const delay = recovered ? 1000 : (attempts < 4 ? 250 : 1000);
    _runtimeRecoveryTimers.set(cid, setTimeout(tick, delay));
  };
  _runtimeRecoveryTimers.set(cid, setTimeout(tick, 150));
}

async function _evaluateAutoRecipient(cid) {
  if (!cid || cid !== currentCid) return;
  // A server floor replay belongs to the running task, not the submitted
  // composer. Defer presentation until its exact receipt settles ownership.
  // The canonical floor cache is still updated by the event/history owner.
  if (_armedPendingComposerSubmission(cid)) return;
  if (_autoEvalInflight.has(cid)) return;
  _autoEvalInflight.add(cid);
  try {
    // Server-authoritative floor: the composer target is whatever the server's
    // `active_recipient` says (set by the commander's `hand_off_to`), NOT a
    // client-side guess. Empty / commander → clear the auto-target (chip falls
    // back to commander or the user's explicit pick).
    // A pending floor-reset (user chose to return to commander) suppresses the
    // floor until the next send confirms it server-side.
    const floorId = _pendingFloorResetByCid.has(cid) ? '' : (_serverFloorByCid.get(cid) || '');
    const pick = _recipientDraftPick(cid);
    if (pick) {
      const selectedFloor = pick.recipient.kind === 'agent' ? pick.recipient.id : '';
      if (!pick.accepted || floorId !== selectedFloor) return;
      _recipientDraftPicks.delete(cid);
    }
    if (!floorId) {
      if (_autoRecipientByCid.has(cid)) {
        _autoRecipientByCid.delete(cid);
        _renderRecipientChip('conversation');
      }
      return;
    }
    const cur = _activeRecipient('conversation');
    if (cur.kind === 'agent' && cur.id === floorId) return;
    // Resolve a display name for the floor agent (roster label, then registry).
    let name = _knownGroupActorLabel(cid, floorId) || '';
    if (!name && typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
      const a = _agentsCache.find((x) => x && x.agent_id === floorId);
      if (a && a.name) name = a.name;
    }
    setChatRecipient('conversation',
      { kind: 'agent', id: floorId, name: name || floorId },
      { auto: true });
  } catch (err) {
    _convLog?.warn?.('auto-recipient evaluate failed', err);
  } finally {
    _autoEvalInflight.delete(cid);
  }
}


let _agentStatusPopover = null;
let _agentStatusPopoverCid = '';

function _agentStatusLabel(key, fallback, vars) {
  const value = (typeof t === 'function') ? t(key, vars || {}) : '';
  return value && value !== key ? value : fallback;
}

function _agentStatusActorName(actor) {
  if (!actor) return '';
  const id = String(actor.id || '');
  if (id === 'commander') return _agentStatusLabel('chat.agent_status.commander', 'Commander');
  if (actor.name) return String(actor.name);
  return id || _agentStatusLabel('chat.from_agent_unknown', 'Agent');
}

function _agentStatusRuntimeSets(runtime) {
  const inFlight = Array.isArray(runtime?.in_flight)
    ? runtime.in_flight.filter(Boolean).map(String)
    : [];
  const activeTurns = _normaliseActiveTurns(runtime?.active_turns);
  const running = new Set(inFlight);
  for (const turn of activeTurns) running.add(turn.actor);
  return {
    inFlight,
    activeTurns,
    running,
    activeRecipient: typeof runtime?.active_recipient === 'string' ? runtime.active_recipient : '',
  };
}

function _agentStatusRowState(actor, runtimeSets) {
  const id = String(actor?.id || '');
  if (runtimeSets.running.has(id)) {
    return { key: 'running', label: _agentStatusLabel('chat.agent_status.state.running', 'Running') };
  }
  if (runtimeSets.activeRecipient && runtimeSets.activeRecipient === id) {
    return { key: 'active', label: _agentStatusLabel('chat.agent_status.state.active', 'Current recipient') };
  }
  return { key: 'joined', label: _agentStatusLabel('chat.agent_status.state.joined', 'Joined') };
}

function _renderAgentStatusPanelHtml(snapshot) {
  const actors = Array.isArray(snapshot?.actors) ? snapshot.actors : [];
  const runtime = snapshot?.runtime || {};
  const runtimeSets = _agentStatusRuntimeSets(runtime);
  const byId = new Map();
  for (const actor of actors) {
    if (actor && actor.id && (actor.kind === 'commander' || actor.kind === 'agent')) {
      byId.set(String(actor.id), actor);
    }
  }
  for (const actorId of runtimeSets.running) {
    if (!byId.has(actorId)) {
      byId.set(actorId, {
        kind: actorId === 'commander' ? 'commander' : 'agent',
        id: actorId,
        name: actorId === 'commander' ? _agentStatusLabel('chat.agent_status.commander', 'Commander') : actorId,
      });
    }
  }
  if (runtimeSets.activeRecipient && !byId.has(runtimeSets.activeRecipient)) {
    byId.set(runtimeSets.activeRecipient, {
      kind: runtimeSets.activeRecipient === 'commander' ? 'commander' : 'agent',
      id: runtimeSets.activeRecipient,
      name: runtimeSets.activeRecipient === 'commander'
        ? _agentStatusLabel('chat.agent_status.commander', 'Commander')
        : runtimeSets.activeRecipient,
    });
  }
  const displayActors = Array.from(byId.values())
    .sort((a, b) => {
      if (a.id === 'commander') return -1;
      if (b.id === 'commander') return 1;
      return _agentStatusActorName(a).localeCompare(_agentStatusActorName(b));
    });
  const agentCount = displayActors.filter((actor) => actor.kind === 'agent').length;
  const runningCount = displayActors.filter((actor) => runtimeSets.running.has(String(actor.id || ''))).length;
  const summary = _agentStatusLabel('chat.agent_status.summary', '{running} running · {agents} agents', {
    running: runningCount,
    agents: agentCount,
  });
  const source = _agentStatusLabel(
    'chat.agent_status.source_note',
    'Status is based on runtime in_flight / active_turns, not on message text.',
  );
  const rows = displayActors.map((actor) => {
    const state = _agentStatusRowState(actor, runtimeSets);
    const id = String(actor.id || '');
    const activeTurn = runtimeSets.activeTurns.find((turn) => turn.actor === id);
    const details = [
      actor.kind === 'commander'
        ? _agentStatusLabel('chat.agent_status.kind.commander', 'Commander')
        : _agentStatusLabel('chat.agent_status.kind.agent', 'Agent'),
      activeTurn?.turn_id ? _agentStatusLabel('chat.agent_status.turn_id', 'turn {id}', { id: activeTurn.turn_id }) : '',
      runtimeSets.activeRecipient === id ? _agentStatusLabel('chat.agent_status.floor', 'receives next message') : '',
    ].filter(Boolean).join(' · ');
    const commanderAvatar = actor.kind === 'commander' && typeof _commanderAvatar === 'function'
      ? _commanderAvatar()
      : { icon: '', color: '' };
    const avatar = actor.kind === 'commander'
      ? renderAvatarHtml(commanderAvatar.icon, commanderAvatar.color, { size: 24, seed: 'commander', extraClass: 'agent-status-avatar' })
      : renderAvatarHtml(actor.icon, actor.color, { size: 24, seed: id || 'agent', extraClass: 'agent-status-avatar' });
    return `<div class="agent-status-row is-${escapeHtml(state.key)}" data-agent-status-actor="${escapeHtml(id)}">
      ${avatar}
      <div class="agent-status-row-main">
        <div class="agent-status-row-name">${escapeHtml(_agentStatusActorName(actor))}</div>
        <div class="agent-status-row-meta">${escapeHtml(details)}</div>
      </div>
      <span class="agent-status-pill is-${escapeHtml(state.key)}">${escapeHtml(state.label)}</span>
    </div>`;
  }).join('');
  const empty = _agentStatusLabel('chat.agent_status.empty', 'No agents have joined this conversation yet.');
  return `<div class="agent-status-popover-head">
    <div>
      <div class="agent-status-popover-title">${escapeHtml(_agentStatusLabel('chat.agent_status.title', 'Agent status'))}</div>
      <div class="agent-status-popover-summary">${escapeHtml(summary)}</div>
    </div>
    ${uiIconButton({ label: _agentStatusLabel('common.close', 'Close'), icon: 'x', className: 'agent-status-close', attrs: { 'data-agent-status-close': '' } })}
  </div>
  <div class="agent-status-source">${escapeHtml(source)}</div>
  <div class="agent-status-list">${rows || `<div class="agent-status-empty">${escapeHtml(empty)}</div>`}</div>`;
}

async function _loadAgentStatusSnapshot(cid) {
  if (!cid) return { actors: [], runtime: {} };
  const [membersRes, runtimeRes] = await Promise.all([
    apiFetch(_membersRequestUrl(cid)).then((res) => res.json()).catch(() => null),
    apiFetch(`/api/conversations/${encodeURIComponent(cid)}/runtime`).then((res) => res.json()).catch(() => null),
  ]);
  const actors = membersRes?.ok && Array.isArray(membersRes.actors)
    ? membersRes.actors
    : (_groupMembersCache.get(cid) || []);
  if (Array.isArray(actors)) _groupMembersCache.set(cid, actors);
  return { actors, runtime: runtimeRes && runtimeRes.ok !== false ? runtimeRes : {} };
}

function _ensureAgentStatusPopover() {
  if (_agentStatusPopover && _agentStatusPopover.parentElement) return _agentStatusPopover;
  const panel = document.createElement('div');
  panel.id = 'agent-status-popover';
  panel.className = 'agent-status-popover';
  panel.hidden = true;
  panel.addEventListener('click', (ev) => {
    const close = ev.target && ev.target.closest ? ev.target.closest('[data-agent-status-close]') : null;
    if (close) _closeAgentStatusPopover();
  });
  document.body.appendChild(panel);
  _agentStatusPopover = panel;
  return panel;
}

function _positionAgentStatusPopover(anchor) {
  if (!_agentStatusPopover || !anchor || !anchor.getBoundingClientRect) return;
  const rect = anchor.getBoundingClientRect();
  const width = 360;
  const left = Math.max(12, Math.min(window.innerWidth - width - 12, rect.right - width));
  _agentStatusPopover.style.left = `${left}px`;
  _agentStatusPopover.style.top = `${Math.min(window.innerHeight - 80, rect.bottom + 8)}px`;
}

function _closeAgentStatusPopover() {
  if (_agentStatusPopover) _agentStatusPopover.hidden = true;
  _agentStatusPopoverCid = '';
  const btn = document.getElementById('chat-agent-status-btn');
  if (btn) {
    btn.classList.remove('is-active');
    btn.setAttribute('aria-expanded', 'false');
  }
}

async function _openAgentStatusPopover(anchor, cid) {
  if (!cid) return;
  const panel = _ensureAgentStatusPopover();
  _agentStatusPopoverCid = cid;
  anchor?.classList?.add('is-active');
  anchor?.setAttribute?.('aria-expanded', 'true');
  panel.hidden = false;
  panel.innerHTML = `<div class="agent-status-loading">${escapeHtml(_agentStatusLabel('chat.agent_status.loading', 'Loading agent status…'))}</div>`;
  _positionAgentStatusPopover(anchor);
  try {
    const snapshot = await _loadAgentStatusSnapshot(cid);
    if (_agentStatusPopoverCid !== cid) return;
    panel.innerHTML = _renderAgentStatusPanelHtml(snapshot);
    _positionAgentStatusPopover(anchor);
  } catch (err) {
    panel.innerHTML = `<div class="agent-status-empty is-error">${escapeHtml(_agentStatusLabel('chat.agent_status.load_failed', 'Could not load agent status'))}</div>`;
  }
}

function _toggleAgentStatusPopover(anchor) {
  const cid = currentCid;
  if (!cid) return;
  if (_agentStatusPopover && !_agentStatusPopover.hidden && _agentStatusPopoverCid === cid) {
    _closeAgentStatusPopover();
    return;
  }
  void _openAgentStatusPopover(anchor, cid);
}

function _bindChatHeaderActions() {
  const agentStatusBtn = document.getElementById('chat-agent-status-btn');
  const menuBtn = document.getElementById('chat-header-menu-btn');
  const titleInput = document.getElementById('chat-header-title-input');
  if (agentStatusBtn && agentStatusBtn.dataset.bound !== '1') {
    agentStatusBtn.dataset.bound = '1';
    agentStatusBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!currentCid) return;
      if (window.ConversationInfo && typeof window.ConversationInfo.openCollaboration === 'function') {
        window.ConversationInfo.openCollaboration(currentCid);
        return;
      }
      if (window.ConversationInfo && typeof window.ConversationInfo.openAndSetTab === 'function') {
        window.ConversationInfo.openAndSetTab('collaboration');
        return;
      }
      _toggleAgentStatusPopover(agentStatusBtn);
    });
  }
  if (menuBtn && menuBtn.dataset.bound !== '1') {
    menuBtn.dataset.bound = '1';
    menuBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!currentCid) return;
      _openConversationActionMenu(menuBtn, currentCid, { renameInHeader: true });
    });
  }
  if (titleInput && titleInput.dataset.bound !== '1') {
    titleInput.dataset.bound = '1';
    if (typeof window.bindNameLimitControl === 'function') window.bindNameLimitControl(titleInput);
    let committing = false;
    const commit = async (accept) => {
      if (committing) return;
      const cid = _conversationHeaderRenameCid;
      if (!cid) return;
      committing = true;
      const next = _normaliseConversationTitle(titleInput.value);
      if (!accept || !next) {
        _cancelConversationHeaderRename(cid);
        committing = false;
        return;
      }
      const ok = await _saveConversationTitle(cid, next);
      committing = false;
      if (!ok && _conversationHeaderRenameCid === cid) {
        titleInput.focus();
        titleInput.select();
      }
    };
    titleInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); commit(true); }
      else if (e.key === 'Escape') { e.preventDefault(); commit(false); }
    });
    titleInput.addEventListener('blur', () => commit(true));
  }
  _refreshChatHeader();
}

if (typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _bindChatHeaderActions, { once: true });
  } else {
    _bindChatHeaderActions();
  }
}

// Legacy text helpers still recognize a leading `@<name>` token for old
// queued/retry shapes. Current composer submission identity comes only from
// recipient fields and chooser-created mention sidecars.
const _LEADING_MENTION_RE = /^@([A-Za-z0-9_一-鿿-]+)\s?/u;

function _normaliseRecipientSnapshot(snapshot) {
  const r = _normRecipient(snapshot);
  if (!r) return null;
  return {
    ...r,
    ...(r.kind === 'agent'
      ? { origin: r.origin === 'cli_fallback' || r.origin === 'active_floor' ? r.origin : 'user_selection' }
      : {}),
    resetFloor: snapshot && snapshot.resetFloor === true,
  };
}

function _recipientRoutingFields(snapshot) {
  const snap = _normaliseRecipientSnapshot(snapshot);
  if (!snap) return {};
  if (snap.resetFloor) {
    return {
      recipient_agent_id: 'commander',
      recipient_origin: 'user_selection',
    };
  }
  if (snap.kind !== 'agent' || !snap.id) return {};
  if (snap.origin !== 'user_selection' && snap.origin !== 'cli_fallback' && snap.origin !== 'active_floor') return {};
  return {
    recipient_agent_id: snap.id,
    recipient_origin: snap.origin,
  };
}

function _recipientSnapshotForSend(target) {
  const tg = target || 'conversation';
  const r = _activeRecipient(tg);
  const snap = _normaliseRecipientSnapshot(r) || { ..._COMMANDER, resetFloor: false };
  snap.resetFloor = tg === 'conversation'
    && !!currentCid
    && _pendingFloorResetByCid.has(currentCid);
  return snap;
}

function _takeRecipientSnapshotForSend(target) {
  const tg = target || 'conversation';
  const snap = _recipientSnapshotForSend(tg);
  if (tg === 'conversation' && currentCid && snap.resetFloor) {
    _pendingFloorResetByCid.delete(currentCid);
  }
  return snap;
}

function _recipientPrefixName(r) {
  if (!r || r.kind !== 'agent' || !r.id) return '';
  let display = '';
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const a = _agentsCache.find((x) => x && x.agent_id === r.id);
    if (a && a.name) display = a.name;
  }
  return display || r.name || r.id;
}

function _applyRecipientPrefixWithSnapshot(raw, snapshot) {
  const text = String(raw || '');
  const snap = _normaliseRecipientSnapshot(snapshot);
  if (!snap) return raw;
  if (snap.resetFloor) return raw;
  // Composer selections are sent as structured routing fields. Keep the
  // user's visible text untouched; manually typed/pasted display names are
  // presentation text only on current submissions.
  if (snap.kind === 'agent' && snap.id) return raw;
  return raw;
}

function applyRecipientPrefix(raw, target, opts = {}) {
  if (opts && opts.recipientSnapshot) {
    return _applyRecipientPrefixWithSnapshot(raw, opts.recipientSnapshot);
  }
  const tg = target || 'conversation';
  const text0 = String(raw || '');
  // One-shot floor reset: user returned to the commander while handed off.
  // Inject `@commander` so the server resets the floor, then disarm.
  if (tg === 'conversation' && currentCid && _pendingFloorResetByCid.has(currentCid)) {
    _pendingFloorResetByCid.delete(currentCid);
    if (!_LEADING_MENTION_RE.exec(text0)) {
      const sep = /^>/.test(text0) ? '\n' : ' ';
      return '@commander' + sep + text0;
    }
    return text0;
  }
  const r = _activeRecipient(tg);
  if (r.kind !== 'agent' || !r.id) return raw;
  const text = String(raw || '');
  if (_LEADING_MENTION_RE.exec(text)) return text;
  // Resolve from the live registry by id — `r.name` is a localStorage
  // snapshot taken at picker time, so a rename leaves it stale and the
  // outgoing `@<token>` would still carry the old name. Fall back to the
  // snapshot when the registry doesn't know the agent (deleted), then to
  // the id as last resort.
  const display = _recipientPrefixName(r);
  const tag = '@' + String(display);
  // When the raw body starts with a blockquote (e.g. the quote-reply prefix
  // injected by applyQuotePrefix), use a newline separator so the @-mention
  // ends up on its own line — markdown only treats `>` as a blockquote when
  // it sits at column 0, and `@AgentB > ...` on one line collapses the
  // blockquote into plain prose. Plain-text bodies keep the original space.
  const sep = /^>/.test(text) ? '\n' : ' ';
  return tag + sep + text;
}

if (typeof window !== 'undefined') {
  const initChip = () => { _renderRecipientChip(); _renderQuotePreview(); };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initChip, { once: true });
  } else {
    initChip();
  }
  window.addEventListener('i18n-change', () => { _renderRecipientChip(); _renderQuotePreview(); });
}

// ─── Group-chat translation layer ─────────────────────────────────────────
// Backend now stores GroupMessage{ id, ts, from, to, mentions?, text, ... }.
// Renderer's existing bubble code expects MessageRecord{ role, content, time }.
// Translate at read/stream boundary so we don't have to rewrite every render
// path. `from === 'user'` → role=user; otherwise role=assistant with a
// "from-name" label rendered as a header chip on the bubble.
const GROUP_RESERVED = new Set(['user', 'commander']);

// Commander avatar preference, lazy-loaded cache. Used by the chat row
// renderer — fire one IPC before the first render, then refresh this
// cache on every subsequent update. `null` = not loaded / unavailable;
// the render layer falls back to the default itself.
let _commanderAvatarCache = null;
function _normalizeCommanderAvatar(avatar) {
  const fallback = (typeof COMMANDER_DEFAULT !== 'undefined' && COMMANDER_DEFAULT)
    ? COMMANDER_DEFAULT
    : { icon: 'crown', color: 'gold' };
  return {
    icon: fallback.icon || 'crown',
    color: avatar?.color || fallback.color || 'gold',
  };
}
function _commanderAvatar() {
  return _commanderAvatarCache || _normalizeCommanderAvatar(null);
}
async function _ensureCommanderAvatarLoaded() {
  if (_commanderAvatarCache) return _commanderAvatarCache;
  try {
    const res = await window.cogseed.invoke('prefs.getCommanderAvatar');
    if (res?.ok && res.avatar) {
      _commanderAvatarCache = _normalizeCommanderAvatar(res.avatar);
    }
  } catch (_) { /* fall back to default */ }
  return _commanderAvatarCache || _normalizeCommanderAvatar(null);
}
function setCommanderAvatarCache(avatar) {
  if (avatar && avatar.color) {
    _commanderAvatarCache = _normalizeCommanderAvatar(avatar);
  }
}
function _isAgentActor(fromId) {
  return !!fromId && !GROUP_RESERVED.has(String(fromId));
}

function _isActorDetailTarget(fromId) {
  const id = String(fromId || '');
  return id === 'commander' || _isAgentActor(id);
}

function _actorLinkAttrs(fromId) {
  return _isActorDetailTarget(fromId)
    ? ` data-actor-agent-id="${escapeHtml(String(fromId))}" role="button" tabindex="0"`
    : '';
}

async function _openActorAgentDetail(actorId) {
  const aid = String(actorId || '').trim();
  if (!_isActorDetailTarget(aid)) return;
  if (window.Monitor) (() => {})('message_actor_open', { agent_id: aid });
  setView('agents');
  if (aid === 'commander') {
    if (typeof _showAgentsDetailView === 'function') await _showAgentsDetailView('commander');
    else if (typeof selectAgent === 'function') await selectAgent('commander');
    return;
  }
  try {
    const res = await apiFetch(`/api/agents/${encodeURIComponent(aid)}`);
    const data = await res.json();
    if (!data?.ok || !data?.agent) {
      // Agent was deleted / renamed / never installed under this uid — the
      // user clicked the actor header and landed on the Agents tab with no
      // detail panel. Tell them why instead of silently dropping the click.
      _convLog.warn('open message actor: agent not found', { agent_id: aid });
      try { await uiAlert(t('agents.agent_not_found')); } catch (_) {}
      return;
    }
  } catch (err) {
    const msg = String(err && err.message || err);
    _convLog.warn('open message actor failed', { agent_id: aid, error: msg });
    try { await uiAlert(t('chat.unknown_error') + ': ' + msg); } catch (_) {}
    return;
  }
  if (typeof _showAgentsDetailView === 'function') await _showAgentsDetailView(aid);
  else if (typeof selectAgent === 'function') await selectAgent(aid);
}

function _hydrateActorHeaderLinks(root) {
  if (!root) return;
  const links = root.querySelectorAll('[data-actor-agent-id]');
  for (const el of links) {
    if (el.dataset.actorLinkBound === '1') continue;
    el.dataset.actorLinkBound = '1';
    if (!el.hasAttribute('role')) el.setAttribute('role', 'button');
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      _openActorAgentDetail(el.dataset.actorAgentId);
    });
    el.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      _openActorAgentDetail(el.dataset.actorAgentId);
    });
  }
}

function _decorateActorHeader(root, actorId) {
  if (!root) return;
  const aid = String(actorId || '');
  const linkable = _isActorDetailTarget(aid);
  const targets = [
    root.querySelector('.chat-msg-header .chat-msg-from'),
    root.querySelector('.chat-msg-header .avatar-circle'),
  ].filter(Boolean);
  for (const el of targets) {
    if (linkable) {
      el.dataset.actorAgentId = aid;
      el.classList.add('is-agent-link');
      if (el.classList.contains('avatar-circle')) el.classList.add('is-clickable');
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
    } else {
      delete el.dataset.actorAgentId;
      el.classList.remove('is-agent-link');
      if (el.classList.contains('avatar-circle')) el.classList.remove('is-clickable');
      el.removeAttribute('role');
      el.removeAttribute('tabindex');
      delete el.dataset.actorLinkBound;
    }
  }
  if (linkable) _hydrateActorHeaderLinks(root);
}

/** Render the message row avatar. `fromId` is known to be non-'user'. */
function _renderActorAvatarHtml(fromId) {
  if (fromId === 'commander') {
    const a = _commanderAvatar();
    return renderAvatarHtml(a.icon, a.color, { size: 28, seed: 'commander' });
  }
  // The global agents registry takes priority — it's always the current
  // truth. The per-group member cache is just a join-time snapshot and
  // does not follow rename / avatar changes, so it serves as fallback
  // for legacy conversations whose agent has since been deleted from
  // the registry.
  let icon, color;
  // Full agent record from the global registry — also drives the CLI-letter
  // treatment below so the message header matches the AI team card exactly.
  let agent;
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const a = _agentsCache.find((x) => x && x.agent_id === fromId);
    if (a) { icon = a.icon; color = a.color; agent = a; }
  }
  if (!icon || !color) {
    const members = _groupMembersCache.get(currentCid);
    if (members) {
      const m = members.find((x) => x.id === fromId);
      if (m) { icon = icon || m.icon; color = color || m.color; }
    }
  }
  // P3394 external peers get the 'users' (interop) icon instead of the
  // generic 'bot', so a third-party agent (Hermes, …) is visually distinct
  // from local agents. Color stays seed-derived per agent_id.
  if (!icon && typeof fromId === 'string' && fromId.startsWith('p3394_')) {
    icon = 'users';
  }
  return renderAvatarHtml(icon, color, {
    size: 28,
    seed: fromId || 'agent',
    clickable: _isActorDetailTarget(fromId),
    dataAttrs: _isActorDetailTarget(fromId) ? { 'actor-agent-id': String(fromId) } : {},
    // 与 AI 团队卡片一致：外接 CLI agent 显示名称首字母而不是图标
    letter: (typeof _isExternalCliAgent === 'function' && agent && _isExternalCliAgent(agent))
      ? (agent.name || '')
      : '',
  });
}
/** Resolve an actor id (commander / user / agent_id) to a human-readable
 *  display name. **Never returns the raw agent_id** — UI shouldn't expose
 *  hex strings to the user. Global registry is checked first so renames
 *  reflect immediately in old conversations; per-conv roster (a join-time
 *  snapshot) is the fallback for agents the registry no longer knows about
 *  (deleted agents whose old chats still need a label). */
function _groupActorLabel(fromId) {
  if (fromId === 'user') return null;
  if (fromId === 'commander') return t('chat.from_commander');
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const a = _agentsCache.find((x) => x && x.agent_id === fromId);
    if (a && a.name) return a.name;
  }
  const cached = _groupMembersCache.get(currentCid);
  if (cached) {
    const a = cached.find((x) => x.id === fromId);
    if (a && a.name) return a.name;
  }
  // A2A 对端助理：名册还没到时先给「对方助理」，chip 会在名册刷新后升级成
  // 「X 的助理」——用通用「智能体」会让跨方回答看起来像本地智能体说的。
  if (typeof fromId === 'string' && fromId.startsWith('a2a_')) {
    // 对端助理 / 来访者：同一个前缀，两种身份，别都读成「助理」。
    return fromId.endsWith('_assistant') ? t('a2a.peer_assistant_generic') : t('a2a.visitor_generic');
  }
  // Last resort: never leak the id. Show a neutral placeholder; the chip
  // will repaint as soon as the cache catches up (state_changed handler
  // refreshes _groupMembersCache).
  return t('chat.from_agent_unknown');
}
const _groupMembersCache = new Map(); // cid → Actor[]

/** Upgrade sender chips that were painted while the roster cache was stale.
 *  A P3394 peer can speak the same tick it joins the roster, so its first
 *  bubbles may show the id-derived fallback name; once members.json is
 *  cached, repaint those chips (name + avatar) in place. */
function _repaintPendingActorHeaders(cid) {
  const container = document.getElementById('chat-history');
  if (!container) return;
  const pending = container.querySelectorAll('[data-actor-pending="1"]');
  if (!pending.length) return;
  for (const bubble of pending) {
    const actorId = String(bubble.dataset.fromActor || '');
    if (!actorId) { delete bubble.dataset.actorPending; continue; }
    const label = _knownGroupActorLabel(cid, actorId);
    if (!label) continue; // cache still missing this actor — retry on next refresh
    const chip = bubble.querySelector('.chat-msg-from');
    if (chip) chip.textContent = label;
    const header = bubble.querySelector('.chat-msg-header');
    if (header) {
      const avatarSlot = header.querySelector('.avatar-circle');
      const fresh = _renderActorAvatarHtml(actorId);
      if (avatarSlot) avatarSlot.outerHTML = fresh;
      else header.insertAdjacentHTML('afterbegin', fresh);
    }
    delete bubble.dataset.actorPending;
  }
}
      /** M1: seed the composer's own member list from the backend roster.
       *  The composer keeps `chat.membersByCid` in localStorage and that list is what
       *  `_composerMemberPayload` sends as `member_agent_ids`; the backend
       *  members.json is authoritative, so unknown agents are added here (idempotent). */
      function _seedComposerFromBackendActors(actors, { addMissingMembers = true } = {}) {
        if (!Array.isArray(actors) || !window.composerMembers) return;
        // Roster events may precede the host's accepted receipt. The canonical
        // cache/header can update now, but must not rewrite the submitted draft
        // (and its nested recipient/model settings) before it is consumed.
        if (_deferComposerRosterUntilAcceptance(actors, { addMissingMembers })) return;
        const cm = window.composerMembers;
        if (typeof cm.addMember !== 'function' || typeof cm.getMembers !== 'function') return;
        const existing = cm.getMembers('conversation') || [];
        const have = new Set(existing.map((m) => `${m.kind || m.type || 'agent'}:${m.id}`));
        // The bottom member bar and tooltip read composer selections, not the
        // roster cache. Refresh labels by the same stable agent key; leave the
        // selection/order and structured draft mentions untouched.
        const names = new Map(actors.filter(actor => actor && actor.id && actor.name)
          .map(actor => [String(actor.id), actor.name]));
        let renamed = false;
        const refreshed = existing.map(member => {
          if ((member.kind || member.type || 'agent') !== 'agent') return member;
          const name = names.get(member.id);
          if (!name || name === member.name) return member;
          renamed = true;
          return { ...member, name };
        });
        if (renamed && typeof cm.setMembers === 'function') {
          // Names are display data, not a member/recipient choice. The silent
          // shared setter preserves selection/config and emits no draft edit.
          cm.setMembers('conversation', refreshed, { silent: true });
          _renderRecipientChip('conversation');
        }
        // Contact renames preserve the user's selection, including exclusions.
        if (!addMissingMembers) return;
        for (const actor of actors) {
          const id = String(actor && actor.id ? actor.id : '').trim();
          if (!id || id === 'commander' || id === 'user') continue;
          if (have.has(`agent:${id}`)) continue;
          try {
            cm.addMember('conversation', { kind: 'agent', id, name: actor.name || id });
          } catch (_) { /* non-fatal: composer stays usable */ }
        }
      }


async function _refreshGroupMembers(cid, { addMissingMembers = true } = {}) {
  if (!cid) return [];
  // Canonical roster reads may outlive submit acceptance. Their UI update
  // still belongs to the draft that requested it, never a later user edit.
  const composerFence = cid === currentCid ? window.composerDraftState?.capture('conversation') : null;
  try {
    const res = await apiFetch(_membersRequestUrl(cid));
    const data = await res.json();
    if (data?.ok && Array.isArray(data.actors)) {
      _groupMembersCache.set(cid, data.actors);
      if (cid === currentCid && typeof _personalBotPane !== 'undefined' && _personalBotPane.cid === cid
          && typeof _pbRenderPane === 'function') _pbRenderPane();
      _refreshActorPlaceholders(cid);
      _repaintPendingActorHeaders(cid);
      // Sidebar badge stack reads from this same cache as a live overlay
      // on top of the backend snapshot; repaint so a freshly @-mentioned
      // agent shows up in the row before the next loadConversations lands.
      // （行内徽标已按设计空化：_updateConvSidebarBadge 现在只刷新全局运行
      // chip + 当前会话头，这也是本会话应有的重绘入口。）
      _updateConvSidebarBadge(cid);
      // Chat header's actor stack reads from the same cache. Without this
      // call the header's avatars don't appear on first open (the
      // `onEnterConversationView → _refreshChatHeader` call fires before
      // this async fetch lands), and stale ones don't repaint after `@`.
      if (cid === currentCid) {
        try { _refreshChatHeader(); } catch (_) { /* not yet bound */ }
      }
      // Roster change can flip the inline "create agent" button visibility:
      // a freshly @-mentioned agent joins members.json before it streams a
      // reply, and the button must hide as soon as that happens.
      if (cid === currentCid) {
        try { _ensureConvCreateAgentInline(); } catch (_) { /* non-fatal */ }
      }
      if (cid === currentCid && (!window.composerDraftState
          || window.composerDraftState.owns('conversation', composerFence))) {
        _seedComposerFromBackendActors(data.actors, { addMissingMembers });
      }
      return data.actors;
    }
  } catch (_) { /* non-fatal */ }
  return _groupMembersCache.get(cid) || [];
}

function _rememberGroupActor(cid, actor) {
  if (!cid || !actor || !actor.id) return;
  const existing = _groupMembersCache.get(cid) || [];
  const idx = existing.findIndex((x) => x && x.id === actor.id);
  const next = existing.slice();
  if (idx >= 0) next[idx] = { ...next[idx], ...actor };
  else next.push(actor);
  _groupMembersCache.set(cid, next);
  _refreshActorPlaceholders(cid, actor.id);
  _repaintPendingActorHeaders(cid);
  if (cid === currentCid) {
    try { _refreshChatHeader(); } catch (_) { /* not yet bound */ }
  }
}

// Read-side normalizer: jsonl records written before the multi-edit
// migration carry singular `created_agent`; new ones carry plural
// `created_agents`. Returns the array, or `null` when neither field is set.
function _normalizeCreatedAgents(gm) {
  if (!gm) return null;
  if (Array.isArray(gm.created_agents) && gm.created_agents.length) return gm.created_agents;
  if (gm.created_agent && gm.created_agent.agent_id) return [gm.created_agent];
  return null;
}
function _normalizeCreatedSkills(gm) {
  if (!gm) return null;
  if (Array.isArray(gm.created_skills) && gm.created_skills.length) return gm.created_skills;
  if (gm.created_skill && gm.created_skill.skill_id) return [gm.created_skill];
  return null;
}

function _groupMessageSystemKind(gm) {
  const explicit = String(gm?.system_kind || gm?._system_kind || '');
  if (explicit) return explicit;
  // Compatibility for interruption rows written by the first release that
  // persisted them without an explicit discriminator. `model_text` is a
  // stable host-authored English protocol string regardless of UI locale.
  const modelText = String(gm?.model_text || '');
  if (modelText.startsWith('The previous assistant run was interrupted by an application exit or crash')) {
    return 'reply_interrupted';
  }
  // Compatibility for review replies persisted before the system_kind tag:
  // a commander message whose body is exactly a <kstar-review> block is a
  // host-internal self-evolution signal and must not render as a bubble.
  if (String(gm?.text || '').trim().startsWith('<kstar-review>')) {
    return 'kstar_review';
  }
  return '';
}

// An interruption status is useful while the old turn is genuinely stopped.
// Once the same actor continues without another visible user message, the
// status has been superseded and must not remain as a second assistant bubble.
// Keep this record-level pass shared by cold history, polling and reconcile so
// those paths agree about which persisted rows should have DOM nodes.
function _collapseSupersededInterruptionRecords(records) {
  if (!Array.isArray(records) || !records.length) return [];
  const out = [];
  const pendingByActor = new Map();
  for (const gm of records) {
    if (!gm) continue;
    // Host-internal KStar review replies are self-evolution signals, not
    // user-facing content. Keep them in the persisted stream (closure and
    // agent visibility still read them) but never render them as bubbles.
    if (_groupMessageSystemKind(gm) === 'kstar_review') continue;
    const actor = String(gm.from || gm._from || '');
    const isUser = actor === 'user' || gm.role === 'user';
    if (isUser) {
      pendingByActor.clear();
      out.push(gm);
      continue;
    }
    if (_groupMessageSystemKind(gm) === 'reply_interrupted') {
      const previousIndex = pendingByActor.get(actor);
      if (previousIndex !== undefined) out[previousIndex] = null;
      pendingByActor.set(actor, out.length);
      out.push(gm);
      continue;
    }
    const supersededIndex = pendingByActor.get(actor);
    if (supersededIndex !== undefined) {
      out[supersededIndex] = null;
      pendingByActor.delete(actor);
    }
    out.push(gm);
  }
  return out.filter(Boolean);
}

function _projectionReceiptForMessage(message) {
  return message?.projection_receipt?.projectionId
    && message?.projection_receipt?.authorization === 'model_selected'
    ? message.projection_receipt
    : null;
}

function _projectionIdsFromCitations(citations) {
  const ids = [];
  const seen = new Set();
  for (const citation of Array.isArray(citations) ? citations : []) {
    const id = String(citation?.projection_id || citation?.projectionId || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function _findProjectionSidecar(container, message) {
  if (!container || typeof container.querySelector !== 'function') return null;
  for (const projectionId of _projectionIdsFromCitations(message?.recall_citations)) {
    try {
      const sidecar = container.querySelector(
        `.chat-message[data-recall-projection-id="${CSS.escape(projectionId)}"]`,
      );
      if (sidecar) return { projectionId, sidecar };
    } catch (_) {
      // A malformed persisted id must not break the whole conversation render.
    }
  }
  return null;
}

function _shouldSuppressProjectionTransportProse(message, coalescedProjectionCard) {
  return Boolean(
    message?.recall_projection_card?.projectionId
      && message.recall_projection_card.authorization === 'model_selected'
      && !coalescedProjectionCard,
  );
}

function _groupMsgToLegacy(gm) {
  if (!gm || typeof gm !== 'object') return gm;
  if (gm.role !== undefined) return gm; // already legacy shape
  const fromId = String(gm.from || 'user');
  const role = fromId === 'user' ? 'user' : 'assistant';
  // Prepend a "from-name" header so user can tell who sent each message.
  // Skip for `user` (their own messages) and `commander` (default reply
  // source — labeling every commander msg is noise; UI accent color tells).
  let body = String(gm.text || '');
  let label = '';
  if (fromId !== 'user' && fromId !== 'commander') {
    label = _groupActorLabel(fromId) || fromId;
  }
  const out = {
    role,
    content: body,
    time: gm.ts || new Date().toISOString(),
    _from: fromId,
    _msg_id: gm.id,
    ...(gm.run_id?{run_id:gm.run_id}:{}),
    ...(gm.task_learning_deny_refs!==undefined?{task_learning_deny_refs:gm.task_learning_deny_refs}:{}),
    ...(gm.task_learning_unresolved?{task_learning_unresolved:true}:{}),
    ...(gm.model_text ? { model_text: gm.model_text } : {}),
    ...(label ? { _from_label: label } : {}),
    ...(Array.isArray(gm.attachments) && gm.attachments.length ? { attachments: gm.attachments } : {}),
    ...(Array.isArray(gm.produced) && gm.produced.length ? { produced: gm.produced } : {}),
    ...(Array.isArray(gm.references) && gm.references.length ? { references: gm.references } : {}),
    ...(Array.isArray(gm.space_asset_refs) && gm.space_asset_refs.length ? { space_asset_refs: gm.space_asset_refs } : {}),
    ...(gm.form ? { form: gm.form } : {}),
    ...(_normalizeCreatedAgents(gm) ? { created_agents: _normalizeCreatedAgents(gm) } : {}),
    ...(_normalizeCreatedSkills(gm) ? { created_skills: _normalizeCreatedSkills(gm) } : {}),
    ...(Array.isArray(gm.artifacts) && gm.artifacts.length ? { artifacts: gm.artifacts } : {}),
    ...(Array.isArray(gm.cognition_save_receipts) && gm.cognition_save_receipts.length ? { cognition_save_receipts: gm.cognition_save_receipts } : {}),
    ...(Array.isArray(gm.recall_citations) && gm.recall_citations.length ? { recall_citations: gm.recall_citations } : {}),
    ...(gm.recall_fallback ? { recall_fallback: gm.recall_fallback } : {}),
    ...(Array.isArray(gm.marketplace_requests) && gm.marketplace_requests.length ? { marketplace_requests: gm.marketplace_requests } : {}),
    ...(Array.isArray(gm.wake_requests) && gm.wake_requests.length ? { wake_requests: gm.wake_requests } : {}),
    ...(gm.kstar_review_card ? { kstar_review_card: gm.kstar_review_card } : {}),
    ...(gm.recall_projection_card ? { recall_projection_card: gm.recall_projection_card } : {}),
    ...(gm.projection_receipt ? { projection_receipt: gm.projection_receipt } : {}),
    ...(typeof gm.welcome_carry === 'string' && gm.welcome_carry ? { welcome_carry: gm.welcome_carry } : {}),
    ...(typeof gm.welcome_resume === 'string' && gm.welcome_resume ? { welcome_resume: gm.welcome_resume } : {}),
    ...(gm.welcome_pending === true ? { welcome_pending: true } : {}),
    ...(gm.imported_seed === true ? { imported_seed: true } : {}),
    ...(gm.plan_announcement ? { _plan_announcement: true } : {}),
    ...(Array.isArray(gm.process) && gm.process.length ? { process: gm.process } : {}),
    ...(gm.metrics ? { metrics: gm.metrics } : {}),
    ...(gm.exec_meta ? { exec_meta: gm.exec_meta } : {}),
    ...(gm.run_id ? { run_id: gm.run_id } : {}),
    ...(gm.run_summary ? { run_summary: gm.run_summary } : {}),
    ...(gm.turn_id ? { _turn_id: gm.turn_id } : {}),
    ...(gm.turn_end === true ? { _turn_end: true } : {}),
    ...(gm.terminal_status ? { terminal_status: gm.terminal_status } : {}),
    ...(gm.failure_kind ? { failure_kind: gm.failure_kind } : {}),
    ...(gm.failure_code ? { failure_code: gm.failure_code } : {}),
    ...(_groupMessageSystemKind(gm) ? { _system_kind: _groupMessageSystemKind(gm) } : {}),
    ...(Number.isSafeInteger(gm._history_index) ? { _history_index: gm._history_index } : {}),
  };
  return out;
}

function _hashRenderText(text) {
  const s = String(text || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function _groupMessageRenderSignature(message) {
  if (!message || typeof message !== 'object') return '';
  const from = String(message.from || message._from || '');
  const rawText = message.text != null ? message.text : message.content;
  const text = String(rawText || '').trim();
  if (!from || !text) return '';
  const ts = _msTs(message.ts || message.time);
  return `${from}:${ts}:${_hashRenderText(text)}`;
}

function _stampRenderedGroupMessage(el, message) {
  if (!el || !message) return;
  const sig = _groupMessageRenderSignature(message);
  if (sig) el.dataset.groupMsgSig = sig;
}

function _syncRenderedGroupMessageIdentity(el, message) {
  if (!el || !message) return;
  const msgId = message.id || message._msg_id;
  if (msgId && !el.dataset.msgId) el.dataset.msgId = String(msgId);
  const from = message.from || message._from;
  if (from && !el.dataset.fromActor) el.dataset.fromActor = String(from);
  const turnId = message.turn_id || message.turnId || message._turn_id;
  if (turnId && !el.dataset.turnId) el.dataset.turnId = String(turnId);
  const systemKind = message.system_kind || message._system_kind;
  if (systemKind && !el.dataset.systemKind) el.dataset.systemKind = String(systemKind);
  const failureKind = message.failure_kind || message._failure_kind;
  if (failureKind) el.dataset.failureKind = String(failureKind);
  const failureCode = message.failure_code || message._failure_code;
  if (failureCode) el.dataset.failureCode = String(failureCode);
  const tsInput = message.ts || message.time;
  if (tsInput) {
    el.dataset.ts = String(_msTs(tsInput));
    const parent = el.parentElement;
    if (parent && !_isTimestampPositionCorrect(parent, el)) {
      parent.removeChild(el);
      _insertByTimestamp(parent, el);
    }
  }
  _stampRenderedGroupMessage(el, message);
  _syncBubbleReferenceActionState(el);
}

function _findRenderedGroupMessage(container, message, exclude = null) {
  if (!container || !message) return null;
  const msgId = message.id || message._msg_id;
  if (msgId) {
    const existingById = container.querySelector(
      `.chat-message[data-msg-id="${CSS.escape(String(msgId))}"]`,
    );
    if (existingById && existingById !== exclude) return existingById;
  }
  const sig = _groupMessageRenderSignature(message);
  if (!sig) return null;
  const existingBySig = container.querySelector(
    `.chat-message[data-group-msg-sig="${CSS.escape(sig)}"]`,
  );
  if (existingBySig && existingBySig !== exclude) return existingBySig;
  return null;
}

function _findRenderedMessageForHistoryRecord(container, gm) {
  const el = _findRenderedGroupMessage(container, gm);
  if (el) _syncRenderedGroupMessageIdentity(el, gm);
  return el;
}

// ─── Chat attachments (pending-send pool per cid) ─────────────────────────
// User picks files via "+" → we upload them to `<cid>/` and remember them in
// this Map. On send we hand the filenames to the server; on success the list
// for that cid is cleared (per-message granularity). Each entry is
// {name, displayName?, kind, bytes, dataUrl?, sha256?, reused?}. `name` is the
// real attachment-pool filename; `displayName` is the stable composer label.

const _chatAttachments = new Map();   // cid → Array<{name, displayName?, kind, bytes, dataUrl?, sha256?, reused?}>
// cid → 自定义 chips 宿主（外部模块如 workspace 复用附件管线时指定自己的容器；
// 未设置则回落 _chatAttachHostIdFor 的默认宿主）。
const _chatAttachHostOverride = new Map();

// Draft cid used by the commander (new-chat) tab — files land in a local-only
// draft pool until the user hits send, at which point the backend adopts that
// dir into the freshly-minted conversation cid (see `adoptDraftAttachments`).
const DRAFT_CID = 'main_chat';

const CHAT_ATTACH_ACCEPT = [
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log',
  '.pdf', '.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.mp4', '.webm', '.mov', '.m4v', '.ogv',
  '.mp3', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.flac',
  '.zip',
];
// Holds the "folder snapshot" attachment name (`folder:<id>:<encoded name>`)
// the main process returns for a dropped directory. Kept apart from the
// extension list because a folder has no extension to whitelist.
const CHAT_FOLDER_REF_PREFIX = 'folder:';

const CHAT_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
const CHAT_VIDEO_EXTS = ['.mp4', '.webm', '.mov', '.m4v', '.ogv'];
const CHAT_AUDIO_EXTS = ['.mp3', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.flac'];
const COGSEED_FILE_DRAG_MIME = 'application/x-cogseed-file';

function _chatFileIconHtml(name, kind) {
  if (typeof window !== 'undefined' && typeof window.fileKindIconHtml === 'function') return window.fileKindIconHtml(name, kind);
  return '';
}

function _chatAttachExtOf(name) {
  const i = (name || '').lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
}

function _chatAttachKindFromExt(ext) {
  if (CHAT_IMAGE_EXTS.includes(ext)) return 'image';
  if (CHAT_VIDEO_EXTS.includes(ext)) return 'video';
  if (CHAT_AUDIO_EXTS.includes(ext)) return 'audio';
  if (ext === '.zip') return 'archive';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx' || ext === '.docm') return 'docx';
  if (ext === '.xlsx' || ext === '.xlsm') return 'spreadsheet';
  if (ext === '.pptx' || ext === '.pptm') return 'presentation';
  return 'text';
}

/** Decode a folder-snapshot attachment name (`folder:<id>:<encoded name>`)
 *  back to the user-facing folder name. Returns '' for any other name. */
function _chatFolderAttachmentName(value) {
  const raw = String(value || '');
  if (!raw.startsWith(CHAT_FOLDER_REF_PREFIX)) return '';
  const marker = raw.indexOf(':', CHAT_FOLDER_REF_PREFIX.length);
  if (marker < 0) return '';
  try {
    const name = decodeURIComponent(raw.slice(marker + 1));
    return name && !/[\\/\x00]/.test(name) ? name : '';
  } catch (_) { return ''; }
}

/** Kind for an attachment *name* as listed by the server — a folder snapshot
 *  has no extension, so the extension classifier alone would call it `text`. */
function _chatAttachKindForName(name) {
  return _chatFolderAttachmentName(name) ? 'folder' : _chatAttachKindFromExt(_chatAttachExtOf(name));
}

function _chatAttachTargetOf(cid) {
  if (cid === DRAFT_CID) return 'new_chat';
  if (typeof cid === 'string' && cid.startsWith('agent-edit-')) return 'agent_edit';
  if (typeof cid === 'string' && cid.startsWith('skill-edit-')) return 'skill_edit';
  return 'conversation';
}

function _chatAttachPayload(cid, files, source) {
  const list = Array.from(files || []);
  const kinds = {};
  let totalBytes = 0;
  for (const file of list) {
    const name = file && (file.name || file.path || '');
    const kind = _chatAttachKindFromExt(_chatAttachExtOf(name));
    kinds[kind] = (kinds[kind] || 0) + 1;
    totalBytes += Number((file && (file.size || file.bytes)) || 0);
  }
  return {
    source,
    target: _chatAttachTargetOf(cid),
    file_count: list.length,
    total_bytes: totalBytes,
    image_count: kinds.image || 0,
    video_count: kinds.video || 0,
    audio_count: kinds.audio || 0,
    document_count:
      (kinds.pdf || 0) + (kinds.docx || 0) + (kinds.spreadsheet || 0)
      + (kinds.presentation || 0),
    text_count: kinds.text || 0,
  };
}

function _chatAttachBaseName(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p || '');
}

function _chatAttachHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function _chatAttachSha256(buf) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle || typeof subtle.digest !== 'function') return '';
  const digest = await subtle.digest('SHA-256', buf);
  return _chatAttachHex(digest);
}

async function _chatAttachPrepareUploadFiles(cid, fileList, draftOwner = null) {
  const files = Array.from(fileList || []);
  const rejected = [];
  const prepared = [];
  const seenHashes = new Set(
    _chatAttachList(cid, draftOwner)
      .map((item) => item && item.sha256 ? `${Number(item.bytes) || 0}:${item.sha256}` : '')
      .filter(Boolean),
  );

  for (const file of files) {
    const ext = _chatAttachExtOf(file.name);
    if (!CHAT_ATTACH_ACCEPT.includes(ext)) {
      rejected.push(t('chat.attach_unsupported', { name: file.name }));
      continue;
    }

    let buf;
    let sha256 = '';
    try {
      buf = await file.arrayBuffer();
    } catch (err) {
      rejected.push(t('chat.attach_upload_fail', { name: file.name, reason: err.message || t('chat.attach_upload_generic_fail') }));
      continue;
    }
    try { sha256 = await _chatAttachSha256(buf); }
    catch (_) { sha256 = ''; }

    const key = sha256 ? `${buf.byteLength}:${sha256}` : '';
    if (key && seenHashes.has(key)) continue;
    if (key) seenHashes.add(key);
    prepared.push({ file, ext, buf, sha256 });
  }

  return { prepared, rejected };
}

// Build the `chat-media://` URL for serving an attachment's raw bytes to an
// <img> or <video>. The main-process handler enforces uid + path safety; we
// just URL-encode both path segments here.
function _chatMediaUrl(cid, name) {
  return `chat-media://cid/${encodeURIComponent(cid)}/${encodeURIComponent(name)}`;
}

function _chatAttachList(cid, draftOwner = null) {
  if (draftOwner && (draftOwner.key !== _newTaskDraftKey() || !_newTaskDraftAttachmentValid(draftOwner))) {
    return _newTaskDraftAttachmentSaved(draftOwner)?.attachments || [];
  }
  return _chatAttachments.get(cid) || [];
}

function _a2aAttachmentStateSignature(items) {
  return JSON.stringify((Array.isArray(items) ? items : []).map((item) => ({
    name: String((item && item.name) || ''),
    displayName: String((item && (item.displayName || item.name)) || ''),
    kind: String((item && item.kind) || ''),
    bytes: Math.max(0, Number((item && item.bytes) || 0)),
    status: String((item && item.status) || 'ready'),
  })));
}

function _chatAttachSet(cid, items, draftOwner = null) {
  if (draftOwner) {
    if (!_newTaskDraftAttachmentValid(draftOwner)) return;
    if (draftOwner.key !== _newTaskDraftKey()) {
      const saved = _newTaskDraftAttachmentSaved(draftOwner);
      if (saved) saved.attachments = items;
      return;
    }
  }
  const changed = _a2aAttachmentStateSignature(_chatAttachList(cid))
    !== _a2aAttachmentStateSignature(items);
  _chatAttachments.set(cid, items);
  if (changed && (cid === currentCid || cid === DRAFT_CID)) window.composerDraftState?.changed(cid === DRAFT_CID ? 'new-chat' : 'conversation');
  if (changed && typeof _markA2AComposerChanged === 'function') {
    _markA2AComposerChanged(cid === DRAFT_CID ? 'new-chat' : 'conversation', cid);
  }
  _chatAttachRenderChips(cid);
  if (cid && cid === currentCid && window.ConversationInfo) {
    window.ConversationInfo.refreshAttachments(cid, { items });
  }
}

async function _chatAttachDeleteItemFile(cid, item) {
  if (!item || item.status === 'uploading' || item.reused || item.attachmentId) return;
  try {
    await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/attachments?name=${encodeURIComponent(item.name)}`, {
      method: 'DELETE',
    });
  } catch (err) {
    _convLog.warn('delete attachment failed', err);
  }
}

async function _chatAttachClear(cid, opts = {}) {
  const draftOwner = _newTaskDraftAttachmentContext(cid);
  const changed = _a2aAttachmentStateSignature(_chatAttachList(cid, draftOwner))
    !== _a2aAttachmentStateSignature([]);
  const deleteFiles = !!(opts && opts.deleteFiles);
  if (deleteFiles) {
    const items = _chatAttachList(cid, draftOwner).slice();
    for (const item of items) {
      if (item && item.dataUrl && item.dataUrl.startsWith('blob:')) {
        try { URL.revokeObjectURL(item.dataUrl); } catch (_) { /* ignore */ }
      }
      if (!_newTaskDraftAttachmentValid(draftOwner)) return;
      await _chatAttachDeleteItemFile(cid, item);
    }
  }
  if (draftOwner) {
    _chatAttachSet(cid, [], draftOwner);
    return;
  }
  _chatAttachments.delete(cid);
  if (changed && typeof _markA2AComposerChanged === 'function') {
    _markA2AComposerChanged(cid === DRAFT_CID ? 'new-chat' : 'conversation', cid);
  }
  _chatAttachRenderChips(cid);
  if (cid && cid === currentCid && window.ConversationInfo) {
    window.ConversationInfo.refreshAttachments(cid, { items: [] });
  }
}

// cid → DOM host id for the chip row. Draft cid (commander tab) renders into the
// new-chat panel; any real cid renders into the active conversation panel
// only when it matches currentCid (stale states for other cids stay in the
// Map but aren't painted).
function _chatAttachHostIdFor(cid) {
  if (cid === DRAFT_CID) return 'new-chat-attachments';
  if (cid && cid === currentCid) return 'chat-attachments';
  if (typeof cid === 'string' && cid.startsWith('agent-edit-')) return 'agents-chat-attachments';
  if (typeof cid === 'string' && cid.startsWith('skill-edit-')) return 'skills-chat-attachments';
  // Per-project commander draft pool (KB "ask the commander about this file").
  if (typeof cid === 'string' && cid.startsWith('projchat-')) return 'project-chat-attachments';
  return null;
}

function _chatAttachRenderChips(cid) {
  const targetCid = cid || currentCid;
  const hostId = _chatAttachHostOverride.get(targetCid) || _chatAttachHostIdFor(targetCid);
  if (!hostId) return;
  const host = document.getElementById(hostId);
  if (!host) return;
  const items = _chatAttachList(targetCid);
  if (!items.length) {
    host.style.display = 'none';
    host.innerHTML = '';
    return;
  }
  host.style.display = '';
  host.innerHTML = items.map((it, i) => {
    const displayName = it.displayName || it.name;
    const icon = it.kind === 'image'
      ? (it.dataUrl ? `<img class="chat-attach-thumb" src="${it.dataUrl}" alt="">` : _chatFileIconHtml(displayName, it.kind))
      : _chatFileIconHtml(displayName, it.kind);
    const label = escapeHtml(displayName);
    const busy = it.status === 'uploading';
    const errored = it.status === 'error';
    const klass = `chat-attach-chip${busy ? ' is-uploading' : ''}${errored ? ' is-error' : ''}`;
    const overlay = busy ? `<span class="chat-attach-spinner" aria-label="${escapeHtml(t('chat.attach_uploading'))}"></span>` : '';
    const removable = !busy;   // × stays clickable when errored so user can clear
    const removeBtn = removable
      ? `<span class="chat-attach-remove" data-idx="${i}" title="${escapeHtml(t('chat.attach_remove_title'))}">×</span>`
      : '';
    return `
      <span class="${klass}" data-idx="${i}" title="${label}">
        <span class="chat-attach-icon">${icon}</span>
        <span class="chat-attach-label">${label}</span>
        ${overlay}
        ${removeBtn}
      </span>`;
  }).join('');
  host.querySelectorAll('.chat-attach-remove').forEach((el) => {
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const idx = Number(el.dataset.idx);
      await _chatAttachRemove(targetCid, idx);
    });
  });
}

async function _chatAttachRemove(cid, idx) {
  const draftOwner = _newTaskDraftAttachmentContext(cid);
  const items = _chatAttachList(cid, draftOwner).slice();
  const item = items[idx];
  if (!item) return;
  // Revoke object URLs we minted locally for image previews.
  if (item.dataUrl && item.dataUrl.startsWith('blob:')) {
    try { URL.revokeObjectURL(item.dataUrl); } catch (_) { /* ignore */ }
  }
  // Only delete files this chip created. Reused files can belong to earlier
  // messages, so removing the pending chip must leave the original on disk.
  await _chatAttachDeleteItemFile(cid, item);
  items.splice(idx, 1);
  _chatAttachSet(cid, items, draftOwner);
}

function _chatAttachReplaceByTempId(cid, tempId, patch, draftOwner = null) {
  const items = _chatAttachList(cid, draftOwner).slice();
  const idx = items.findIndex((it) => it.tempId === tempId);
  if (idx < 0) return;
  if (patch === null) {
    // Drop the entry entirely (error path).
    items.splice(idx, 1);
  } else {
    const next = { ...items[idx], ...patch };
    const dupIdx = next.name
      ? items.findIndex((it, i) => i !== idx && it.name === next.name && it.status !== 'uploading')
      : -1;
    if (dupIdx >= 0) {
      if (items[idx].dataUrl && items[idx].dataUrl.startsWith('blob:')) {
        try { URL.revokeObjectURL(items[idx].dataUrl); } catch (_) { /* ignore */ }
      }
      items.splice(idx, 1);
    } else {
      items[idx] = next;
    }
  }
  _chatAttachSet(cid, items, draftOwner);
}

async function _chatAttachUpload(cid, fileList, source = 'drop') {
  const threadOwner = cid === DRAFT_CID && window.personalBotThread?.capture();
  const draftOwner = _newTaskDraftAttachmentContext(cid);
  const clickPayload = _chatAttachPayload(cid, fileList, source);
  _convTrackClick('chat_attachment_upload', clickPayload);
  const { prepared, rejected } = await _chatAttachPrepareUploadFiles(cid, fileList, draftOwner);
  if (!_newTaskDraftAttachmentValid(draftOwner)) return;
  if (!prepared.length) {
    if (rejected.length) uiAlert(t('chat.attach_rejected_prefix', { list: rejected.join('\n') }));
    _convTrackEvent('chat_attachment_upload_result', {
      ...clickPayload,
      result: rejected.length ? 'failure' : 'skipped',
      uploaded_count: 0,
      failed_count: rejected.length,
    });
    return;
  }

  // ── Step 1: show placeholders after client-side hash dedupe ───────────
  // Hashing before painting chips prevents one add/drop action with several
  // identical files from flashing duplicate thumbnails above the composer.
  const placeholders = [];
  const current = _chatAttachList(cid, draftOwner).slice();
  for (const item of prepared) {
    const { file, ext, buf, sha256 } = item;
    const kind = _chatAttachKindFromExt(ext);
    const tempId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let localPreview = null;
    if (kind === 'image' || kind === 'audio') {
      try { localPreview = URL.createObjectURL(file); } catch (_) { /* ignore */ }
    }
    const entry = {
      tempId, name: file.name, displayName: file.name, kind, bytes: file.size || 0,
      dataUrl: localPreview, sha256, status: 'uploading',
    };
    current.push(entry);
    placeholders.push({ tempId, file, ext, buf, sha256 });
  }
  _chatAttachSet(cid, current, draftOwner);

  // ── Step 2: upload all in parallel; rendering is already done ─────────
  let uploadFailed = 0;
  await Promise.all(placeholders.map(async (ph) => {
    try {
      let data;
      if (threadOwner) {
        const draft = await window.personalBotThread.draftFor(threadOwner);
        const bytes = new Uint8Array(ph.buf);
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 32768) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
        }
        data = await window.cogseed.invoke('personal_bot.thread_draft_upload', {
          ...draft, assistantId: threadOwner.assistantId, spaceId: threadOwner.spaceId,
          name: ph.file.name, data: btoa(binary),
        });
        if (!threadOwner.isAccountCurrent()) return;
      } else {
        const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/attachments/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(ph.file.name) },
          body: ph.buf,
        });
        data = await res.json();
      }
      if (!data.ok) {
        _chatAttachReplaceByTempId(cid, ph.tempId, null, draftOwner);
        uploadFailed += 1;
        rejected.push(t('chat.attach_upload_fail', { name: ph.file.name, reason: data.error || t('chat.attach_upload_generic_fail') }));
        return;
      }
      const info = data.info;
      // Keep the local blob URL for image previews — no need for a second
      // roundtrip to fetch a dataUrl the server would just base64 back.
      _chatAttachReplaceByTempId(cid, ph.tempId, {
        name: info.name,
        displayName: ph.file.name,
        kind: info.kind,
        bytes: info.bytes,
        reused: !!data.reused,
        sha256: ph.sha256,
        ...(threadOwner ? { attachmentId: info.attachmentId, revision: info.revision } : {}),
        status: 'ready',
      }, draftOwner);
    } catch (err) {
      _chatAttachReplaceByTempId(cid, ph.tempId, null, draftOwner);
      uploadFailed += 1;
      rejected.push(t('chat.attach_upload_fail', { name: ph.file.name, reason: err.message || t('chat.attach_upload_generic_fail') }));
    }
  }));
  const uploadedCount = Math.max(0, placeholders.length - uploadFailed);
  const failedCount = rejected.length;
  _convTrackEvent('chat_attachment_upload_result', {
    ...clickPayload,
    result: failedCount ? (uploadedCount ? 'partial_failure' : 'failure') : 'success',
    uploaded_count: uploadedCount,
    failed_count: failedCount,
  });

  if (rejected.length && (!threadOwner || threadOwner.isCurrent())) {
    uiAlert(t('chat.attach_rejected_prefix', { list: rejected.join('\n') }));
  }
}

// Drop variant for entries that include a directory. Directories cannot be
// read as a File (their File entry has no bytes and no extension), so they go
// through the path-based import: preload resolves each dropped File to its OS
// path and the main process snapshots directories into the conversation's
// attachment pool. That snapshot is what the model sees as
// `<folder path=... read_only="true"/>` and reads from on demand.
async function _chatAttachImportDropped(cid, fileList) {
  const threadOwner = cid === DRAFT_CID && window.personalBotThread?.capture();
  if (threadOwner) {
    return _chatAttachForPersonalThread(threadOwner, async binding =>
      window.cogseed.importDroppedAttachments(cid, fileList, binding));
  }
  const draftOwner = _newTaskDraftAttachmentContext(cid);
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length) return;
  const clickPayload = _chatAttachPayload(cid, files, 'drop');
  _convTrackClick('chat_attachment_upload', clickPayload);

  // Paint one chip per dropped item up front; a directory has no extension so
  // the ext classifier would mislabel it as text.
  const placeholders = [];
  const current = _chatAttachList(cid, draftOwner).slice();
  for (const file of files) {
    const displayName = file.name || '';
    if (!displayName) continue;
    const ext = _chatAttachExtOf(displayName);
    const tempId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const kind = ext ? _chatAttachKindFromExt(ext) : 'folder';
    current.push({
      tempId, name: displayName, displayName, kind,
      bytes: 0, dataUrl: null, status: 'uploading',
    });
    placeholders.push({ tempId, name: displayName });
  }
  if (!placeholders.length) return;
  _chatAttachSet(cid, current, draftOwner);

  let data;
  try {
    data = await window.cogseed.importDroppedAttachments(cid, files);
  } catch (err) {
    data = { ok: false, error: err && err.message };
  }
  if (!data || data.ok === false) {
    for (const ph of placeholders) _chatAttachReplaceByTempId(cid, ph.tempId, null, draftOwner);
    _convTrackEvent('chat_attachment_upload_result', {
      ...clickPayload, result: 'failure', uploaded_count: 0, failed_count: placeholders.length,
    });
    uiAlert(t('chat.attach_rejected_prefix', {
      list: placeholders.map((ph) => t('chat.attach_upload_fail', {
        name: ph.name,
        reason: (data && data.error) || t('chat.attach_upload_generic_fail'),
      })).join('\n'),
    }));
    return;
  }

  const items = Array.isArray(data.items) ? data.items : [];
  const failed = Array.isArray(data.failed) ? data.failed : [];
  for (const ph of placeholders) {
    const item = items.find((it) => it && it.displayName === ph.name);
    if (!item || !item.info || !item.info.name) {
      _chatAttachReplaceByTempId(cid, ph.tempId, null, draftOwner);
      continue;
    }
    const info = item.info;
    _chatAttachReplaceByTempId(cid, ph.tempId, {
      name: info.name,
      displayName: info.displayName || ph.name,
      kind: info.kind,
      bytes: info.bytes || 0,
      fileCount: info.fileCount,
      dataUrl: (info.kind === 'image' || info.kind === 'video' || info.kind === 'audio')
        ? _chatMediaUrl(cid, info.name)
        : null,
      status: 'ready',
    }, draftOwner);
  }

  _convTrackEvent('chat_attachment_upload_result', {
    ...clickPayload,
    result: failed.length ? (items.length ? 'partial_failure' : 'failure') : 'success',
    uploaded_count: items.length,
    failed_count: failed.length,
  });
  if (failed.length) {
    await uiAlert(t('chat.attach_rejected_prefix', {
      list: failed.map((x) => t('chat.attach_upload_fail', {
        name: x.name || '',
        reason: x.error || t('chat.attach_upload_generic_fail'),
      })).join('\n'),
    }));
  }
}

async function _chatAttachForPersonalThread(owner, receive) {
  const draftOwner = _newTaskDraftAttachmentContext(DRAFT_CID);
  try {
    const draft = await window.personalBotThread.draftFor(owner);
    if (!owner.isCurrent()) return;
    const result = await receive({ ...draft, assistantId: owner.assistantId, spaceId: owner.spaceId });
    if (!owner.isAccountCurrent() || !_newTaskDraftAttachmentValid(draftOwner)) return;
    if (result?.ok === false || !Array.isArray(result?.items)) {
      throw new Error(result?.error || t('chat.attach_upload_generic_fail'));
    }
    const items = _chatAttachList(DRAFT_CID, draftOwner).slice();
    for (const row of result.items) {
      const info = row.info || row;
      if (!info?.name || !info.attachmentId || !info.revision || items.some(item => item.attachmentId === info.attachmentId)) continue;
      items.push({
        name: info.name, displayName: row.displayName || info.displayName || info.name,
        kind: info.kind, bytes: info.bytes, fileCount: info.fileCount, status: 'ready',
        attachmentId: info.attachmentId, revision: info.revision,
      });
    }
    _chatAttachSet(DRAFT_CID, items, draftOwner);
    const errors = result.errors || result.failed;
    if (Array.isArray(errors) && errors.length && owner.isCurrent()) {
      await uiAlert(t('chat.attach_rejected_prefix', {
        list: errors.map(error => t('chat.attach_upload_fail', {
          name: error.name || '', reason: error.error || t('chat.attach_upload_generic_fail'),
        })).join('\n'),
      }));
    }
  } catch (error) {
    if (owner.isCurrent()) await uiAlert(t('chat.attach_upload_fail', {
      name: '', reason: error.message || t('chat.attach_upload_generic_fail'),
    }));
  }
}

async function _chatAttachPickAndUpload(cid, source = 'picker') {
  const threadOwner = cid === DRAFT_CID && window.personalBotThread?.capture();
  if (threadOwner) {
    return _chatAttachForPersonalThread(threadOwner, binding =>
      window.cogseed.invoke('personal_bot.thread_draft_pick', { ...binding, kind: 'file' }));
  }
  const draftOwner = _newTaskDraftAttachmentContext(cid);
  if (!cid) return;
  const basePayload = { source, target: _chatAttachTargetOf(cid) };
  _convTrackClick('chat_attachment_upload', basePayload);
  let data;
  try {
    data = await window.cogseed.invoke('conversations.attachments.pickAndUpload', { cid });
  } catch (err) {
    _convLog.warn('native attachment picker failed', err);
    _convTrackEvent('chat_attachment_upload_result', {
      ...basePayload,
      result: 'failure',
      uploaded_count: 0,
      failed_count: 1,
    });
    await uiAlert(t('chat.attach_upload_fail', { name: '', reason: err.message || t('chat.attach_upload_generic_fail') }));
    return;
  }
  if (!_newTaskDraftAttachmentValid(draftOwner)) return;
  const picked = Array.isArray(data && data.items) ? data.items : [];
  const failed = Array.isArray(data && data.failed) ? data.failed : [];
  _convTrackEvent('chat_attachment_upload_result', {
    ...basePayload,
    result: failed.length ? (picked.length ? 'partial_failure' : 'failure') : 'success',
    uploaded_count: picked.length,
    failed_count: failed.length,
    file_count: picked.length + failed.length,
  });
  if (picked.length) {
    const current = _chatAttachList(cid, draftOwner).slice();
    for (const item of picked) {
      const info = item && item.info;
      if (!info || !info.name) continue;
      if (current.some((it) => it.name === info.name && it.status !== 'uploading')) continue;
      current.push({
        tempId: `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: info.name,
        displayName: item.displayName || info.name,
        kind: info.kind,
        bytes: info.bytes || 0,
        dataUrl: (info.kind === 'image' || info.kind === 'audio') ? _chatMediaUrl(cid, info.name) : '',
        reused: !!item.reused,
        status: 'ready',
      });
    }
    _chatAttachSet(cid, current, draftOwner);
  }
  if (failed.length) {
    const list = failed.map((x) => t('chat.attach_upload_fail', {
      name: x.name || '',
      reason: x.error || t('chat.attach_upload_generic_fail'),
    }));
    await uiAlert(t('chat.attach_rejected_prefix', { list: list.join('\n') }));
  }
}

function _chatAttachInternalDragItems(dataTransfer) {
  if (!dataTransfer || !dataTransfer.types) return [];
  let hasInternal = false;
  for (let i = 0; i < dataTransfer.types.length; i++) {
    if (dataTransfer.types[i] === COGSEED_FILE_DRAG_MIME) {
      hasInternal = true;
      break;
    }
  }
  if (!hasInternal) return [];
  let raw = '';
  try { raw = dataTransfer.getData(COGSEED_FILE_DRAG_MIME); }
  catch (_) { return []; }
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .map((item) => ({
        path: typeof item?.path === 'string' ? item.path : '',
        name: typeof item?.name === 'string' ? item.name : '',
      }))
      .filter((item) => item.path);
  } catch (_) {
    return [];
  }
}

async function _chatAttachImportPaths(cid, entries, source = 'internal_drop') {
  const threadOwner = cid === DRAFT_CID && window.personalBotThread?.capture();
  if (threadOwner) {
    const sources = entries.map(entry => ({ sourcePath: entry.path, name: entry.name }));
    return _chatAttachForPersonalThread(threadOwner, binding =>
      window.cogseed.invoke('personal_bot.thread_draft_import', { ...binding, entries: sources }));
  }
  const draftOwner = _newTaskDraftAttachmentContext(cid);
  const files = Array.isArray(entries) ? entries.filter((it) => it && it.path) : [];
  if (!files.length) return;
  const clickPayload = _chatAttachPayload(cid, files, source);
  _convTrackClick('chat_attachment_upload', clickPayload);

  const placeholders = [];
  const current = _chatAttachList(cid, draftOwner).slice();
  for (const item of files) {
    const displayName = item.name || _chatAttachBaseName(item.path);
    const ext = _chatAttachExtOf(displayName);
    const kind = _chatAttachKindFromExt(ext);
    const tempId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    current.push({
      tempId,
      name: displayName,
      displayName,
      kind,
      bytes: 0,
      dataUrl: null,
      status: 'uploading',
    });
    placeholders.push({ tempId, path: item.path, name: displayName });
  }
  _chatAttachSet(cid, current, draftOwner);

  const rejected = [];
  let uploadFailed = 0;
  await Promise.all(placeholders.map(async (ph) => {
    try {
      const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/attachments/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: ph.path, name: ph.name }),
      });
      const data = await res.json();
      if (!data.ok) {
        _chatAttachReplaceByTempId(cid, ph.tempId, null, draftOwner);
        uploadFailed += 1;
        rejected.push(t('chat.attach_upload_fail', { name: ph.name, reason: data.error || t('chat.attach_upload_generic_fail') }));
        return;
      }
      const info = data.info;
      _chatAttachReplaceByTempId(cid, ph.tempId, {
        name: info.name,
        displayName: ph.name,
        kind: info.kind,
        bytes: info.bytes,
        dataUrl: (info.kind === 'image' || info.kind === 'video' || info.kind === 'audio') ? _chatMediaUrl(cid, info.name) : null,
        reused: !!data.reused,
        status: 'ready',
      }, draftOwner);
    } catch (err) {
      _chatAttachReplaceByTempId(cid, ph.tempId, null, draftOwner);
      uploadFailed += 1;
      rejected.push(t('chat.attach_upload_fail', { name: ph.name, reason: err.message || t('chat.attach_upload_generic_fail') }));
    }
  }));
  const uploadedCount = Math.max(0, placeholders.length - uploadFailed);
  _convTrackEvent('chat_attachment_upload_result', {
    ...clickPayload,
    result: uploadFailed ? (uploadedCount ? 'partial_failure' : 'failure') : 'success',
    uploaded_count: uploadedCount,
    failed_count: rejected.length,
  });

  if (rejected.length) {
    uiAlert(t('chat.attach_rejected_prefix', { list: rejected.join('\n') }));
  }
}

window.addChatAttachmentsFromPaths = async function addChatAttachmentsFromPaths(cid, entries) {
  return _chatAttachImportPaths(cid || currentCid, entries, 'external_import');
};

// Add an already-imported attachment (from a KB "ask the commander about this
// file" action) to a draft pool's chips. The file is imported server-side into
// the draft cid's pool; here we just surface it as a ready chip.
function _addReadyDraftAttachment(cid, info, draftOwner = null) {
  if (!info || !info.name) return;
  const items = _chatAttachList(cid, draftOwner).slice();
  const scoped = !!info.attachmentId;
  if (scoped && items.some(item => item.attachmentId === info.attachmentId)) return;
  items.push({
    name: info.name,
    displayName: info.displayName || info.name,
    kind: info.kind,
    bytes: info.bytes,
    dataUrl: !scoped && ['image', 'video', 'audio'].includes(info.kind) ? _chatMediaUrl(cid, info.name) : null,
    ...(scoped ? { attachmentId: info.attachmentId, revision: info.revision } : {}),
    reused: !!info.reused,
    status: 'ready',
  });
  _chatAttachSet(cid, items, draftOwner);
}

function _chatVideoFloatingTitle() {
  const key = 'chat.video_open_floating_title';
  try {
    if (typeof t === 'function') {
      const v = t(key);
      if (v && v !== key) return v;
    }
  } catch (_) { /* keep fallback */ }
  return 'Fullscreen';
}

// Exposed for the KB "ask the commander about this file" menu actions
// (contexts.js / project-detail.js). Imports the KB file into `draftCid`'s pool
// server-side via `channel`, runs `afterNavigate` (navigation must happen BEFORE
// the chip render so it lands in the now-visible composer), then surfaces the
// draft chip. No conversation is created — the user's first message creates it
// and adopts the draft attachments.
window.COMMANDER_DRAFT_CID = DRAFT_CID;
window.attachKbFileToDraft = async function attachKbFileToDraft(channel, payload, draftCid, afterNavigate) {
  const threadOwner = draftCid === DRAFT_CID && window.personalBotThread?.capture();
  if (threadOwner) {
    if (channel === 'spaces.files.attachToDraft' && payload?.spaceId !== threadOwner.spaceId) {
      throw new Error(t('personal_bot.thread_space_denied'));
    }
    const draftOwner = _newTaskDraftAttachmentContext(DRAFT_CID);
    const draft = await window.personalBotThread.draftFor(threadOwner);
    if (!threadOwner.isCurrent()) return false;
    const data = await window.cogseed.invoke(channel, {
      ...(payload || {}), cid: draft.draftCid,
      personalDraft: { ...draft, assistantId: threadOwner.assistantId, spaceId: threadOwner.spaceId },
    });
    if (!threadOwner.isAccountCurrent() || !_newTaskDraftAttachmentValid(draftOwner)) return false;
    if (!data?.ok || !data.info?.attachmentId || !data.info.revision) {
      throw new Error(data?.error || t('chat.attach_upload_generic_fail'));
    }
    _addReadyDraftAttachment(DRAFT_CID, data.info, draftOwner);
    return threadOwner.isCurrent();
  }
  let draftOwner = _newTaskDraftAttachmentContext(draftCid);
  const data = await window.cogseed.invoke(channel, { ...(payload || {}), cid: draftCid });
  if (!_newTaskDraftAttachmentValid(draftOwner)) return;
  if (!data || !data.ok) throw new Error((data && data.error) || 'failed');
  if (!draftOwner || draftOwner.key === _newTaskDraftKey()) {
    if (typeof afterNavigate === 'function') afterNavigate();
    draftOwner = _newTaskDraftAttachmentContext(draftCid);
  }
  _addReadyDraftAttachment(draftCid, data.info, draftOwner);
};

// ── 外部模块复用附件管线的小门（workspace 空间任务 composer 的「＋」等）。
//   用自定义宿主渲染 chips：先 render(cid, hostId) 注册宿主，之后上传/移除/清空
//   都渲染进该宿主；releaseHost 解除注册。草稿 cid 由调用方决定（如 spacetask-<sid>），
//   开新任务时后端 conversations.attachments.adopt 会把草稿附件搬进真实会话。 ──
window.chatAttach = {
  /** 打开系统文件选择框上传到 cid 并渲染 chips 到 hostId。 */
  pickAndUpload: (cid, hostId) => {
    _chatAttachSetHost(cid, hostId);
    return _chatAttachPickAndUpload(cid, 'picker');
  },
  /** 注册宿主并渲染该 cid 的 chips（重渲染后需重新调用）。 */
  render: (cid, hostId) => {
    _chatAttachSetHost(cid, hostId);
    _chatAttachRenderChips(cid);
  },
  list: (cid) => _chatAttachList(cid),
  remove: (cid, idx) => _chatAttachRemove(cid, idx),
  /** 清空本地列表；opts.deleteFiles=true 时同时删文件（adopt 后只需清列表）。 */
  clear: (cid, opts) => _chatAttachClear(cid, opts || {}),
  releaseHost: (cid) => _chatAttachSetHost(cid, null),
};

function _chatAttachSetHost(cid, hostId) {
  if (!cid) return;
  if (hostId) _chatAttachHostOverride.set(cid, hostId);
  else _chatAttachHostOverride.delete(cid);
}

function _runSummaryReasonLabel(reason) {
  const raw = String(reason || 'unknown');
  const code = /^[a-z0-9_-]+$/i.test(raw) ? raw : 'unknown';
  const key = `chat.run_summary.reason.${code}`;
  const translated = t(key);
  return !translated || translated === key
    ? t('chat.run_summary.reason.unknown')
    : translated;
}

function _renderRunSummaryHtml(summary, runId) {
  if (!summary || typeof summary !== 'object' || !runId) return '';
  const contributed = Array.isArray(summary.contributed) ? summary.contributed : [];
  const missing = Array.isArray(summary.missing) ? summary.missing : [];
  const waiting = missing.filter(entry => entry.terminal === 'blocked' && entry.reason === 'waiting_user');
  const failed = missing.filter(entry => !waiting.includes(entry));
  const retryIds = window.memberWorkState
    ? window.memberWorkState.retryableAgentIds(summary)
    : [];
  const memberLabel = (entry) => escapeHtml(_groupActorLabel(String(entry.agent_id || '')) || String(entry.agent_id || ''));
  const contributedHtml = contributed.length
    ? `<div class="chat-run-summary-group"><div class="chat-run-summary-label">${escapeHtml(t('chat.run_summary.contributed'))}</div><ul>${contributed.map((entry) => {
        const outputCount = Math.max(0, Number(entry.messages) || 0) + (Array.isArray(entry.artifacts) ? entry.artifacts.length : 0);
        return `<li><span>${memberLabel(entry)}</span><span>${escapeHtml(t('chat.run_summary.outputs', { count: outputCount }))}</span></li>`;
      }).join('')}</ul></div>`
    : '';
  const rowsHtml = entries => entries.map((entry) => `<li><span>${memberLabel(entry)}</span><span>${escapeHtml(_runSummaryReasonLabel(entry.reason))}</span></li>`).join('');
  const waitingHtml = waiting.length
    ? `<div class="chat-run-summary-group"><div class="chat-run-summary-label">${escapeHtml(t('chat.stream_waiting_input'))}</div><ul>${rowsHtml(waiting)}</ul></div>`
    : '';
  const missingHtml = failed.length
    ? `<div class="chat-run-summary-group is-missing"><div class="chat-run-summary-label">${escapeHtml(t('chat.run_summary.missing'))}</div><ul>${rowsHtml(failed)}</ul></div>`
    : '';
  const retryHtml = retryIds.length
    ? uiButton({
        label: t('chat.run_summary.retry'),
        role: 'primary',
        size: 'sm',
        attrs: { 'data-run-summary-retry': runId },
      })
    : '';
  return `<section class="chat-run-summary" data-run-id="${escapeHtml(runId)}">
    <div class="chat-run-summary-heading"><strong>${escapeHtml(t('chat.run_summary.title'))}</strong><span>${escapeHtml(t(failed.length ? 'chat.run_summary.incomplete' : waiting.length ? 'chat.stream_waiting_input' : 'chat.run_summary.complete'))}</span></div>
    ${contributedHtml}${waitingHtml}${missingHtml}
    ${retryHtml ? `<div class="chat-run-summary-actions">${retryHtml}</div>` : ''}
  </section>`;
}

function _hydrateRunSummary(root, cid, runId, summary) {
  const button = root && root.querySelector
    ? root.querySelector('[data-run-summary-retry]')
    : null;
  if (!button || !cid || !runId || !window.memberWorkState) return;
  const retryIds = window.memberWorkState.retryableAgentIds(summary);
  if (!retryIds.length) return;
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const result = await window.cogseed.invoke('groupChat.retryRun', {
        cid,
        run_id: runId,
        agent_ids: retryIds,
        request_id: _taskTurnRunId(),
      });
      if (!result || result.ok === false) throw new Error((result && result.error) || 'retry failed');
      if (typeof uiToast === 'function') uiToast(t('chat.run_summary.retry_started'), { variant: 'success' });
    } catch (err) {
      button.disabled = false;
      if (typeof uiToast === 'function') {
        uiToast(t('chat.run_summary.retry_failed', { reason: (err && err.message) || '' }), { variant: 'error' });
      }
    }
  });
}

async function _chatAttachRefreshFromServer(cid) {
  const draftOwner = _newTaskDraftAttachmentContext(cid);
  const startedAt = performance.now();
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/attachments`);
    const data = await res.json();
    if (!_newTaskDraftAttachmentValid(draftOwner)) return;
    if (!data.ok) return;
    const items = (data.items || []).map((info) => {
      // Preview URL resolves from uid + cid + name on demand via the
      // `chat-media://` protocol — no per-item IPC fetch here.
      const dataUrl = (info.kind === 'image' || info.kind === 'video' || info.kind === 'audio')
        ? _chatMediaUrl(cid, info.name)
        : null;
      return {
        name: info.name,
        displayName: info.displayName || info.name,
        kind: info.kind,
        bytes: info.bytes,
        fileCount: info.fileCount,
        dataUrl,
        status: 'ready',
      };
    });
    // main_chat is a shared disk pool. A context may refresh only its own
    // ready chips; never import another assistant's files or replace uploads.
    const scopedItems = cid === DRAFT_CID && _newTaskDraftContextsEnabled
      ? _chatAttachList(cid, draftOwner).map((item) => {
        if (item.status === 'uploading') return item;
        const info = items.find(fresh => fresh.name === item.name);
        return info ? { ...item, ...info, displayName: item.displayName || info.displayName, dataUrl: item.dataUrl || info.dataUrl } : item;
      })
      : items;
    _chatAttachSet(cid, scopedItems, draftOwner);
    _convLog.info('conversation detail attachments ready', {
      cid,
      ms: Math.round(performance.now() - startedAt),
      count: items.length,
    });
  } catch (err) {
    _convLog.warn('refresh attachments failed', err);
  }
}

function _renderMessageAttachmentsHtml(names, cid) {
  const items = names.map((n) => {
    const displayName = _chatFolderAttachmentName(n) || n;
    const kind = _chatAttachKindForName(n);
    const icon = _chatFileIconHtml(displayName, kind);
    const label = escapeHtml(displayName);
    if (kind === 'folder') {
      // Read-only snapshot: the files live server-side under the conversation's
      // attachment dir, so there is nothing to preview locally — a plain chip.
      return `<span class="chat-msg-attach is-folder" title="${label}">
        <span class="chat-msg-attach-icon">${icon}</span>
        <span class="chat-msg-attach-label">${label}</span>
      </span>`;
    }
    if (kind === 'image' && cid) {
      const url = _chatMediaUrl(cid, n);
      return `<span class="chat-msg-attach is-image" data-attach-name="${label}" data-attach-cid="${escapeHtml(cid)}" title="${label}">
        <span class="chat-image-shell chat-msg-attach-thumb-shell is-loading"><img class="chat-msg-attach-thumb" src="${url}" alt="${label}" data-monitor-resource="chat-attachment-image" /></span>
        <span class="chat-msg-attach-label">${label}</span>
      </span>`;
    }
    if (kind === 'video' && cid) {
      const url = _chatMediaUrl(cid, n);
      const floatingTitle = _chatVideoFloatingTitle();
      return `<span class="chat-msg-attach is-video" data-attach-name="${label}" data-attach-cid="${escapeHtml(cid)}" title="${label}">
        <span class="chat-msg-attach-video-shell" data-chat-video-playback-surface="attachment_bubble">
          <video class="chat-msg-attach-video" width="320" height="180" controls controlslist="nodownload nofullscreen noremoteplayback" disablepictureinpicture disableremoteplayback playsinline preload="metadata" src="${url}" data-monitor-resource="chat-attachment-video"></video>
          ${uiIconButton({ label: floatingTitle, icon: 'maximize', className: 'chat-msg-attach-video-float', attrs: { 'data-attach-video-open': '1' } })}
        </span>
        <span class="chat-msg-attach-label">${label}</span>
      </span>`;
    }
    if (kind === 'audio' && cid) {
      const url = _chatMediaUrl(cid, n);
      return `<span class="chat-msg-attach is-audio" data-attach-name="${label}" data-attach-cid="${escapeHtml(cid)}" title="${label}">
        <audio class="chat-msg-attach-audio" controls controlslist="nodownload noremoteplayback" preload="metadata" src="${url}"></audio>
        <span class="chat-msg-attach-label">${label}</span>
      </span>`;
    }
    return `<span class="chat-msg-attach" title="${label}">
      <span class="chat-msg-attach-icon">${icon}</span>
      <span class="chat-msg-attach-label">${label}</span>
    </span>`;
  });
  return `<div class="chat-msg-attachments">${items.join('')}</div>`;
}

// ── Produced files (assistant messages only) ─────────────────────────────
// Files written by the LLM via write_file / markdown_to_pdf / html_to_pdf.
// Chips use the same visual language as attachments; clicking opens an
// in-app preview overlay (chat-file-viewer.js) that renders the file's
// final form (PDF / Office / HTML / markdown / text) or falls through to a dialog
// offering "open the containing folder" for unsupported kinds.

function _iconForProduced(name) {
  return _chatFileIconHtml(name);
}

// Final-deliverable extensions float to the front of the chip row so the file
// the user actually asked for leads, even when a noisy bash run mixed in stray
// repo files. Everything else keeps its original order behind them.
const _PRODUCED_DELIVERABLE_EXTS = new Set([
  'pptx', 'ppt', 'key',
  'docx', 'doc', 'pages',
  'xlsx', 'xls', 'numbers', 'csv',
  'pdf',
  'zip',
]);

function _producedDeliverableRank(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return _PRODUCED_DELIVERABLE_EXTS.has(ext) ? 0 : 1;
}

function _producedPathSpecificity(p) {
  const raw = String(p || '');
  const segments = raw.split(/[\\/]/).filter(Boolean).length;
  const absoluteBonus = (/^(?:[a-zA-Z]:[\\/]|[\\/])/.test(raw)) ? 1000 : 0;
  return absoluteBonus + segments;
}

// Dedup by basename (the chip only shows the basename, so same-name files from
// different dirs read as confusing duplicates) and float deliverables first.
// If a turn reports both an early shallow/stale path and a later final path
// with the same basename, keep the more specific path so the chip opens the
// real deliverable instead of a root-level scratch name.
// Stable: original order is preserved within each rank.
function _orderProducedPaths(absPaths, results = []) {
  const resultsByPath = new Map((Array.isArray(results) ? results : [])
    .filter((item) => item && item.path)
    .map((item) => [String(item.path), item]));
  const byBase = new Map();
  for (const [i, p] of absPaths.entries()) {
    const base = (p.split(/[\\/]/).pop() || p);
    const next = { path: p, base, i };
    const validationStatus = String(resultsByPath.get(p)?.status || '');
    // Failed results must remain visible even when a later usable file has the
    // same basename; otherwise the user loses the failure reason and fallback.
    const key = validationStatus && validationStatus !== 'ready'
      ? `${base}\u0000${p}`
      : base;
    const prev = byBase.get(key);
    if (!prev) {
      byBase.set(key, next);
      continue;
    }
    const nextScore = _producedPathSpecificity(next.path);
    const prevScore = _producedPathSpecificity(prev.path);
    if (nextScore > prevScore || (nextScore === prevScore && next.i > prev.i)) {
      byBase.set(key, { ...next, i: prev.i });
    }
  }
  return Array.from(byBase.values())
    .sort((a, b) => _producedDeliverableRank(a.base) - _producedDeliverableRank(b.base) || a.i - b.i);
}

function _producedStatusFromReviewStatus(reviewStatus) {
  const status = String(reviewStatus || '').trim();
  if (status === 'needs_review') return 'draft';
  if (status === 'failed') return 'failed';
  return 'final';
}

function _producedStatusLabel(status) {
  if (status === 'draft') return t('chat.produced_status.draft');
  if (status === 'failed') return t('chat.produced_status.failed');
  return t('chat.produced_status.final');
}

function _formatProducedBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function _producedValidationLine(result) {
  if (!result || typeof result !== 'object') return '';
  if (result.status === 'invalid') {
    const code = String(result.failure_code || 'stat_failed');
    const key = `chat.produced_validation.reason.${code}`;
    const reason = t(key);
    return t('chat.produced_validation.failed', { reason: reason === key ? code : reason });
  }
  if (result.status === 'preview_failed') {
    return t('chat.produced_validation.preview_failed');
  }
  const size = _formatProducedBytes(result.bytes);
  const capability = result.preview === 'available'
    ? t('chat.produced_validation.preview_available')
    : t('chat.produced_validation.local_only');
  const tool = String(result.evidence?.producer_tool || '').trim();
  return tool
    ? t('chat.produced_validation.ready_with_tool', { size, capability, tool })
    : t('chat.produced_validation.ready', { size, capability });
}

function _renderMessageProducedHtml(absPaths, opts = {}) {
  // Chip shows just the filename. The full absolute path lives only in
  // `data-produced-path` for the click handler; tooltip is a static
  // localized "preview" hint instead of the raw OS path (which exposes
  // the user's home directory and is hostile UX in mixed-locale contexts).
  const hint = t('chat.produced_preview_title');
  const moreHint = t('contexts.menu.more_actions');
  const outputStatus = opts.status || 'final';
  const statusLabel = _producedStatusLabel(outputStatus);
  const resultsByPath = new Map((Array.isArray(opts.results) ? opts.results : [])
    .filter((item) => item && item.path)
    .map((item) => [String(item.path), item]));
  const ordered = _orderProducedPaths(absPaths, opts.results);
  const items = ordered.map((e) => {
    const validation = resultsByPath.get(e.path);
    const validationStatus = String(validation?.status || '');
    const fallbacks = Array.isArray(validation?.fallbacks) ? validation.fallbacks : [];
    const validationLine = _producedValidationLine(validation);
    const icon = _iconForProduced(e.base);
    // Mark files the side pane can actually render, so the user knows which
    // ones show a result rather than just opening a text/binary view. The
    // judgement is delegated to the viewer's own classifier — a second
    // extension table here would drift from what the pane really supports.
    const previewable = validationStatus !== 'invalid'
      && typeof isSidePreviewableKind === 'function'
      && typeof previewKindOf === 'function'
      && isSidePreviewableKind(previewKindOf(e.base));
    const previewBadge = previewable
      ? `<span class="chat-msg-produced-preview-badge" title="${escapeHtml(t('sideBrowser.open_side_title'))}">${escapeHtml(t('sideBrowser.preview_badge'))}</span>`
      : '';
    const openLabel = previewable ? t('sideBrowser.open_side') : t('chat.produced_open');
    const openTitle = previewable ? t('sideBrowser.open_side_title') : hint;
    const invalid = validationStatus === 'invalid';
    const canOpen = !invalid || fallbacks.includes('open');
    const canReveal = !invalid || fallbacks.includes('reveal');
    const openExternal = fallbacks.includes('open') && validation?.preview && validation.preview !== 'available';
    const resolvedOpenLabel = openExternal ? t('chat.produced_open_local') : openLabel;
    return `<div class="chat-msg-produced-item${invalid ? ' is-invalid' : ''}" data-produced-path="${escapeHtml(e.path)}"${validationStatus ? ` data-result-status="${escapeHtml(validationStatus)}"` : ''}${fallbacks.length ? ` data-result-fallbacks="${escapeHtml(fallbacks.join(','))}"` : ''}${openExternal ? ' data-open-external="1"' : ''}${previewable ? ' data-previewable="1"' : ''}>
      <button type="button" class="chat-msg-produced-main" title="${escapeHtml(hint)}"${invalid ? ' disabled' : ''}>
        <span class="chat-msg-produced-icon">${icon}</span>
        <span class="chat-msg-produced-main-text">
          <span class="chat-msg-produced-label-row"><span class="chat-msg-produced-label">${escapeHtml(e.base)}</span>${previewBadge}<span class="chat-msg-produced-badge is-${escapeHtml(outputStatus)}">${escapeHtml(statusLabel)}</span></span>
          ${validationLine ? `<span class="chat-msg-produced-validation is-${escapeHtml(validationStatus)}">${escapeHtml(validationLine)}</span>` : `<span class="chat-msg-produced-path" title="${escapeHtml(e.path)}">${escapeHtml(e.path)}</span>`}
        </span>
      </button>
      ${uiButton({ label: resolvedOpenLabel, size: 'sm', className: 'chat-msg-produced-open-btn', disabled: !canOpen, attrs: { title: openTitle } })}
      ${canReveal ? uiIconButton({ label: moreHint, icon: 'more-horizontal', className: 'chat-msg-produced-menu-btn' }) : ''}
    </div>`;
  });
  return `<div class="chat-msg-produced is-${escapeHtml(outputStatus)}" data-produced-status="${escapeHtml(outputStatus)}">${items.join('')}</div>`;
}

function _applyMessageProducedStatus(msgDiv, status) {
  const footer = msgDiv?.querySelector?.('.chat-msg-produced');
  if (!footer) return;
  const next = status || 'final';
  footer.dataset.producedStatus = next;
  footer.classList.remove('is-final', 'is-draft', 'is-failed');
  footer.classList.add(`is-${next}`);
  const label = _producedStatusLabel(next);
  for (const badge of footer.querySelectorAll('.chat-msg-produced-badge')) {
    badge.className = `chat-msg-produced-badge is-${next}`;
    badge.textContent = label;
  }
}

function _mountMessageProducedFooter(msgDiv, absPaths, opts = {}) {
  if (!msgDiv || !Array.isArray(absPaths) || !absPaths.length) return;
  const bubble = msgDiv.querySelector('.chat-bubble');
  if (!bubble || bubble.querySelector('.chat-msg-produced')) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = _renderMessageProducedHtml(absPaths, {
    status: opts.status || 'final',
    results: opts.results,
  });
  const node = wrap.firstElementChild;
  if (!node) return;
  // 9.1 统一框架 · 中间区「Receipt 结果块」：产物回执统一收进「回执」块
  // （数量角标 = 产物数），默认展开——产物是结果的一部分，不折叠藏起来。
  const body = _mountCompactResultBlock(bubble, {
    label: t('chat.result_block.receipt'),
    icon: 'file-text',
    count: absPaths.length,
    open: true,
  });
  (body || bubble).appendChild(node);
  msgDiv.dataset.produced = JSON.stringify(absPaths);
  _hydrateMessageProducedChips(msgDiv);
}

// Render a "view details" chip on an assistant bubble when a new agent was
// quick-created from that turn. Click → jump to agents tab + select the new
// agent. Same visual slot as produced chips (inside the bubble, below
// content), but in .is-custom green to signal "new custom artifact created".
// Render one or more "view details" chips on an assistant bubble — one chip
// per agent quick-created or quick-edited in that turn. Same visual slot as
// produced chips (inside the bubble, below content), in .is-custom green.
// Label is neutral ("view details") for both `kind: 'created'` and
// `kind: 'updated'`; the commander's surrounding prose tells the user which.
function _renderMessageCreatedAgentHtml(list) {
  const arr = Array.isArray(list) ? list : (list ? [list] : []);
  const chips = arr
    .filter((p) => p && p.agent_id)
    .map((p) => {
      const name = p.name || p.agent_id;
      return `<span class="chat-msg-created-agent-chip" data-agent-id="${escapeHtml(p.agent_id)}" title="${escapeHtml(name)}">
      <span class="chat-msg-created-agent-icon" aria-hidden="true">${_uiIconHtml('diamond', 'ui-icon')}</span>
      <span class="chat-msg-created-agent-label">${escapeHtml(t('chat.created_agent_chip', { name }))}</span>
    </span>`;
    })
    .join('');
  return chips ? `<div class="chat-msg-created-agent">${chips}</div>` : '';
}

function _hydrateMessageCreatedAgentChip(msgDiv) {
  const chips = msgDiv.querySelectorAll('.chat-msg-created-agent-chip[data-agent-id]');
  for (const chip of chips) {
    if (chip.dataset.bound === '1') continue;
    chip.dataset.bound = '1';
    chip.addEventListener('click', async () => {
      const aid = chip.dataset.agentId;
      if (!aid) return;
      if (window.Monitor) (() => {})('created_agent_chip_open', { agent_id: aid });
      setView('agents');
      // Pre-check the agent is still loadable; if it was deleted (or its
      // record is broken) the detail view would render an empty shell —
      // bail to the grid instead.
      try {
        const res = await apiFetch(`/api/agents/${encodeURIComponent(aid)}`);
        const data = await res.json();
        if (!data?.ok || !data?.agent) return;
      } catch { return; }
      if (typeof _showAgentsDetailView === 'function') _showAgentsDetailView(aid);
      else if (typeof selectAgent === 'function') selectAgent(aid);
    });
  }
}

// Skill mirror of the agent chip. Commander writes only custom skills,
// so the chip always opens the custom-source detail view.
function _renderMessageCreatedSkillHtml(list) {
  const arr = Array.isArray(list) ? list : (list ? [list] : []);
  const chips = arr
    .filter((p) => p && p.skill_id)
    .map((p) => {
      const name = p.name || p.skill_id;
      return `<span class="chat-msg-created-agent-chip" data-skill-id="${escapeHtml(p.skill_id)}" title="${escapeHtml(name)}">
      <span class="chat-msg-created-agent-icon" aria-hidden="true">${_uiIconHtml('diamond', 'ui-icon')}</span>
      <span class="chat-msg-created-agent-label">${escapeHtml(t('chat.created_skill_chip', { name }))}</span>
    </span>`;
    })
    .join('');
  return chips ? `<div class="chat-msg-created-agent">${chips}</div>` : '';
}

function _renderCognitionSaveReceiptsHtml(receipts) {
  if (!Array.isArray(receipts) || !receipts.length) return '';
  const copy = (key, fallback) => {
    const value = typeof t === 'function' ? t(key) : key;
    return value && value !== key ? value : fallback;
  };
  return `<div class="chat-cognition-save-receipts">${receipts.map((receipt) => {
    // taught-pending-review（2026-09-28 四病整改 7.0 修7）：教学回执并入保存
    // 回执后的新态——用户教了一条记忆，信号落库时建了候选、等审核。
    const outcomeKey = receipt.target === 'ontology'
      ? receipt.outcome === 'ontology-pending' ? 'chat.cognition_save.ontology_pending' : 'chat.cognition_save.ontology_saved'
      : receipt.outcome === 'created'
      ? 'chat.cognition_save.state_active'
      : receipt.outcome === 'already-confirmed'
        ? 'chat.cognition_save.state_existing'
      : receipt.outcome === 'fused-update-pending'
        ? 'chat.cognition_save.state_update_pending'
        : receipt.outcome === 'merged'
          ? 'chat.cognition_save.state_merged'
          : receipt.outcome === 'taught-pending-review'
            ? 'chat.cognition_save.state_taught'
            : 'chat.cognition_save.state_pending';
    const outcomeFallback = receipt.outcome === 'created'
      ? 'Saved and active'
      : receipt.outcome === 'already-confirmed'
        ? 'Already confirmed · inspect current status'
      : receipt.outcome === 'fused-update-pending'
        ? 'Update awaiting review · current asset unchanged'
        : receipt.outcome === 'merged'
          ? 'Added to a suggestion awaiting review'
          : receipt.outcome === 'taught-pending-review'
            ? '已记住 · 待审核'
            : 'Awaiting your review · not active yet';
    const label = receipt.target === 'ontology' ? copy('chat.cognition_save.open_ontology', '查看本体') : receipt.outcome === 'already-confirmed'
      ? copy('chat.cognition_save.open_existing', 'View record')
      : receipt.target === 'asset'
        ? copy('chat.cognition_save.open_asset', 'View and edit')
        : copy('chat.cognition_save.open_candidate', 'Review or edit');
    const action = uiButton({
      label,
      role: 'ghost',
      size: 'sm',
      className: 'chat-cognition-save-open',
      attrs: receipt.target === 'ontology'
        ? { 'data-ontology-citation': receipt.id, 'data-ontology-module': receipt.moduleId || receipt.id, 'data-ontology-version': String(receipt.version || 1) }
        : receipt.home === 'skill'
        ? { 'data-asset-citation': receipt.id, 'data-citation-home': 'skill' }
        : receipt.target === 'asset'
        ? { 'data-asset-citation': receipt.id }
        : { 'data-candidate-citation': receipt.id },
    });
    return `<section class="chat-cognition-save-receipt"><div><strong>${escapeHtml(receipt.summary || '')}</strong><span>${escapeHtml(copy(outcomeKey, outcomeFallback))}</span></div>${action}</section>`;
  }).join('')}</div>`;
}

// ── create_cognition 写入回执（普通会话可见性）──────────────────────────
// 群聊链路由 bus 收集 cognition_save_receipts 落在消息上；普通会话的
// create_cognition 此前没有任何持久可见反馈，用户无法判断"存没存进"。
// 这里直接解析工具 end 事件（流式）与持久化 process 条目（历史重放）里的
// 回执 JSON：成功复用群聊同款回执卡（document 级委托获得跳转），失败给
// 一条醒目状态行。propose 模式的 pending_confirmation 走审批面板，不重复出卡。
// 同一回合可能多次调用：回执与失败按状态累积去重，后到的结果不会丢。
function _cognitionWriteOutcomeFromToolEnd(data) {
  if (!data || typeof data !== 'object') return null;
  const name = String(data.name || data.toolName || data.tool || '');
  if (name !== 'create_cognition') return null;
  const raw = typeof data.output === 'string' && data.output
    ? data.output
    : (typeof data.result_preview === 'string' ? data.result_preview : '');
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  if (parsed && typeof parsed === 'object' && typeof parsed.status === 'string') {
    if (parsed.status === 'applied') return { ok: true, result: parsed };
    if (parsed.status === 'pending_confirmation') return null;
    const reason = String(parsed.reason || parsed.code || 'blocked').slice(0, 200);
    const detail = _cognitionWriteIssueDetail(parsed);
    return { ok: false, reason, ...(detail ? { detail } : {}) };
  }
  if (data.isError === true) return { ok: false, reason: String(data.errorCode || raw || 'tool_error').slice(0, 200) };
  return null;
}

function _cognitionWriteIssueDetail(parsed) {
  const issues = parsed && Array.isArray(parsed.issues) ? parsed.issues : [];
  const issue = issues.find(row => row && typeof row.path === 'string' && typeof row.message === 'string');
  return issue ? `${issue.path}: ${issue.message}`.slice(0, 300) : '';
}

function _receiptsFromCognitionApplied(result) {
  const out = [];
  if (Array.isArray(result.recordIds) && result.recordIds.length) {
    const firstRecordId = String(result.recordIds[0]);
    out.push({
      target: 'ontology',
      id: firstRecordId,
      moduleId: typeof result.moduleId === 'string' && result.moduleId ? result.moduleId : firstRecordId,
      outcome: 'ontology-saved',
      summary: t('chat.cognition_write.ontology_summary', { count: result.recordIds.length }),
    });
  }
  if (typeof result.skillId === 'string' && result.skillId) {
    out.push({ target: 'asset', id: result.skillId, outcome: 'created', home: 'skill',
      summary: t('chat.cognition_write.skill_summary') });
  } else if (typeof result.assetId === 'string' && result.assetId) {
    out.push({ target: 'asset', id: result.assetId, outcome: 'created',
      summary: t('chat.cognition_write.asset_summary') });
  }
  return out;
}

/** 历史 process 条目双轨扫描：老格式原始事件（type event/progress 的
 *  item.event.stream==='tool'）与新格式投影条目（type chatItem 的
 *  kind==='toolExecution'）都留了 create_cognition 回执，逐条聚合。 */
function _scanCognitionWriteOutcomes(processItems) {
  const receipts = [];
  const failures = [];
  for (const item of Array.isArray(processItems) ? processItems : []) {
    if (!item || typeof item !== 'object') continue;
    const evt = (item.type === 'event' || item.type === 'progress') && item.event && typeof item.event === 'object'
      ? item.event : null;
    if (evt && evt.stream === 'tool') {
      const outcome = _cognitionWriteOutcomeFromToolEnd(evt.data);
      if (!outcome) continue;
      if (outcome.ok) receipts.push(..._receiptsFromCognitionApplied(outcome.result));
      else failures.push({ reason: outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}) });
      continue;
    }
    if (item.type === 'chatItem' && item.item && typeof item.item === 'object'
      && item.item.kind === 'toolExecution') {
      const payload = item.item.payload && typeof item.item.payload === 'object' ? item.item.payload : {};
      if (String(payload.toolName || '') !== 'create_cognition') continue;
      let parsed = null;
      try { parsed = JSON.parse(typeof payload.output === 'string' ? payload.output : ''); } catch { parsed = null; }
      if (parsed && typeof parsed === 'object' && parsed.status === 'applied') {
        receipts.push(..._receiptsFromCognitionApplied(parsed));
      } else if (parsed && typeof parsed === 'object' && typeof parsed.status === 'string'
        && parsed.status !== 'pending_confirmation') {
        const reason = String(parsed.reason || parsed.code || 'blocked').slice(0, 200);
        const detail = _cognitionWriteIssueDetail(parsed);
        failures.push({ reason, ...(detail ? { detail } : {}) });
      } else if (item.item.status === 'failed') {
        failures.push({ reason: String(payload.error || 'tool_error').slice(0, 200) });
      }
    }
  }
  return { receipts, failures };
}

function _mergeCognitionWriteOutcomes(state, outcomes) {
  const next = state || { receipts: [], failures: [] };
  for (const receipt of Array.isArray(outcomes?.receipts) ? outcomes.receipts : []) {
    if (!next.receipts.some(row => row.target === receipt.target && row.id === receipt.id && row.outcome === receipt.outcome))
      next.receipts.push(receipt);
  }
  for (const failure of Array.isArray(outcomes?.failures) ? outcomes.failures : []) {
    if (!next.failures.some(row => row.reason === failure.reason && row.detail === failure.detail))
      next.failures.push(failure);
  }
  return next;
}

const _cognitionWriteFeedbackStates = new WeakMap();

/** 流式与历史重放共用的挂载入口；回执与失败按气泡累积，块只创建一次。 */
function _mountCognitionWriteFeedback(msgOrBubble, outcomes) {
  const bubble = msgOrBubble?.querySelector ? msgOrBubble.querySelector('.chat-bubble') : msgOrBubble;
  if (!bubble) return;
  const state = _mergeCognitionWriteOutcomes(_cognitionWriteFeedbackStates.get(bubble), outcomes);
  if (!state.receipts.length && !state.failures.length) return;
  _cognitionWriteFeedbackStates.set(bubble, state);
  const html = [
    state.receipts.length ? _renderCognitionSaveReceiptsHtml(state.receipts) : '',
    ...state.failures.map(row => `<div class="chat-cognition-write-failed" role="status">${escapeHtml(t('chat.cognition_write.failed'))}${row.reason ? ` · ${escapeHtml(row.reason)}` : ''}${row.detail ? ` · ${escapeHtml(row.detail)}` : ''}</div>`),
  ].join('');
  if (!html) return;
  const existing = bubble.querySelector('.chat-cognition-write-feedback');
  if (existing) { existing.innerHTML = html; return; }
  const template = document.createElement('template');
  template.innerHTML = `<div class="chat-cognition-write-feedback">${html}</div>`;
  const block = template.content.firstElementChild;
  if (!block) return;
  const finalEl = bubble.querySelector('[data-role="final"]');
  bubble.insertBefore(block, finalEl && finalEl.parentElement === bubble ? finalEl : bubble.firstChild);
}









// ── Recall 使用反馈 →「本轮资产检索与带入状态」合并卡（拍板项 #8）─────────
// 2026-09-28 四病整改：带入回执与投影卡（事前面板）合并为一张状态卡；
// 它证明资产被选中或进入提示词，不单独证明最终回答实际采用。卡片实现收在
// recall-projection-card.js（同步
// 骨架 recallMemoryCardHtml + 投影数据异步补全 mountRecallProjectionCard）；
// 这里只保留同步入口与反馈绑定。旧互斥抑制（有投影卡就不出引用卡）已删。

function _renderRecallCitationsHtml(citations, fallback) {
  if (typeof window.recallMemoryCardHtml !== 'function') return '';
  return window.recallMemoryCardHtml(citations, fallback);
}

function _hydrateRecallCitations(messageEl, cid, messageId) {
  const host = messageEl?.querySelector?.('.chat-recall-citations');
  if (!host || host.dataset.feedbackBound === '1') return;
  const resolvedMessageId = String(messageId || messageEl?.dataset?.msgId || '');
  // 委托绑定（一次）：合并卡的投影部分是异步整卡重画的（mountRecallProjectionCard
  // 替换 host.innerHTML），按按钮绑定会在重画后失效——事件挂在 host 上才稳。
  host.dataset.feedbackBound = '1';
  host.addEventListener('click', async (event) => {
    // 折叠热区 = 整个头部（2026-09-29 二轮）：箭头只是指示图标，点头部任意处
    // 翻转。同一颗 host 上 hydrate 与 mount 两个委托都在听，翻转只在 hydrate
    // 认领（实现收在卡模块 recallCardToggleCollapsed），mount 不认头部点击——
    // 否则翻两次等于没翻。
    if (event.target?.closest?.('.chat-recall-citations-head')) {
      if (typeof window.recallCardToggleCollapsed === 'function') window.recallCardToggleCollapsed(host);
      return;
    }
    const button = event.target?.closest?.('[data-recall-feedback]');
    if (!button || button.disabled) return;
    const feedback = button.dataset.recallFeedback;
    // 逐行反馈：按钮钉在自己行的资产上——反馈只记给用户
    // 点的那条资产，不再连带同消息其他引用。行取包含按钮的已引用行（按钮自身
    // 也带 data-recall-asset-id，closest 从按钮起会只命中按钮自己）。
    const assetId = String(button.dataset.recallAssetId || '');
    if (!cid || !resolvedMessageId || !assetId || (feedback !== 'positive' && feedback !== 'negative')) return;
    const row = button.closest('.chat-recall-citation[data-recall-asset-id]');
    if (!row) return;
    if (row.dataset.feedbackBusy === '1' || row.dataset.feedbackSent === '1') return;
    row.dataset.feedbackBusy = '1';
    row.querySelectorAll('[data-recall-feedback]').forEach((item) => { item.disabled = true; });
    try {
      const result = await window.cogseed.invoke('recall.usage.feedback', {
        cid,
        messageId: resolvedMessageId,
        feedback,
        assetId,
      });
      if (!result?.ok) throw new Error(result?.error || 'Recall feedback failed');
      // 负反馈后认知资产面板的刷新不再走 window CustomEvent（2026-09-27
      // 刷新机制重写）：主进程写回执时经 recall store 广播 cognition:changed
      // （asset-usage-receipts → timeline 区块），面板订阅中枢自己重拉。
      const sent = new Set(String(host.dataset.feedbackAssets || '').split(',').filter(Boolean));
      sent.add(assetId);
      host.dataset.feedbackAssets = [...sent].join(',');
      // 整卡可能在请求期间被投影补全重画：按 assetId 重查当前渲染的行再落
      // 状态，不依赖请求前捕获的节点（CodeRabbit 校正）；行不在（极端重画）
      // 时 dataset 已记账，重画自然呈现已反馈态。
      const currentRow = host.querySelector(`.chat-recall-citation[data-recall-asset-id="${assetId}"]`);
      const targetRow = currentRow || row;
      targetRow.dataset.feedbackSent = '1';
      targetRow.classList.add('is-feedback-sent');
      const status = targetRow.querySelector('[data-recall-feedback-status]');
      const key = 'chat.recall.feedback_thanks';
      const value = typeof t === 'function' ? t(key) : key;
      if (status) status.textContent = value && value !== key ? value : 'Thanks for the feedback';
    } catch (error) {
      row.querySelectorAll('[data-recall-feedback]').forEach((item) => { item.disabled = false; });
      if (typeof uiAlert === 'function') await uiAlert((error && error.message) || String(error));
    } finally {
      row.dataset.feedbackBusy = '0';
    }
  });
  // 头部带 role="button"：键盘等效入口（Enter/Space 翻转折叠），忽略 IME 组合期。
  host.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (event.isComposing) return;
    if (!event.target?.closest?.('.chat-recall-citations-head')) return;
    event.preventDefault();
    if (typeof window.recallCardToggleCollapsed === 'function') window.recallCardToggleCollapsed(host);
  });
}

function _hydrateMessageCreatedSkillChip(msgDiv) {
  const chips = msgDiv.querySelectorAll('.chat-msg-created-agent-chip[data-skill-id]');
  for (const chip of chips) {
    if (chip.dataset.bound === '1') continue;
    chip.dataset.bound = '1';
    chip.addEventListener('click', async () => {
      const sid = chip.dataset.skillId;
      if (!sid) return;
      if (window.Monitor) (() => {})('created_skill_chip_open', { skill_id: sid });
      setView('skills');
      const featureLoader = typeof loadRendererFeature === 'function'
        ? loadRendererFeature
        : window.loadRendererFeature;
      if (typeof featureLoader === 'function') {
        try { await featureLoader('skills'); } catch { return; }
      }
      // Pre-check SKILL.md is readable; covers both "skill was deleted" and
      // "skill row exists but its files are missing" (entering the detail
      // would render a 'file not found' shell otherwise).
      try {
        const res = await apiFetch(`/api/skills/read?source=custom&id=${encodeURIComponent(sid)}&file=SKILL.md`);
        const data = await res.json();
        if (!data?.ok) return;
      } catch { return; }
      if (typeof _showSkillsDetailView === 'function') _showSkillsDetailView('custom', sid);
    });
  }
}

/**
 * Open a produced file, preferring the side pane.
 *
 * Side-previewable kinds (html / pdf / image) render next to the conversation
 * so the user can compare the page against what was asked for. Everything else
 * falls back to the fullscreen viewer, which owns markdown / text / office /
 * media. `openSideBrowser` returning false is the signal to fall back — that
 * keeps the kind list in one place instead of duplicating it here.
 */
function _openProducedFile(absPath) {
  if (!absPath) return;
  const base = absPath.split(/[\\/]/).pop() || absPath;
  const opts = currentCid ? { cid: currentCid } : undefined;
  if (typeof openSideBrowser === 'function' && openSideBrowser(absPath, base, opts || {})) return;
  if (typeof openChatFileViewer === 'function') openChatFileViewer(absPath, base, opts);
}

async function _openProducedFileLocally(absPath) {
  if (!absPath || !window.cogseed || typeof window.cogseed.invoke !== 'function') return;
  try {
    const result = await window.cogseed.invoke('workspace.openFileExternal', {
      path: absPath,
      ...(currentCid ? { cid: currentCid } : {}),
    });
    if (!result?.ok) throw new Error(result?.error || 'failed');
  } catch (error) {
    const reason = (error && error.message) || String(error);
    const message = t('chat.produced_open_local_failed', { reason });
    if (typeof uiAlert === 'function') await uiAlert(message);
  }
}

function _hydrateMessageProducedChips(msgDiv) {
  const rows = msgDiv.querySelectorAll('.chat-msg-produced-item[data-produced-path]');
  rows.forEach((row) => {
    const main = row.querySelector('.chat-msg-produced-main');
    const openBtn = row.querySelector('.chat-msg-produced-open-btn');
    const menuBtn = row.querySelector('.chat-msg-produced-menu-btn');
    const invalid = row.dataset.resultStatus === 'invalid';
    const fallbacks = String(row.dataset.resultFallbacks || '').split(',').filter(Boolean);
    const openExternal = row.dataset.openExternal === '1';
    if (main && main.dataset.bound !== '1') {
      main.dataset.bound = '1';
      main.addEventListener('click', (e) => {
        e.stopPropagation();
        if (openExternal) void _openProducedFileLocally(row.dataset.producedPath);
        else _openProducedFile(row.dataset.producedPath);
      });
    }
    if (openBtn && openBtn.dataset.bound !== '1') {
      openBtn.dataset.bound = '1';
      openBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (openExternal) {
          void _openProducedFileLocally(row.dataset.producedPath);
        } else {
          _openProducedFile(row.dataset.producedPath);
        }
      });
    }
    if (menuBtn && menuBtn.dataset.bound !== '1') {
      menuBtn.dataset.bound = '1';
      menuBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const p = row.dataset.producedPath;
        if (!p || !window.ConversationInfo || typeof window.ConversationInfo.openFileMenu !== 'function') return;
        const base = p.split(/[\\/]/).pop() || p;
        window.ConversationInfo.openFileMenu(menuBtn, p, base, {
          cid: currentCid || '',
          ...(invalid ? { allowedActions: fallbacks.includes('reveal') ? ['reveal'] : [] } : {}),
          onDeleted: () => {
            row.remove();
            const footer = msgDiv.querySelector('.chat-msg-produced');
            if (footer && !footer.querySelector('.chat-msg-produced-item')) footer.remove();
            try {
              const produced = JSON.parse(msgDiv.dataset.produced || '[]');
              msgDiv.dataset.produced = JSON.stringify(
                Array.isArray(produced) ? produced.filter((item) => item !== p) : [],
              );
            } catch (_) { msgDiv.dataset.produced = '[]'; }
          },
        });
      });
    }
  });
}

function _showFileMissingToast(name) {
  const label = String(name || '').trim();
  let message = label ? `The file "${label}" no longer exists.` : 'The file no longer exists.';
  try {
    const got = t('chat.file_missing_toast', { name: label });
    if (got && got !== 'chat.file_missing_toast') message = got;
  } catch (_) { /* keep fallback */ }
  if (typeof uiToast === 'function') uiToast(message, { variant: 'warning' });
  else if (typeof uiAlert === 'function') uiAlert(message);
}

function _hydrateMessageAttachmentThumbs(msgDiv, cid) {
  // Image chips have a thumb we want to enlarge via the lightbox; the rest
  // (pdf / office / text / video) get the same kind-aware viewer as produced
  // chips. Video chips have inline <video> controls in the bubble already;
  // their explicit floating-player button opens the same file-backed preview
  // as the conversation sidebar so the header actions stay consistent.
  // We rely on `_chatMediaUrl(cid, name)` having loaded the bytes for
  // images so the lightbox can reuse the already-cached resource.
  const allChips = msgDiv.querySelectorAll('.chat-msg-attach');
  allChips.forEach((chip) => {
    if (chip.classList.contains('is-video')) {
      const btn = chip.querySelector('[data-attach-video-open="1"]');
      if (!btn || btn.dataset.bound === '1') return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (typeof openChatFileViewer !== 'function') return;
        const name = chip.dataset.attachName || (chip.querySelector('.chat-msg-attach-label')?.textContent || '').trim();
        const chipCid = chip.dataset.attachCid || cid;
        if (!name || !chipCid) return;
        const video = chip.querySelector('video.chat-msg-attach-video');
        const startTime = video && Number.isFinite(Number(video.currentTime)) ? Math.max(0, Number(video.currentTime) || 0) : 0;
        const duration = video && Number.isFinite(Number(video.duration)) ? Math.max(0, Number(video.duration) || 0) : 0;
        const ended = !!(video && video.ended);
        const playbackOpts = { cid: chipCid, autoplay: true, startTime, duration, ended };
        try { if (video && typeof video.pause === 'function') video.pause(); } catch (_) {}
        try { if (window.Monitor) (() => {})('chat_attachment_video_floating_open'); } catch (_) {}
        try {
          const res = await window.cogseed.invoke('attachments.absPath', { cid: chipCid, name });
          if (!res || !res.ok || !res.path) {
            _convLog.warn('attachments.absPath video failed', { cid: chipCid, name, error: res && res.error });
            _showFileMissingToast(name);
            return;
          }
          openChatFileViewer(res.path, name, playbackOpts);
        } catch (err) {
          _convLog.warn('attachments.absPath video threw', { cid: chipCid, name, error: String(err && err.message || err) });
          _showFileMissingToast(name);
        }
      });
      return;
    }
    if (chip.classList.contains('is-audio')) return;
    if (chip.classList.contains('is-image')) {
      const img = chip.querySelector('img.chat-msg-attach-thumb');
      if (!img) return;
      chip.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (typeof openChatImageLightbox === 'function') {
          const name = chip.dataset.attachName || '';
          const chipCid = chip.dataset.attachCid || cid;
          let opts;
          if (name && chipCid) {
            try {
              const res = await window.cogseed.invoke('attachments.absPath', { cid: chipCid, name });
              if (res && res.ok && res.path) opts = { absPath: res.path, cid: chipCid };
              else {
                _convLog.warn('attachments.absPath image failed', { cid: chipCid, name, error: res && res.error });
                _showFileMissingToast(name);
                return;
              }
            } catch (err) {
              _convLog.warn('attachments.absPath image threw', { cid: chipCid, name, error: String(err && err.message || err) });
              _showFileMissingToast(name);
              return;
            }
          }
          openChatImageLightbox(img.src, name, opts);
        }
      });
      return;
    }
    // Non-image, non-video attachment chip → open the file viewer. The
    // chip carries `(cid, name)`, not an absolute path; resolve via
    // `attachments.absPath` so the viewer keeps a single "abs path in"
    // contract. cid flows through to the viewer so reveal / read scope
    // includes the per-conversation attachment dir.
    const name = chip.dataset.attachName || (chip.querySelector('.chat-msg-attach-label')?.textContent || '').trim();
    const chipCid = chip.dataset.attachCid || cid;
    if (!name || !chipCid) return;
    chip.classList.add('is-clickable');
    chip.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (typeof openChatFileViewer !== 'function') return;
      try {
        const res = await window.cogseed.invoke('attachments.absPath', { cid: chipCid, name });
        if (!res || !res.ok || !res.path) {
          _convLog.warn('attachments.absPath failed', { cid: chipCid, name, error: res && res.error });
          _showFileMissingToast(name);
          return;
        }
        openChatFileViewer(res.path, name, { cid: chipCid });
      } catch (err) {
        _convLog.warn('attachments.absPath threw', { cid: chipCid, name, error: String(err && err.message || err) });
        _showFileMissingToast(name);
      }
    });
  });
}

// Wire `paste` on a textarea to the same upload pipeline as the "+" button.
// Triggers when the clipboard contains any File entries — screenshots from
// the OS clipboard (Cmd/Ctrl+Shift+screenshot) and files copied from Finder
// / Explorer both land in `clipboardData.files`. Plain-text pastes have an
// empty FileList and fall through to the textarea's native paste handler.
function _bindChatPasteAttach(inputSelector, getCid) {
  const el = document.querySelector(inputSelector);
  if (!el || el.dataset.pasteBound === '1') return;
  el.addEventListener('paste', (e) => {
    const cid = getCid();
    if (!cid) return;
    const cd = e.clipboardData;
    if (!cd || !cd.files || !cd.files.length) return;
    e.preventDefault();
    // Fire-and-forget — _chatAttachUpload paints placeholder chips
    // synchronously before any network IO, so the user sees the chip
    // appear at the top of the input area as soon as the paste lands.
    _chatAttachUpload(cid, cd.files, 'paste');
  });
  el.dataset.pasteBound = '1';
}

// Same upload pipeline, drop variant. Binds on the input-area wrapper so
// the user has a generous target — dropping on the textarea, the chip
// row, or the toolbar all land here. dragover/dragenter must preventDefault
// to mark the area as a drop target (otherwise the browser refuses the
// drop and falls through to the page-level navigate-to-file behaviour).
function _bindChatDropAttach(wrapSelector, getCid) {
  const el = document.querySelector(wrapSelector);
  if (!el || el.dataset.dropBound === '1') return;
  const isAttachDrag = (e) => {
    const types = e.dataTransfer && e.dataTransfer.types;
    if (!types) return false;
    for (let i = 0; i < types.length; i++) {
      if (types[i] === 'Files' || types[i] === COGSEED_FILE_DRAG_MIME) return true;
    }
    return false;
  };
  const allow = (e) => {
    if (!isAttachDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  el.addEventListener('dragover', allow);
  el.addEventListener('dragenter', allow);
  el.addEventListener('drop', (e) => {
    if (!isAttachDrag(e)) return;
    e.preventDefault();
    const cid = getCid();
    if (!cid) return;
    // A dropped directory becomes a folder snapshot the model reads on demand,
    // so it must go through the path-based import. `webkitGetAsEntry` is only
    // readable synchronously inside the drop handler — after any await the
    // dataTransfer is neutered — hence this check comes first.
    if (_chatDropHasDirectory(e.dataTransfer)) {
      _chatAttachImportDropped(cid, e.dataTransfer.files);
      return;
    }
    const internalFiles = _chatAttachInternalDragItems(e.dataTransfer);
    if (internalFiles.length) {
      _chatAttachImportPaths(cid, internalFiles, 'internal_drop');
      return;
    }
    _chatAttachUpload(cid, e.dataTransfer.files, 'drop');
  });
  el.dataset.dropBound = '1';
}

/** True when any item in the drop is a directory. Pure enough to keep the
 *  drop handler readable; guarded because `webkitGetAsEntry` is Chromium-only
 *  and can throw on synthetic drops. */
function _chatDropHasDirectory(dataTransfer) {
  const items = dataTransfer && dataTransfer.items;
  if (!items || !items.length) return false;
  for (let i = 0; i < items.length; i++) {
    try {
      const entry = items[i] && items[i].webkitGetAsEntry && items[i].webkitGetAsEntry();
      if (entry && entry.isDirectory) return true;
    } catch (_) { /* not a real filesystem entry */ }
  }
  return false;
}

function _initChatAttachInput() {
  const btn = document.getElementById('chat-attach-btn');
  if (!btn || btn.dataset.bound === '1') return;
  btn.addEventListener('click', () => {
    if (!currentCid) return;
    _chatAttachPickAndUpload(currentCid, 'picker');
  });
  _bindChatPasteAttach('#chat-input', () => currentCid);
  _bindChatDropAttach('.chat-input-area', () => currentCid);
  btn.dataset.bound = '1';
}

// The commander (new-chat) tab's "+" button uses the same upload
// pipeline; the only difference is that it passes DRAFT_CID instead of
// a real conversation cid. After the user clicks send,
// handleNewChatSubmit calls adopt to move the whole local `main_chat/`
// draft directory to the freshly-minted cid; the pre-processing cache
// follows in place and doesn't need to be rerun.

function _initNewChatAttachInput() {
  const btn = document.getElementById('new-chat-attach-btn');
  if (!btn || btn.dataset.bound === '1') return;
  btn.addEventListener('click', () => _chatAttachPickAndUpload(DRAFT_CID, 'picker'));
  _bindChatPasteAttach('#new-chat-input', () => DRAFT_CID);
  _bindChatDropAttach('.new-chat-input-area', () => DRAFT_CID);
  btn.dataset.bound = '1';
}

// ─── Conversation list ───

let _loadConversationsInFlight = null;
let _loadConversationsMode = '';
let _conversationListLocalGeneration = 0;
let _conversationDeferredBuckets = { last30: 0, older: 0 };
const _loadedConversationProjectIds = new Set();
const _conversationProjectPages = new Map();
const _projectConversationLoads = new Map();
const _conversationRowHydrationLoads = new Map();
const _oldConversationPages = {
  last30: { initialized: false, total: 0, nextOffset: 0, loading: false },
  older: { initialized: false, total: 0, nextOffset: 0, loading: false },
};

function _startupConversationParams() {
  let activeCid = '';
  try {
    const saved = JSON.parse(localStorage.getItem('last_view') || 'null');
    if (saved && saved.view === 'conversation') activeCid = String(saved.cid || '');
  } catch (_) {}
  const expanded = (typeof _projectsExpanded === 'object' && _projectsExpanded)
    ? Object.keys(_projectsExpanded).filter((pid) => _projectsExpanded[pid])
    : [];
  const params = new URLSearchParams({ mode: 'startup' });
  if (activeCid) params.set('active_cid', activeCid);
  if (expanded.length) params.set('expanded_projects', expanded.join(','));
  return params.toString();
}

function _replaceConversationSlice(rows, shouldReplace) {
  const incoming = Array.isArray(rows) ? rows : [];
  const keep = (Array.isArray(conversations) ? conversations : []).filter((c) => !shouldReplace(c));
  conversations = keep.concat(incoming);
}

function _appendConversationSlice(rows) {
  const byCid = new Map((Array.isArray(conversations) ? conversations : [])
    .filter((c) => c && c.conversation_id)
    .map((c) => [c.conversation_id, c]));
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && row.conversation_id) byCid.set(row.conversation_id, row);
  }
  conversations = Array.from(byCid.values());
}

async function _hydrateConversationRow(cid, { refresh = false } = {}) {
  const id = String(cid || '');
  if (!id) return null;
  if (!refresh && Array.isArray(conversations)) {
    const existing = conversations.find((row) => row && row.conversation_id === id);
    if (existing) return existing;
  }
  const active = _conversationRowHydrationLoads.get(id);
  if (active && !refresh) return active;
  const run = (async () => {
    try {
      const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}`);
      const data = await res.json();
      if (!data?.ok || data.conversation?.conversation_id !== id || _conversationRowHydrationLoads.get(id) !== run) return null;
      if (refresh) _markConversationListLocallyChanged();
      _appendConversationSlice([data.conversation]);
      return data.conversation;
    } catch (err) {
      _convLog.warn('hydrate conversation row failed', err);
      return null;
    } finally {
      if (_conversationRowHydrationLoads.get(id) === run) _conversationRowHydrationLoads.delete(id);
    }
  })();
  _conversationRowHydrationLoads.set(id, run);
  return run;
}

async function _refreshConversationSpaceBinding(cid) {
  if (!(await _hydrateConversationRow(cid, { refresh: true }))) return;
  _sortConversationCacheForSidebar();
  renderConversationList();
  if (cid === currentCid) {
    _refreshChatHeader();
    window.refreshWorkspaceChip?.();
  }
}

function _markConversationListLocallyChanged() {
  _conversationListLocalGeneration += 1;
}

function _projectConversationPageInfo(projectId) {
  return _conversationProjectPages.get(String(projectId || '')) || null;
}

function _projectConversationHasMore(projectId) {
  const page = _projectConversationPageInfo(projectId);
  return !!page && Number.isSafeInteger(page.nextOffset) && page.nextOffset >= 0;
}

function _projectConversationTotal(projectId) {
  const page = _projectConversationPageInfo(projectId);
  return page ? Number(page.total) || 0 : 0;
}

/** Finish the pages for projects that were visible in the startup slice.
 * Startup still paints only the first page, but an expanded project should
 * not remain permanently truncated just because its first request was the
 * bounded startup request. Yield between pages so the first paint and other
 * renderer work get a chance to run. */
async function _backfillStartupProjectConversations(projectIds, requestGeneration) {
  const ids = Array.from(new Set(
    (Array.isArray(projectIds) ? projectIds : [])
      .map((pid) => String(pid || ''))
      .filter(Boolean),
  ));
  for (const pid of ids) {
    while (requestGeneration === _conversationListLocalGeneration
      && _projectConversationHasMore(pid)) {
      const before = _projectConversationPageInfo(pid)?.nextOffset;
      try {
        await loadConversationProject(pid, { append: true });
      } catch (err) {
        _convLog.warn('startup project conversation backfill failed', { projectId: pid, error: err });
        break;
      }
      const after = _projectConversationPageInfo(pid)?.nextOffset;
      // Avoid retrying forever if a malformed response returns the same
      // cursor. The visible load-more control remains available in that case.
      if (after !== null && after === before) break;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
}

async function loadConversations(options = {}) {
  // Routine refreshes retain the bounded startup slice. A caller must opt in
  // explicitly when its UI genuinely needs every conversation.
  const startup = !(options && options.full === true);
  if (_loadConversationsInFlight) {
    if (startup || _loadConversationsMode === 'full') return _loadConversationsInFlight;
    await _loadConversationsInFlight;
    return loadConversations(options);
  }
  _loadConversationsMode = startup ? 'startup' : 'full';
  const requestGeneration = _conversationListLocalGeneration;
  _loadConversationsInFlight = (async () => {
    try {
      const url = startup
        ? `/api/conversations/list?${_startupConversationParams()}`
        : '/api/conversations/list';
      const res = await apiFetch(url);
      const data = await res.json();
      if (data.ok) {
        if (requestGeneration !== _conversationListLocalGeneration) return;
        conversations = data.conversations || [];
        _applyWaitingApprovalFromRows(conversations);
        _initWaitingApprovalSync();
        _conversationDeferredBuckets = startup
          ? { last30: Number(data.deferred_unprojected?.last30) || 0, older: Number(data.deferred_unprojected?.older) || 0 }
          : { last30: 0, older: 0 };
        _loadedConversationProjectIds.clear();
        _conversationProjectPages.clear();
        if (startup) {
          const pagination = data.project_pagination && typeof data.project_pagination === 'object'
            ? data.project_pagination : {};
          for (const pid of data.loaded_project_ids || []) {
            const key = String(pid);
            const info = pagination[key] || {};
            const next = info.next_offset === null ? null : Number(info.next_offset);
            const nextOffset = Number.isSafeInteger(next) && next >= 0 ? next : null;
            _conversationProjectPages.set(key, {
              initialized: true,
              total: Number(info.total) || 0,
              nextOffset,
            });
            if (nextOffset === null) _loadedConversationProjectIds.add(key);
          }
          for (const bucket of ['last30', 'older']) {
            _oldConversationPages[bucket] = {
              initialized: false,
              total: Number(_conversationDeferredBuckets[bucket]) || 0,
              nextOffset: 0,
              loading: false,
            };
          }
        } else if (Array.isArray(_projectsCache)) {
          for (const p of _projectsCache) {
            if (!p || !p.project_id) continue;
            _loadedConversationProjectIds.add(p.project_id);
            _conversationProjectPages.set(p.project_id, {
              initialized: true,
              total: (conversations || []).filter((c) => c && c.project_id === p.project_id).length,
              nextOffset: null,
            });
          }
          for (const bucket of ['last30', 'older']) {
            _oldConversationPages[bucket] = {
              initialized: true,
              total: (conversations || []).filter((c) => !(c.project_id && c.space_id)
                && timeBucket(_conversationActivityIso(c), new Date()) === bucket).length,
              nextOffset: null,
              loading: false,
            };
          }
        }
        renderConversationList();
        if (startup && requestGeneration === _conversationListLocalGeneration) {
          await _backfillStartupProjectConversations(data.loaded_project_ids, requestGeneration);
        }
      }
    } catch (e) {
      _convLog.error('load conversations failed', e);
      if (window.Monitor) (() => {})('load_conversations', { error_message: (e && e.message) || String(e) });
    } finally {
      _loadConversationsInFlight = null;
      _loadConversationsMode = '';
    }
  })();
  return _loadConversationsInFlight;
}

async function loadConversationProject(projectId, options = {}) {
  const pid = String(projectId || '');
  const append = options && options.append === true;
  const currentPage = _conversationProjectPages.get(pid);
  if (!pid || (!append && currentPage?.initialized)) return;
  if (append && !_projectConversationHasMore(pid)) return;
  const existing = _projectConversationLoads.get(pid);
  if (existing) return existing;
  const requestGeneration = _conversationListLocalGeneration;
  const run = (async () => {
    const offset = append ? currentPage.nextOffset : 0;
    const res = await apiFetch(`/api/conversations/list?mode=project&project_id=${encodeURIComponent(pid)}&offset=${offset}`);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'project conversation list failed');
    if (requestGeneration !== _conversationListLocalGeneration) return;
    if (append) _appendConversationSlice(data.conversations);
    else _replaceConversationSlice(data.conversations, (c) => c && c.project_id === pid);
    const next = data.next_offset === null ? null : Number(data.next_offset);
    const nextOffset = Number.isSafeInteger(next) && next >= 0 ? next : null;
    _conversationProjectPages.set(pid, {
      initialized: true,
      total: Number(data.total) || 0,
      nextOffset,
    });
    if (nextOffset === null) _loadedConversationProjectIds.add(pid);
    else _loadedConversationProjectIds.delete(pid);
    renderConversationList();
  })();
  _projectConversationLoads.set(pid, run);
  try { await run; } finally { if (_projectConversationLoads.get(pid) === run) _projectConversationLoads.delete(pid); }
}

async function _loadOldUnprojectedConversations(bucket) {
  if (bucket !== 'last30' && bucket !== 'older') return;
  const page = _oldConversationPages[bucket];
  if (!page || page.loading || (page.initialized && page.nextOffset === null)) return;
  page.loading = true;
  const offset = page.initialized ? page.nextOffset : 0;
  const run = (async () => {
    const res = await apiFetch(`/api/conversations/list?mode=old_unprojected&bucket=${bucket}&offset=${offset}`);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'old conversation list failed');
    if (page.initialized) _appendConversationSlice(data.conversations);
    else _replaceConversationSlice(data.conversations, (c) => c && !c.space_id && !c.pinned_at
      && timeBucket(_conversationActivityIso(c), new Date()) === bucket);
    const next = data.next_offset === null ? null : Number(data.next_offset);
    page.initialized = true;
    page.total = Number(data.total) || 0;
    page.nextOffset = Number.isSafeInteger(next) && next >= 0 ? next : null;
    _conversationDeferredBuckets[bucket] = page.total;
    renderConversationList();
  })();
  try { await run; } finally { page.loading = false; }
}

// Keep the subscription hook stable for callers; the open-source build has no
// remote conversation activity channel to bind here.
let _relayActivityWatchStarted = false;
function startRelayActivitySubscription() {
  if (_relayActivityWatchStarted) return;
  _relayActivityWatchStarted = true;
}

// `timeBucket` + `_BUCKET_ORDER` live in modules/conv-bucket.js (loaded
// ahead of this file in index.html). Kept as a separate file so its pure
// helper can be fixture-tested via the §9 CJS bridge without dragging the
// whole renderer-side global graph (createLogger / IPC) into vitest.

// Move a conversation to the top of the sidebar list and re-render.
// Called whenever a non-internal message lands on a cid so the list stays
// ordered by pin state first, then last activity (matches backend
// listConversations sort on the next full reload).
// rAF 合并（仅热路径）：多 agent turn 会在同一帧内连发多个 message 事件，
// 每个事件都全量排序 + innerHTML 重建侧栏是流式期间卡顿主因。行已在
// 列表中时数据（last_active_at）即时更新、排序与渲染每帧至多一次——
// 视觉更新延迟 ≤16ms，不可感知。冷启动水合（缓存外新任务行）保持
// 同步渲染：新任务需要立即可见。
let _bumpScheduled = false;
async function _bumpConvToTop(cid) {
  if (!cid) return;
  if (!Array.isArray(conversations)) conversations = [];
  let c = conversations.find((row) => row && row.conversation_id === cid);
  const hydrated = !c;
  if (!c) {
    c = await _hydrateConversationRow(cid);
    if (!c) return;
  }
  _markConversationListLocallyChanged();
  c.last_active_at = new Date().toISOString();
  if (hydrated) {
    _sortConversationCacheForSidebar();
    renderConversationList();
    return;
  }
  if (_bumpScheduled) return;
  _bumpScheduled = true;
  requestAnimationFrame(() => {
    _bumpScheduled = false;
    _sortConversationCacheForSidebar();
    renderConversationList();
  });
}

function _compareConversationsForSidebar(a, b) {
  const ap = (a && a.pinned_at) || '';
  const bp = (b && b.pinned_at) || '';
  if (ap && !bp) return -1;
  if (!ap && bp) return 1;
  if (ap && bp) {
    const pinCmp = bp.localeCompare(ap);
    if (pinCmp) return pinCmp;
  }
  return ((b && b.last_active_at) || '').localeCompare((a && a.last_active_at) || '');
}

function _sortConversationCacheForSidebar() {
  if (!Array.isArray(conversations)) return;
  conversations.sort(_compareConversationsForSidebar);
}

function _conversationActivityIso(c) {
  return (c && (c.last_active_at || c.updated_at || c.created_at)) || '';
}

function _conversationBucketScope(itemOpts = {}) {
  return String(itemOpts.bucketScope || itemOpts.scope || (itemOpts.nested ? 'nested' : 'sidebar'));
}

function _conversationBucketKey(scope, bucket) {
  return `${scope}:${bucket}`;
}

function _isLazyConversationBucket(bucket) {
  return bucket === 'last30' || bucket === 'older';
}

function _renderConversationTimeBucketList(items, itemOpts = {}) {
  const rows = (Array.isArray(items) ? items : []).filter(Boolean).slice();
  rows.sort(_compareConversationsForSidebar);
  const pinned = [];
  const rest = [];
  for (const c of rows) {
    if (c && c.pinned_at) pinned.push(c);
    else rest.push(c);
  }
  const now = new Date();
  const buckets = { today: [], yesterday: [], last7: [], last30: [], older: [] };
  for (const c of rest) {
    buckets[timeBucket(_conversationActivityIso(c), now)].push(c);
  }
  const parts = [];
  const scope = _conversationBucketScope(itemOpts);
  const lazyOldBuckets = itemOpts.lazyOldBuckets !== false;
  const deferredBucketCounts = itemOpts.deferredBucketCounts || {};
  const loadMoreBuckets = itemOpts.loadMoreBuckets || {};
  for (const c of pinned) parts.push(_renderConversationSidebarItem(c, itemOpts));
  for (const b of _BUCKET_ORDER) {
    const bucketItems = buckets[b];
    const deferredCount = Math.max(0, Number(deferredBucketCounts[b]) || 0);
    if (!bucketItems.length && !deferredCount) continue;
    const headerKey = `sidebar.bucket.${b}`;
    const collapsible = lazyOldBuckets && _isLazyConversationBucket(b);
    const bucketKey = _conversationBucketKey(scope, b);
    const expanded = !collapsible || _conversationExpandedBuckets.has(bucketKey);
    if (collapsible) {
      parts.push(`<button type="button" class="conv-list-section-header is-collapsible${expanded ? '' : ' is-collapsed'}"
        data-conv-bucket-toggle="1" data-conv-bucket="${escapeHtml(b)}" data-conv-bucket-scope="${escapeHtml(scope)}"
        aria-expanded="${expanded ? 'true' : 'false'}">
        <span class="conv-list-section-caret" aria-hidden="true">${_uiIconHtml(expanded ? 'chevron-down' : 'chevron-right', 'conv-list-section-caret-icon')}</span>
        <span class="conv-list-section-label" data-i18n="${headerKey}">${escapeHtml(t(headerKey))}</span>
        <span class="conv-list-section-count">${Math.max(bucketItems.length, deferredCount)}</span>
        <span class="conv-list-section-rule" aria-hidden="true"></span>
      </button>`);
      if (!expanded) continue;
    } else {
      parts.push(`<div class="conv-list-section-header" data-i18n="${headerKey}">${escapeHtml(t(headerKey))}</div>`);
    }
    for (const c of bucketItems) parts.push(_renderConversationSidebarItem(c, itemOpts));
    if (loadMoreBuckets[b]) {
      parts.push(uiButton({
        label: t('sidebar.load_more_conversations'),
        role: 'ghost',
        size: 'sm',
        className: 'conversation-list-load-more',
        attrs: { 'data-conv-bucket-more': '1', 'data-conv-bucket': b, 'data-conv-bucket-scope': scope },
      }));
    }
  }
  return parts.join('');
}

/** A2A 会话标识（PRD FR-18/§8）：列表里标出这是跨账号会话及其当前状态。
 *  已结束的会话不再打标（D-19：删除联系人后才结束）。 */
function _convA2aBadge(conversation) {
  const marker = conversation && conversation.a2a;
  if (!marker || !marker.state || marker.state === 'ended') return '';
  const inbound = marker.inbound === true || marker.role === 'receiver';
  const label = inbound ? t('chat.a2a.incoming') : t('chat.a2a.badge');
  // 接访会话等的是本人确认：读成「等待对方接受」会让用户以为在等对面回话。
  // 过期同理：`chat.a2a.expired`（"对方未响应"）是提问方视角；来访方必须读成
  // 「我方未及时接待」。
  const stateKey = inbound && marker.state === 'waiting'
    ? 'chat.a2a.incoming_waiting'
    : inbound && marker.state === 'expired'
      ? 'chat.a2a.incoming_expired'
      : `chat.a2a.${marker.state}`;
  const stateText = t(stateKey);
  const tone = marker.state === 'waiting' ? 'warning' : (marker.state === 'active' ? 'info' : 'neutral');
  const badge = typeof uiBadge === 'function'
    ? uiBadge({ label, tone, className: 'conv-item-a2a-badge' })
    : `<span class="conv-item-a2a-badge">${escapeHtml(label)}</span>`;
  return `<span class="conv-item-a2a" title="${escapeHtml(stateText)}">${badge}<span class="conv-item-a2a-state">${escapeHtml(stateText)}</span></span>`;
}

function _renderConversationSidebarItem(c, opts = {}) {
  const cid = escapeHtml(c.conversation_id);
  const rawTitle = c.title || t('chat.new_conv_title');
  const title = escapeHtml(rawTitle);
  // 未命名会话（尚无用户标题）在列表中弱化显示，避免满屏「新任务」占据视觉焦点。
  const isUntitled = !c.title;
  const editing = _conversationInlineRenameCid === c.conversation_id;
  const isPinned = !!c.pinned_at;
  const hidePin = !!opts.hidePin;
  const menuTitle = escapeHtml(t('project.menu.more_actions'));
  // ZCode 式行内相对时间（58分 / 3小时 / 6小时）：最近任务平铺列表没有时间桶标题，
  // 行尾的相对时间承担「新近度」信号。置顶区/空间组同样受益（一眼看出哪些最近动过）。
  // data-time-iso 是 ticker 定点刷新的时间源（见 _refreshConversationRelativeTimes）。
  const timeText = _renderConversationRelativeTime(c);
  const timeHtml = timeText
    ? `<span class="conv-item-time" data-time-iso="${escapeHtml(_conversationActivityIso(c) || '')}" title="${escapeHtml(_conversationAbsoluteTime(c))}">${escapeHtml(timeText)}</span>`
    : '';
  const runningHtml = _convTaskStatusLine(c.conversation_id);
  const a2aBadgeHtml = _convA2aBadge(c);
  const titleNode = editing
    ? uiInput({
        id: `conv-item-title-input-${c.conversation_id}`,
        className: 'conv-item-title-input',
        value: rawTitle,
        attrs: { 'data-conv-rename-cid': c.conversation_id, autocomplete: 'off', spellcheck: 'false' },
      })
    : `<div class="conv-item-title${isUntitled ? ' conv-item-title-untitled' : ''}" title="${title}">${title}</div>`;
  const classes = [
    'conv-item',
    opts.nested ? 'conv-item-nested' : '',
    currentCid === c.conversation_id ? 'active' : '',
    isPinned ? 'is-pinned' : '',
    hidePin ? 'no-pin' : '',
  ].filter(Boolean).join(' ');
  const selectionHtml = _conversationMergeSelectionActive
    ? `<button type="button" class="conv-item-select${_conversationMergeSelection.has(c.conversation_id) ? ' is-selected' : ''}"
        data-conv-select-cid="${cid}" aria-pressed="${_conversationMergeSelection.has(c.conversation_id) ? 'true' : 'false'}"
        aria-label="${escapeHtml(t('chat.merge.select_conversation'))}"><span aria-hidden="true"></span></button>`
    : '';
  const actionsHtml = `
        <span class="conv-item-actions">
          <button type="button" class="conv-item-action conv-item-menu"
                  data-conv-menu-cid="${cid}" data-hide-pin="${hidePin ? '1' : '0'}"
                  title="${menuTitle}" aria-label="${menuTitle}">
            ${_uiIconHtml('more-horizontal', 'conv-item-menu-icon')}
          </button>
        </span>`;
  return `
    <div class="${classes}" data-cid="${cid}">
      <div class="conv-item-row">
        ${selectionHtml}
        ${a2aBadgeHtml}
        ${runningHtml}
        ${titleNode}
        ${timeHtml}
        ${actionsHtml}
      </div>
    </div>
  `;
}

// SidebarTasks：三态互斥——真在跑 → 转圈；只剩「等用户批准」→ 共享状态标签
// （uiStatusPill，见 ui-status.js）；其余 → 什么都不显示。排队与计划数据仍保留在
// 各自状态源中，不挤占紧凑的侧栏任务行。
// 列表/单条 hydrate 返回的 `waiting_approval` 直接落进映射：**陈旧会话不会被
// 轮询**（闲置的会话没有 runtime 同步），它的"等批准"只能靠这条路标出来。
// 只处理本次返回里出现的行，不动其它 cid。
function _applyWaitingApprovalFromRows(rows) {
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    const cid = row && row.conversation_id;
    if (!cid) continue;
    _setConvWaitingApproval(cid, row.waiting_approval === true);
  }
}

// 绝对同步：以 main 的索引为准，对**全部已知行**增/删标记。只增不减会让标签在
// 用户批准/中止之后一直挂着（真机反馈）。兜底轮询 60s 一次，且只在窗口可见时。
let _waitingApprovalSyncTimer = null;
async function _syncWaitingApprovalFlags() {
  try {
    const api = window.cogseed;
    if (!api || typeof api.invoke !== 'function') return;
    const res = await api.invoke('conversations.waitingApproval', {});
    if (!res || res.ok === false) return;
    const flagged = new Set(
      (Array.isArray(res.conversations) ? res.conversations : []).map(String).filter(Boolean),
    );
    const known = new Set();
    for (const conv of (Array.isArray(conversations) ? conversations : [])) {
      if (conv && conv.conversation_id) known.add(String(conv.conversation_id));
    }
    if (currentCid) known.add(String(currentCid));
    const changed = [];
    for (const cid of known) {
      const before = _latestWaitingApproval.has(cid);
      _setConvWaitingApproval(cid, flagged.has(cid));
      if (before !== _latestWaitingApproval.has(cid)) changed.push(cid);
    }
    for (const cid of [..._latestWaitingApproval.keys()]) {
      if (!known.has(cid)) { _latestWaitingApproval.delete(cid); changed.push(cid); }
    }
    // 只增量刷新受影响的行：整树重绘会牵动分页/懒加载流程（测试与真机都验证过）。
    for (const cid of changed) {
      if (typeof _refreshConvTaskLine === 'function') _refreshConvTaskLine(cid);
    }
  } catch (_) { /* 同步失败不影响渲染 */ }
}

function _initWaitingApprovalSync() {
  if (_waitingApprovalSyncTimer) return;
  // 宿主可能没有 setInterval（隔离渲染夹具就是这样，见
  // "renders the list without throwing in a host that has no setInterval"）。
  if (typeof setInterval !== 'function') return;
  _waitingApprovalSyncTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    void _syncWaitingApprovalFlags();
  }, 60_000);
}

function _setConvWaitingApproval(cid, waiting) {
  if (!cid) return;
  if (waiting) _latestWaitingApproval.set(cid, true);
  else _latestWaitingApproval.delete(cid);
}

function _convTaskStatusLine(cid) {
  if (!cid) return '';
  const inFlight = (_latestInFlight.get(cid) || []).filter(Boolean).length;
  if (inFlight > 0 || _latestRuntimeActive.get(cid) === true) {
    const runningLabel = escapeHtml(t('chat.status.running'));
    return `<span class="conv-task-indicator" role="img" aria-label="${runningLabel}" title="${runningLabel}"></span>`;
  }
  if (_latestWaitingApproval.get(cid)) {
    const label = t('chat.status.waiting_approval');
    // 共享状态组件（禁止页面自造状态样式）；ui-status 未加载时降级为不显示，
    // 也不能退回字面 DOM。
    if (typeof uiStatusPill !== 'function') return '';
    return uiStatusPill({
      label,
      tone: 'attention',
      className: 'conv-task-pill',
      attrs: { title: label },
    });
  }
  return '';
}

// state_changed 后只替换该行的运行指示器，不重绘任务树。
function _refreshConvTaskLine(cid) {
  if (!cid) return;
  const item = document.querySelector(`.conv-item[data-cid="${cid}"]`);
  if (!item) return;
  // 转圈与「等批准」标签互斥：换状态前两者都要摘掉，避免同时出现两个指示器。
  item.querySelector('.conv-task-indicator')?.remove();
  item.querySelector('.conv-task-pill')?.remove();
  const indicator = _convTaskStatusLine(cid);
  if (!indicator) return;
  const title = item.querySelector('.conv-item-title, .conv-item-title-input');
  if (title) title.insertAdjacentHTML('beforebegin', indicator);
}

/** 相对时间纯计算（iso → 「刚刚 / N 分 / N 小时 / N 天」）。空串 = 无时间可显示。 */
function _relativeTimeFromIso(iso) {
  if (!iso) return '';
  const dt = new Date(iso);
  if (isNaN(dt.getTime())) return '';
  const diff = Math.max(0, Date.now() - dt.getTime());
  const min = Math.floor(diff / 60000);
  if (min < 1) return t('sidebar.time_just_now');
  if (min < 60) return t('sidebar.time_minutes', { n: min });
  const h = Math.floor(min / 60);
  if (h < 24) return t('sidebar.time_hours', { n: h });
  const d = Math.floor(h / 24);
  if (d < 30) return t('sidebar.time_days', { n: d });
  return t('sidebar.time_old');
}

/** ZCode 式相对时间（「刚刚 / N 分 / N 小时 / N 天」）。空串 = 无时间可显示。 */
function _renderConversationRelativeTime(c) {
  return _relativeTimeFromIso(_conversationActivityIso(c));
}

// 相对时间不会自己走：整列表只在数据事件（新消息 / 置顶 / 重命名…）时重渲染，
// 时间文本会一直冻结到重启或手动刷新。ticker 定点刷新 .conv-item-time 的文本
// （时间源挂在 data-time-iso 上，不回查会话缓存），避免周期性全量重渲染打断
// 行内重命名、合并勾选和滚动位置。
let _convTimeTickerStarted = false;
function _refreshConversationRelativeTimes() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  document.querySelectorAll('.conv-item-time[data-time-iso]').forEach((el) => {
    const next = _relativeTimeFromIso(el.getAttribute('data-time-iso'));
    if (next && el.textContent !== next) el.textContent = next;
  });
}
function _ensureConversationTimeTicker() {
  if (_convTimeTickerStarted || typeof setInterval !== 'function') return;
  _convTimeTickerStarted = true;
  setInterval(() => {
    if (typeof document === 'undefined' || document.hidden) return;
    _refreshConversationRelativeTimes();
  }, 30000);
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) _refreshConversationRelativeTimes();
    });
  }
}

/** 绝对时间（悬停 title 用）。 */
function _conversationAbsoluteTime(c) {
  const iso = _conversationActivityIso(c);
  if (!iso) return '';
  const dt = new Date(iso);
  if (isNaN(dt.getTime())) return '';
  try {
    return dt.toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch (_) { return iso; }
}

function _normaliseConversationTitle(raw) {
  let title = String(raw || '').trim();
  if (typeof window.limitNameDisplayText === 'function') title = window.limitNameDisplayText(title);
  return title;
}

async function _toggleConversationPinned(cid, pinned) {
  if (!cid || !Array.isArray(conversations)) return;
  const snapshot = conversations.map((c) => (c ? { ...c } : c));
  const local = conversations.find((c) => c && c.conversation_id === cid);
  if (!local) return;
  _markConversationListLocallyChanged();
  if (pinned) local.pinned_at = new Date().toISOString();
  else delete local.pinned_at;
  _sortConversationCacheForSidebar();
  renderConversationList();
  _refreshChatHeader();

  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/pin`, {
      method: 'POST',
      body: JSON.stringify({ pinned, project_id: _projectIdForConversation(cid) }),
    });
    const data = await res.json();
    if (!data || data.ok === false || !data.conversation) {
      throw new Error((data && data.error) || 'pin failed');
    }
    const idx = conversations.findIndex((c) => c && c.conversation_id === cid);
    if (idx >= 0) {
      _markConversationListLocallyChanged();
      conversations[idx] = { ...conversations[idx], ...data.conversation };
      _sortConversationCacheForSidebar();
      renderConversationList();
      _refreshChatHeader();
    }
  } catch (err) {
    _markConversationListLocallyChanged();
    conversations = snapshot;
    renderConversationList();
    _refreshChatHeader();
    _convLog.warn('toggle conversation pin failed', err);
    // Surface failure to the user — silent rollback leaves a chip-flicker
    // with no explanation (typical race: another tab/device deleted the
    // conv while this pin was in flight, or the server transient-errored).
    try { await uiAlert(t('chat.pin_failed')); } catch (_) {}
  }
}

async function _renameConversation(cid) {
  _startConversationInlineRename(cid);
}

async function _saveConversationTitle(cid, raw, opts = {}) {
  if (!cid || !Array.isArray(conversations)) return;
  const conv = conversations.find((c) => c && c.conversation_id === cid);
  const current = (conv && conv.title) || t('chat.new_conv_title');
  const title = _normaliseConversationTitle(raw);
  if (!title) {
    try { await uiAlert(t('chat.conv_rename_empty')); } catch (_) {}
    return false;
  }
  if (title === current) {
    if (_conversationInlineRenameCid === cid) _conversationInlineRenameCid = null;
    if (_conversationHeaderRenameCid === cid) _conversationHeaderRenameCid = null;
    renderConversationList();
    _refreshChatHeader();
    return true;
  }
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/rename`, {
      method: 'POST',
      body: JSON.stringify({ title, project_id: _projectIdForConversation(cid) }),
    });
    const data = await res.json();
    if (!data || data.ok === false || !data.conversation) {
      throw new Error((data && data.error) || 'rename failed');
    }
    const idx = conversations.findIndex((c) => c && c.conversation_id === cid);
    if (idx >= 0) {
      _markConversationListLocallyChanged();
      conversations[idx] = { ...conversations[idx], ...data.conversation };
    }
    if (_conversationInlineRenameCid === cid) _conversationInlineRenameCid = null;
    if (_conversationHeaderRenameCid === cid) _conversationHeaderRenameCid = null;
    renderConversationList();
    _refreshChatHeader();
    if (typeof renderProjectsSection === 'function') renderProjectsSection();
    if (window.ConversationInfo && typeof window.ConversationInfo.refresh === 'function') {
      window.ConversationInfo.refresh(cid, { silent: true });
    }
    if (typeof opts.afterSave === 'function') await opts.afterSave(data.conversation);
    return true;
  } catch (err) {
    _convLog.warn('rename conversation failed', err);
    try { await uiAlert(t('chat.conv_rename_failed')); } catch (_) {}
    return false;
  }
}

function _startConversationInlineRename(cid) {
  if (!cid || !Array.isArray(conversations)) return;
  _conversationHeaderRenameCid = null;
  _conversationInlineRenameCid = cid;
  renderConversationList();
  setTimeout(() => {
    const input = document.querySelector(`input.conv-item-title-input[data-conv-rename-cid="${CSS.escape(cid)}"]`);
    if (input) {
      input.focus();
      input.select();
    }
  }, 0);
}

function _cancelConversationInlineRename(cid) {
  if (_conversationInlineRenameCid !== cid) return;
  _conversationInlineRenameCid = null;
  renderConversationList();
  _refreshChatHeader();
}

function _startConversationHeaderRename(cid) {
  if (!cid || !Array.isArray(conversations)) return;
  _conversationInlineRenameCid = null;
  _conversationHeaderRenameCid = cid;
  _refreshChatHeader();
  setTimeout(() => {
    const input = document.getElementById('chat-header-title-input');
    if (input && _conversationHeaderRenameCid === cid) {
      if (typeof window.bindNameLimitControl === 'function') window.bindNameLimitControl(input);
      input.focus();
      input.select();
    }
  }, 0);
}

function _cancelConversationHeaderRename(cid) {
  if (_conversationHeaderRenameCid !== cid) return;
  _conversationHeaderRenameCid = null;
  _refreshChatHeader();
}

async function _deleteConversationWithConfirm(cid, opts = {}) {
  if (!cid) return;
  if (!(await uiConfirm(t('chat.conv_del_confirm')))) return;
  const conversation = Array.isArray(conversations)
    ? conversations.find((item) => item && item.conversation_id === cid)
    : null;
  abortConvStream(cid);
  _forgetConvLocal(cid);
  const projectId = _projectIdForConversation(cid);
  await apiFetch(`/api/conversations/${encodeURIComponent(cid)}?project_id=${encodeURIComponent(projectId)}`, {
    method: 'DELETE',
  });
  if (currentCid === cid) setView('new-chat');
  _markConversationListLocallyChanged();
  conversations = (Array.isArray(conversations) ? conversations : [])
    .filter((item) => item && item.conversation_id !== cid);
  if (conversation?.project_id) {
    const page = _conversationProjectPages.get(conversation.project_id);
    if (page) {
      page.total = Math.max(0, (Number(page.total) || 0) - 1);
      if (page.nextOffset !== null) page.nextOffset = Math.max(0, page.nextOffset - 1);
    }
  } else if (conversation && !conversation.pinned_at) {
    const bucket = timeBucket(_conversationActivityIso(conversation), new Date());
    const page = _oldConversationPages[bucket];
    if (_isLazyConversationBucket(bucket) && page?.initialized) {
      page.total = Math.max(0, (Number(page.total) || 0) - 1);
      if (page.nextOffset !== null) page.nextOffset = Math.max(0, page.nextOffset - 1);
      _conversationDeferredBuckets[bucket] = page.total;
    }
  }
  renderConversationList();
  if (typeof opts.afterDelete === 'function') await opts.afterDelete(cid);
}


/** A2A 角色缓存：会话列表可能还没刷新到新会话，用已渲染过的对端 actor 兜底。 */
const _a2aRoleCache = new Map();
function _a2aRoleFor(cid) {
  if (!cid) return '';
  const conversation = _conversationById(cid);
  const a2a = conversation && conversation.a2a ? conversation.a2a : null;
  // Visibility projection: outgoing questions stay shared when inbound is also set.
  const role = a2a
    ? ((a2a.outgoing === true || a2a.role === 'initiator')
      ? 'initiator'
      : ((a2a.inbound === true || a2a.role === 'receiver') ? 'receiver' : 'initiator'))
    : '';
  if (role) {
    _a2aRoleCache.set(cid, role);
    return role;
  }
  return _a2aRoleCache.get(cid) || '';
}

/** A2A 对端 actor 第一次出现时补一次名册刷新（5s 节流），让 chip 升级成「X 的助理」。 */
const _a2aMemberRefreshAt = new Map();
function _scheduleA2aMemberRefresh(cid) {
  if (!cid) return;
  const last = _a2aMemberRefreshAt.get(cid) || 0;
  if (Date.now() - last < 5000) return;
  _a2aMemberRefreshAt.set(cid, Date.now());
  Promise.resolve().then(() => _refreshGroupMembers(cid)).catch(() => { /* 名册刷新失败保留兜底文案 */ });
}

function _conversationById(cid) {
  return Array.isArray(conversations)
    ? conversations.find((item) => item && item.conversation_id === cid) || null
    : null;
}

function _conversationOperationDialog(options = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'ui-modal-overlay conversation-operation-overlay';
    const title = escapeHtml(options.title || '');
    const message = escapeHtml(options.message || '').replace(/\n/g, '<br />');
    const confirmLabel = options.confirmLabel || t('common.confirm');
    const cancelLabel = t('common.cancel');
    const loadingLabel = options.loadingLabel || t('common.loading');
    const inputHtml = options.inputLabel
      ? `<label class="conversation-operation-field">
          <span>${escapeHtml(options.inputLabel)}</span>
          ${uiInput({
            id: 'conversation-operation-title-input',
            className: 'ui-dialog-input',
            value: options.inputValue || '',
            attrs: { 'data-operation-title': '', autocomplete: 'off', spellcheck: 'false' },
          })}
        </label>`
      : '';
    const sourcesHtml = Array.isArray(options.sources) && options.sources.length
      ? `<div class="conversation-operation-sources">
          <div class="conversation-operation-sources-label">${escapeHtml(t('chat.merge.sources_label'))}</div>
          ${options.sources.map((item) => `<div class="conversation-operation-source">${escapeHtml(item.title || item.conversation_id || '')}</div>`).join('')}
        </div>`
      : '';
    overlay.innerHTML = `
      <section class="ui-modal conversation-operation-dialog" role="dialog" aria-modal="true" aria-labelledby="conversation-operation-title">
        <header class="ui-modal__header">
          <div class="ui-modal__heading">
            <h2 class="ui-modal__title" id="conversation-operation-title">${title}</h2>
          </div>
        </header>
        <div class="ui-modal__body">
          <div class="ui-dialog-message">${message}</div>
          ${inputHtml}
          ${sourcesHtml}
          <div class="conversation-operation-error" data-operation-error hidden></div>
        </div>
        <footer class="ui-modal__footer">
          ${uiButton({ label: cancelLabel, attrs: { 'data-operation-cancel': '' } })}
          ${uiButton({ label: confirmLabel, role: 'primary', attrs: { 'data-operation-confirm': '' } })}
        </footer>
      </section>`;
    document.body.appendChild(overlay);
    const input = overlay.querySelector('[data-operation-title]');
    const cancel = overlay.querySelector('[data-operation-cancel]');
    const confirm = overlay.querySelector('[data-operation-confirm]');
    const error = overlay.querySelector('[data-operation-error]');
    let busy = false;
    let settled = false;
    const settle = (value) => { if (settled) return; settled = true; resolve(value); };
    // 四项行为统一走 uiModalController；ESC 因「busy 提交中忽略」的特殊语义由下方
    // onKey 手写处理（dismissible:false 关掉 controller 的 ESC），滚动锁定/焦点陷阱/
    // 焦点回归/Cmd+K 仍由 controller 负责。
    const dialog = overlay.querySelector('[role="dialog"]');
    const controller = typeof uiModalController === 'function'
      ? uiModalController({
          overlay,
          dialog,
          dismissible: false,
          initialFocus: input ? '[data-operation-title]' : '[data-operation-confirm]',
        })
      : null;
    const finish = (value) => {
      if (busy && value == null) return;
      settle(value);
      if (controller) controller.close('action');
      else document.removeEventListener('keydown', onKey, true);
      overlay.remove();
    };
    const onKey = (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') finish(null);
      else if (event.key === 'Enter') confirm.click();
    };
    cancel.addEventListener('click', () => finish(null));
    confirm.addEventListener('click', async () => {
      if (busy) return;
      const value = input ? String(input.value || '').trim() : true;
      if (input && !value) {
        error.hidden = false;
        error.textContent = t('chat.merge.title_required');
        input.focus();
        return;
      }
      busy = true;
      error.hidden = true;
      cancel.disabled = true;
      confirm.disabled = true;
      confirm.classList.add('is-loading');
      confirm.textContent = loadingLabel;
      try {
        const result = await options.onConfirm(value);
        finish(result === undefined ? true : result);
      } catch (err) {
        busy = false;
        cancel.disabled = false;
        confirm.disabled = false;
        confirm.classList.remove('is-loading');
        confirm.textContent = options.confirmLabel || t('common.confirm');
        error.hidden = false;
        error.textContent = options.errorMessage
          ? t(options.errorMessage, { reason: err?.message || String(err) })
          : (err?.message || String(err));
      }
    });
    document.addEventListener('keydown', onKey, true);
    if (controller) controller.open();
    else setTimeout(() => (input || confirm).focus(), 0);
  });
}

function _rememberConversationResultCard(cid, card) {
  if (!cid || !card) return;
  _conversationResultCards.set(cid, card);
}

function _copyNoticeBodyHtml() {
  return `<p>${escapeHtml(t('chat.copy.notice_body'))}</p>
    <p class="conversation-result-card-note">${escapeHtml(t('chat.copy.notice_files'))}</p>`;
}

function _mergeSummarySectionLabel(raw) {
  const normalized = String(raw || '').trim().toLowerCase();
  const labels = {
    'source conversations': 'chat.merge.section.source_conversations',
    'confirmed decisions': 'chat.merge.section.confirmed_decisions',
    'current state': 'chat.merge.section.current_state',
    'agent private context index': 'chat.merge.section.agent_private_context',
    'source references': 'chat.merge.section.source_references',
    'open questions': 'chat.merge.section.open_questions',
    'conflicts / risks': 'chat.merge.section.conflicts_risks',
  };
  const key = labels[normalized];
  return key ? t(key) : raw;
}

function _renderMergeSummaryDetails(summary) {
  const text = String(summary || '').trim();
  if (!text) return '';
  const chunks = [];
  let current = null;
  for (const line of text.split('\n')) {
    const heading = line.match(/^#{2,4}\s+(.+)$/);
    if (heading) {
      if (current) chunks.push(current);
      current = { title: _mergeSummarySectionLabel(heading[1]), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) chunks.push(current);
  return chunks.map((section) => {
    const body = section.lines.join('\n').trim();
    return `<section class="conversation-merge-summary-section">
      <h4>${escapeHtml(section.title)}</h4>
      <div class="markdown-body">${body ? _renderMessageMarkdown(body) : ''}</div>
    </section>`;
  }).join('');
}

function _renderConversationResultCardHtml(card = {}) {
  const isMerge = card.kind === 'merge';
  const title = isMerge
    ? t('chat.merge.summary_title', { count: Math.max(0, Number(card.sourceCount) || 0) })
    : t('chat.copy.notice_title');
  const subtitle = isMerge
    ? t('chat.merge.summary_subtitle', { agentCount: Math.max(0, Number(card.agentCount) || 0) })
    : t('chat.copy.notice_subtitle');
  const details = isMerge ? _renderMergeSummaryDetails(card.summary) : _copyNoticeBodyHtml();
  return `<details class="conversation-result-card ${isMerge ? 'is-merge' : 'is-copy'}">
    <summary>
      <span class="conversation-result-card-copy">
        <strong>${escapeHtml(title)}</strong>
        <span>${escapeHtml(subtitle)}</span>
      </span>
      <span class="conversation-result-card-expand">
        <span class="when-closed">${escapeHtml(t(isMerge ? 'chat.merge.expand' : 'chat.copy.expand'))}</span>
        <span class="when-open">${escapeHtml(t(isMerge ? 'chat.merge.collapse' : 'chat.copy.collapse'))}</span>
      </span>
    </summary>
    <div class="conversation-result-card-body">${details}</div>
  </details>`;
}

function _mountConversationResultCard(cid) {
  if (!cid || cid !== currentCid) return;
  const container = document.getElementById('chat-history');
  const card = _conversationResultCards.get(cid);
  if (!container || !card) return;
  const existing = container.querySelector('.conversation-result-card');
  if (existing) existing.remove();
  const wrap = document.createElement('div');
  wrap.innerHTML = _renderConversationResultCardHtml(card);
  const node = wrap.firstElementChild;
  if (!node) return;
  const firstMessage = container.querySelector('.chat-message, .chat-history-load-earlier, .conv-create-agent-inline');
  container.insertBefore(node, firstMessage || container.firstChild);
}

function _addConversationToCache(conversation) {
  if (!conversation || !conversation.conversation_id) return;
  const cid = conversation.conversation_id;
  const normalized = {
    ...conversation,
    last_active_at: conversation.last_active_at || conversation.updated_at || conversation.created_at || new Date().toISOString(),
  };
  const index = Array.isArray(conversations)
    ? conversations.findIndex((item) => item && item.conversation_id === cid)
    : -1;
  _markConversationListLocallyChanged();
  if (index >= 0) conversations[index] = { ...conversations[index], ...normalized };
  else conversations.unshift(normalized);
  _sortConversationCacheForSidebar();
  renderConversationList();
}

async function _cloneConversationWithConfirm(cid) {
  const source = _conversationById(cid);
  if (!source) return;
  const result = await _conversationOperationDialog({
    title: t('chat.copy.dialog_title'),
    message: t('chat.copy.dialog_body'),
    confirmLabel: t('chat.copy.confirm'),
    loadingLabel: t('chat.copy.loading'),
    errorMessage: 'chat.copy.failed',
    onConfirm: async () => {
      const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: _projectIdForConversation(cid) || null }),
      });
      const data = await res.json();
      if (!data || data.ok === false || !data.conversation) throw new Error(data?.error || t('chat.unknown_error'));
      return data;
    },
  });
  if (!result || !result.conversation) return;
  _addConversationToCache(result.conversation);
  _rememberConversationResultCard(result.conversation.conversation_id, { kind: 'copy' });
  uiToast(t('chat.copy.success'), { variant: 'success' });
  setView('conversation', result.conversation.conversation_id);
}

function _enterConversationMergeSelection(initialCid) {
  _openConversationMergePicker(initialCid);
}

function _exitConversationMergeSelection() {
  _conversationMergeSelectionActive = false;
  _conversationMergeSelection.clear();
  _conversationMergePickerOpen = false;
  renderConversationList();
}

function _toggleConversationMergeSelection(cid) {
  if (!cid) return;
  if (_conversationMergeSelection.has(cid)) _conversationMergeSelection.delete(cid);
  else _conversationMergeSelection.add(cid);
  if (_conversationMergePickerOpen) {
    const picker = document.getElementById('conversation-merge-picker');
    if (picker && typeof picker.__render === 'function') picker.__render();
  } else {
    renderConversationList();
  }
}

function _conversationMergePickerMeta(conversation) {
  if (!conversation) return '';
  const scope = conversation.space_name || conversation.project_name || conversation.space_id || conversation.project_id || '';
  let time = '';
  const raw = _conversationActivityIso(conversation);
  if (raw) {
    const date = new Date(raw);
    if (Number.isFinite(date.getTime())) {
      try {
        time = new Intl.DateTimeFormat(undefined, {
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit',
        }).format(date);
      } catch (_) { time = ''; }
    }
  }
  return [scope, time].filter(Boolean).join(' · ');
}

function _renderConversationMergePickerRows(items) {
  const rows = Array.isArray(items) ? items : [];
  if (!rows.length) {
    return `<div class="conversation-merge-picker-empty">${escapeHtml(t('chat.merge.picker_empty'))}</div>`;
  }
  return rows.map((conversation) => {
    const cid = String(conversation.conversation_id || '');
    const selected = _conversationMergeSelection.has(cid);
    const title = conversation.title || t('chat.new_conv_title');
    const meta = _conversationMergePickerMeta(conversation);
    return `<button type="button" class="conversation-merge-picker-row${selected ? ' is-selected' : ''}"
      data-merge-picker-cid="${escapeHtml(cid)}" aria-pressed="${selected ? 'true' : 'false'}">
      <span class="conversation-merge-picker-checkbox" aria-hidden="true">${selected ? _uiIconHtml('check', 'ui-icon') : ''}</span>
      <span class="conversation-merge-picker-copy">
        <span class="conversation-merge-picker-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
        ${meta ? `<span class="conversation-merge-picker-meta">${_uiIconHtml('folder', 'ui-icon')}<span>${escapeHtml(meta)}</span></span>` : ''}
      </span>
    </button>`;
  }).join('');
}

function _openConversationMergePicker(initialCid) {
  if (typeof document === 'undefined') return;
  const existing = document.getElementById('conversation-merge-picker');
  if (existing) existing.remove();
  _closeConversationActionMenu();
  _conversationMergeSelection.clear();
  if (initialCid) _conversationMergeSelection.add(initialCid);
  _conversationMergeSelectionActive = false;
  _conversationMergePickerOpen = true;

  const overlay = document.createElement('div');
  overlay.id = 'conversation-merge-picker';
  overlay.className = 'ui-modal-overlay conversation-merge-picker-overlay';
  overlay.innerHTML = `
    <section class="ui-modal ui-modal--lg conversation-merge-picker-dialog" role="dialog" aria-modal="true" aria-labelledby="conversation-merge-picker-title">
      <header class="ui-modal__header conversation-merge-picker-header">
        <div class="ui-modal__heading">
          <h2 class="ui-modal__title" id="conversation-merge-picker-title">${escapeHtml(t('chat.merge.picker_title'))}</h2>
        </div>
        ${uiIconButton({ label: t('common.close'), icon: 'x', attrs: { 'data-merge-picker-close': '' } })}
      </header>
      <div class="ui-modal__body conversation-merge-picker-body">
        <div class="conversation-merge-picker-search-wrap">
          <span class="conversation-merge-picker-search-icon" aria-hidden="true">${_uiIconHtml('search', 'ui-icon')}</span>
          ${uiInput({
            id: 'conversation-merge-picker-search',
            type: 'search',
            className: 'conversation-merge-picker-search',
            placeholder: t('chat.merge.picker_search'),
            attrs: { 'data-merge-picker-search': '', autocomplete: 'off' },
          })}
        </div>
        <div class="conversation-merge-picker-section-label">${escapeHtml(t('chat.merge.picker_recent'))}</div>
        <div class="conversation-merge-picker-list" data-merge-picker-list></div>
        <div class="conversation-merge-picker-error" data-merge-picker-error hidden></div>
      </div>
      <footer class="ui-modal__footer conversation-merge-picker-footer">
        ${uiButton({ label: t('common.cancel'), className: 'conversation-merge-picker-cancel', attrs: { 'data-merge-picker-cancel': '' } })}
        ${uiButton({ label: t('chat.merge.action'), role: 'primary', className: 'conversation-merge-picker-confirm', disabled: true, attrs: { 'data-merge-picker-confirm': '' } })}
      </footer>
    </section>`;
  document.body.appendChild(overlay);

  const list = overlay.querySelector('[data-merge-picker-list]');
  const search = overlay.querySelector('[data-merge-picker-search]');
  const confirm = overlay.querySelector('[data-merge-picker-confirm]');
  const errorEl = overlay.querySelector('[data-merge-picker-error]');
  const all = (Array.isArray(conversations) ? conversations : [])
    .filter((conversation) => conversation && conversation.conversation_id)
    .slice()
    .sort(_compareConversationsForSidebar);
  let busy = false;
  const dialog = overlay.querySelector('[role="dialog"]');
  const controller = typeof uiModalController === 'function'
    ? uiModalController({
        overlay,
        dialog,
        dismissible: false,
        initialFocus: '[data-merge-picker-search]',
      })
    : null;
  const cleanup = () => {
    _conversationMergePickerOpen = false;
    _conversationMergeSelection.clear();
    overlay.remove();
    if (!controller) document.removeEventListener('keydown', onKey, true);
  };
  const close = () => {
    if (busy) return;
    if (controller) controller.close('action');
    else document.removeEventListener('keydown', onKey, true);
    cleanup();
  };
  const onKey = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') close();
  };
  const getFiltered = () => {
    const query = String(search?.value || '').trim().toLocaleLowerCase();
    if (!query) return all;
    return all.filter((conversation) => {
      const title = String(conversation.title || '').toLocaleLowerCase();
      const meta = _conversationMergePickerMeta(conversation).toLocaleLowerCase();
      return title.includes(query) || meta.includes(query);
    });
  };
  const render = () => {
    const selectedCount = _conversationMergeSelection.size;
    if (list) list.innerHTML = _renderConversationMergePickerRows(getFiltered());
    if (confirm) confirm.disabled = selectedCount < 2 || busy;
    overlay.querySelectorAll('[data-merge-picker-cid]').forEach((row) => {
      row.addEventListener('click', () => _toggleConversationMergeSelection(row.dataset.mergePickerCid));
    });
  };
  overlay.__render = render;
  search?.addEventListener('input', render);
  overlay.querySelector('[data-merge-picker-close]')?.addEventListener('click', close);
  overlay.querySelector('[data-merge-picker-cancel]')?.addEventListener('click', close);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  confirm?.addEventListener('click', async () => {
    if (busy || _conversationMergeSelection.size < 2) return;
    busy = true;
    confirm.disabled = true;
    confirm.classList.add('is-loading');
    confirm.textContent = t('chat.merge.loading');
    if (errorEl) errorEl.hidden = true;
    const cids = [..._conversationMergeSelection];
    const sources = cids.map(_conversationById).filter(Boolean);
    try {
      const projectIds = [...new Set(sources.map((source) => source.project_id || ''))];
      const projectId = projectIds.length === 1 ? projectIds[0] : '';
      const res = await apiFetch('/api/conversations/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cids, title: t('chat.merge.default_title'), project_id: projectId || null }),
      });
      const data = await res.json();
      if (!data || data.ok === false || !data.conversation) throw new Error(data?.error || t('chat.unknown_error'));
      const agentCount = data.agent_summaries && typeof data.agent_summaries === 'object'
        ? Object.keys(data.agent_summaries).length
        : 0;
      _addConversationToCache(data.conversation);
      _rememberConversationResultCard(data.conversation.conversation_id, {
        kind: 'merge', sourceCount: cids.length, agentCount, summary: data.summary || '',
      });
      if (controller) controller.close('action', { restoreFocus: false });
      else document.removeEventListener('keydown', onKey, true);
      cleanup();
      renderConversationList();
      uiToast(t('chat.merge.success'), { variant: 'success' });
      setView('conversation', data.conversation.conversation_id);
    } catch (err) {
      busy = false;
      confirm.disabled = false;
      confirm.classList.remove('is-loading');
      confirm.textContent = t('chat.merge.action');
      if (errorEl) {
        errorEl.hidden = false;
        errorEl.textContent = t('chat.merge.failed', { reason: err?.message || String(err) });
      }
    }
  });
  document.addEventListener('keydown', onKey, true);
  render();
  if (controller) controller.open();
  else setTimeout(() => search?.focus(), 0);
}

async function _mergeSelectedConversationsWithConfirm() {
  const cids = [..._conversationMergeSelection];
  if (cids.length < 2) return;
  const sources = cids.map(_conversationById).filter(Boolean);
  const result = await _conversationOperationDialog({
    title: t('chat.merge.dialog_title'),
    message: t('chat.merge.dialog_body'),
    confirmLabel: t('chat.merge.confirm'),
    loadingLabel: t('chat.merge.loading'),
    errorMessage: 'chat.merge.failed',
    inputLabel: t('chat.merge.title_label'),
    inputValue: t('chat.merge.default_title'),
    sources,
    onConfirm: async (title) => {
      const projectIds = [...new Set(sources.map((source) => source.project_id || ''))];
      const projectId = projectIds.length === 1 ? projectIds[0] : '';
      const res = await apiFetch('/api/conversations/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cids, title, project_id: projectId || null }),
      });
      const data = await res.json();
      if (!data || data.ok === false || !data.conversation) throw new Error(data?.error || t('chat.unknown_error'));
      return data;
    },
  });
  if (!result || !result.conversation) return;
  const agentCount = result.agent_summaries && typeof result.agent_summaries === 'object'
    ? Object.keys(result.agent_summaries).length
    : 0;
  _addConversationToCache(result.conversation);
  _rememberConversationResultCard(result.conversation.conversation_id, {
    kind: 'merge',
    sourceCount: cids.length,
    agentCount,
    summary: result.summary || '',
  });
  _conversationMergeSelectionActive = false;
  _conversationMergeSelection.clear();
  renderConversationList();
  uiToast(t('chat.merge.success'), { variant: 'success' });
  setView('conversation', result.conversation.conversation_id);
}

function _conversationActionItems(cid, opts = {}) {
  const conv = Array.isArray(conversations)
    ? conversations.find((c) => c && c.conversation_id === cid)
    : null;
  const items = [];
  if (!opts.hidePin) {
    const pinned = !!(conv && conv.pinned_at);
    items.push({
      action: 'pin',
      label: t(pinned ? 'chat.conv_unpin_title' : 'chat.conv_pin_title'),
      onClick: () => _toggleConversationPinned(cid, !pinned),
    });
  }
  items.push({
    action: 'rename',
    label: t('chat.conv_rename_title'),
    onClick: () => opts.renameInHeader ? _startConversationHeaderRename(cid) : _renameConversation(cid),
  });
  items.push({
    action: 'copy',
    label: t('chat.conv_copy_title'),
    onClick: () => _cloneConversationWithConfirm(cid),
  });
  // 空间化重构：把已有会话绑定到空间（问题 A 补齐）。已绑 → 「移至其他空间/移出空间」。
  items.push({
    action: 'setSpace',
    label: t(conv && conv.space_id ? 'chat.conv_move_space_title' : 'chat.conv_set_space_title'),
    onClick: () => _openConversationSpacePicker(cid),
  });
  items.push({
    action: 'merge',
    label: t('chat.merge.select_action'),
    onClick: () => _enterConversationMergeSelection(cid),
  });
  items.push({
    action: 'delete',
    label: t('chat.conv_del_title'),
    danger: true,
    onClick: () => _deleteConversationWithConfirm(cid, opts),
  });
  return items;
}

/** 会话 → 空间绑定选择器（侧栏「移至空间」）。
 *  弹层列出用户全部空间，点击即绑定；已绑会话显示当前空间并可「移出空间」。
 *  复用 conversations.setSpace IPC（spaces.list 数据源）。 */
async function _openConversationSpacePicker(cid) {
  if (!cid) return;
  const conv = _conversationById(cid);
  let spaceList = [];
  try {
    const res = await window.cogseed.invoke('spaces.list', {});
    spaceList = Array.isArray(res && res.spaces) ? res.spaces : [];
  } catch (err) {
    _convLog.warn('load spaces for move failed', err);
  }
  const currentSpaceId = (conv && conv.space_id) || '';
  const currentSpace = spaceList.find((s) => s && s.space_id === currentSpaceId) || null;

  const overlay = document.createElement('div');
  overlay.className = 'ui-modal-overlay conversation-operation-overlay';
  const rows = spaceList.length
    ? spaceList.map((s) => {
      const displayName = _conversationSpaceDisplayName(s);
      return `
        <button type="button" class="conversation-space-row" data-space-id="${escapeHtml(s.space_id)}" data-space-name="${escapeHtml(displayName)}" ${s.space_id === currentSpaceId ? 'data-current="1"' : ''}>
          <span class="conversation-space-mark">${escapeHtml((s.icon || (displayName || t('chat.conv_space_mark')).charAt(0)))}</span>
          <span class="conversation-space-name">${escapeHtml(displayName)}</span>
          ${s.space_id === currentSpaceId ? `<em class="conversation-space-current">${escapeHtml(t('chat.conv_space_current'))}</em>` : ''}
        </button>`;
    }).join('')
    : `<div class="conversation-space-empty">${escapeHtml(t('chat.conv_space_none'))}</div>`;
  const unbindHtml = currentSpaceId
    ? uiButton({ label: t('chat.conv_space_unbind'), className: 'conversation-space-unbind', attrs: { 'data-space-unbind': '' } })
    : '';
  overlay.innerHTML = `
    <section class="ui-modal conversation-operation-dialog" role="dialog" aria-modal="true" aria-labelledby="conversation-space-title">
      <header class="ui-modal__header">
        <div class="ui-modal__heading">
          <h2 class="ui-modal__title" id="conversation-space-title">${escapeHtml(t(currentSpaceId ? 'chat.conv_space_title_move' : 'chat.conv_space_title_set'))}</h2>
        </div>
      </header>
      <div class="ui-modal__body">
        <div class="ui-dialog-message">${escapeHtml(t('chat.conv_space_hint', { title: (conv && conv.title) || '' }))}</div>
        <div class="conversation-space-list">${rows}</div>
        <div class="conversation-operation-error" data-space-error hidden></div>
      </div>
      <footer class="ui-modal__footer">
        ${unbindHtml}
        ${uiButton({ label: t('common.cancel'), attrs: { 'data-space-cancel': '' } })}
      </footer>
    </section>`;
  document.body.appendChild(overlay);

  let busy = false;
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') close();
  };
  const errorEl = overlay.querySelector('[data-space-error]');
  const fail = (msg) => {
    errorEl.hidden = false;
    errorEl.textContent = msg;
    busy = false;
  };
  const applySpace = async (spaceId) => {
    if (busy) return;
    busy = true;
    errorEl.hidden = true;
    try {
      const res = await window.cogseed.invoke('conversations.setSpace', {
        cid,
        spaceId: spaceId || '',
        project_id: _projectIdForConversation(cid) || null,
      });
      if (!res || res.error || !res.conversation) {
        throw new Error((res && res.error) || 'set space failed');
      }
      const idx = conversations.findIndex((c) => c && c.conversation_id === cid);
      if (idx >= 0) {
        _markConversationListLocallyChanged();
        // 解绑时后端返回无 space_id 键，需显式删除本地残留值
        const updated = { ...conversations[idx], ...res.conversation };
        if (spaceId) updated.space_id = spaceId;
        else delete updated.space_id;
        conversations[idx] = updated;
        _sortConversationCacheForSidebar();
        renderConversationList();
        _refreshChatHeader();
      }
      close();
      if (typeof uiToast === 'function') {
        const target = spaceId ? (spaceList.find((s) => s.space_id === spaceId) || {}) : null;
        uiToast(t(spaceId ? 'chat.conv_space_bound' : 'chat.conv_space_unbound',
          { name: (target && target.name) || '' }), { variant: 'success' });
      }
    } catch (err) {
      fail(err && err.message ? String(err.message) : String(err));
    }
  };
  overlay.querySelectorAll('[data-space-id]').forEach((btn) => {
    btn.addEventListener('click', () => applySpace(btn.dataset.spaceId || ''));
  });
  const unbindBtn = overlay.querySelector('[data-space-unbind]');
  if (unbindBtn) unbindBtn.addEventListener('click', () => applySpace(''));
  const cancelBtn = overlay.querySelector('[data-space-cancel]');
  if (cancelBtn) cancelBtn.addEventListener('click', close);
  document.addEventListener('keydown', onKey, true);
}

function _openConversationActionMenu(anchorBtn, cid, opts = {}) {
  if (!anchorBtn || !cid) return;
  let menu = document.getElementById('conversation-action-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'conversation-action-menu';
    menu.className = 'ctx-row-menu conversation-action-menu';
    menu.style.display = 'none';
    document.body.appendChild(menu);
  }
  const sameAnchor = menu.dataset.cid === cid && menu.style.display !== 'none';
  if (sameAnchor) { _closeConversationActionMenu(); return; }
  _closeConversationActionMenu();

  const items = _conversationActionItems(cid, opts);
  menu.innerHTML = items.map((it, idx) =>
    `<div class="ctx-row-menu-item${it.danger ? ' is-danger' : ''}" data-action-idx="${idx}">${escapeHtml(it.label)}</div>`
  ).join('');
  menu.dataset.cid = cid;

  const row = anchorBtn.closest('.conv-item');
  for (const r of document.querySelectorAll('.conv-item.is-menu-open')) r.classList.remove('is-menu-open');
  if (row) row.classList.add('is-menu-open');

  menu.style.display = 'block';
  menu.style.left = '-9999px';
  menu.style.top = '-9999px';
  const rect = anchorBtn.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const margin = 8;
  const gap = 4;
  let left = rect.right - menuRect.width;
  if (left < margin) left = margin;
  if (left + menuRect.width > window.innerWidth - margin) left = window.innerWidth - menuRect.width - margin;
  const below = rect.bottom + gap + menuRect.height <= window.innerHeight - margin;
  const top = below ? rect.bottom + gap : Math.max(margin, rect.top - menuRect.height - gap);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  menu.querySelectorAll('.ctx-row-menu-item').forEach((item) => {
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(item.dataset.actionIdx);
      const action = items[idx];
      _closeConversationActionMenu();
      if (action && typeof action.onClick === 'function') action.onClick();
    });
  });
}

function _closeConversationActionMenu() {
  const menu = document.getElementById('conversation-action-menu');
  if (menu) {
    menu.style.display = 'none';
    delete menu.dataset.cid;
  }
  for (const r of document.querySelectorAll('.conv-item.is-menu-open')) r.classList.remove('is-menu-open');
}

// ── 侧栏空间行 ⋯ 菜单（置顶 / 重命名 / 在访达中显示 / 删除）──────────────
function _spaceById(sid) {
  return _sidebarSpaces.find((s) => s && s.space_id === sid) || null;
}

/** 空间快捷建任务：空间组头「+」——在该空间下直接创建任务，立即进入会话页。
 *  无二次弹窗；创建失败 toast 提示，不打断侧栏。 */
async function _quickNewTaskInSpace(sid) {
  if (!sid) return;
  try {
    const res = await apiFetch('/api/conversations/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spaceId: sid }),
    });
    const data = await res.json();
    if (!data.ok || !data.conversation) throw new Error(data.error || 'create failed');
    const conv = data.conversation;
    conv.last_active_at = new Date().toISOString();
    conversations.unshift(conv);
    renderConversationList();
    setView('conversation', conv.conversation_id, { skipLoad: true });
  } catch (e) {
    if (typeof uiToast === 'function') {
      uiToast(t('sidebar.space_new_task_failed', '新建任务失败：{reason}', { reason: (e && e.message) || '' }), { variant: 'error', timeoutMs: 5000 });
    }
  }
}

async function _openSpaceActionMenu(anchorBtn, sid) {
  if (!anchorBtn || !sid) return;
  let menu = document.getElementById('conversation-action-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'conversation-action-menu';
    menu.className = 'ctx-row-menu conversation-action-menu';
    menu.style.display = 'none';
    document.body.appendChild(menu);
  }
  if (menu.dataset.cid === `space:${sid}` && menu.style.display !== 'none') { _closeConversationActionMenu(); return; }
  _closeConversationActionMenu();

  const sp = _spaceById(sid) || {};
  const pinned = !!sp.pinned_at;
  const items = [
    {
      action: 'pin',
      label: t(pinned ? 'chat.conv_unpin_title' : 'chat.conv_pin_title'),
      onClick: () => _toggleSpacePinned(sid, !pinned),
    },
    {
      action: 'rename',
      label: t('chat.conv_rename_title'),
      onClick: () => _startSpaceRename(sid),
    },
    {
      action: 'reveal',
      label: t('sidebar.space_open_folder', '在访达中显示'),
      onClick: () => { try { window.cogseed.invoke('spaces.openInFinder', { spaceId: sid }); } catch (err) { _convLog.warn('open space folder failed', err); } },
    },
    {
      action: 'delete',
      label: t('chat.conv_del_title'),
      danger: true,
      onClick: () => _deleteSpaceWithConfirm(sid),
    },
  ];
  menu.innerHTML = items.map((it, idx) =>
    `<div class="ctx-row-menu-item${it.danger ? ' is-danger' : ''}" data-action-idx="${idx}">${escapeHtml(it.label)}</div>`
  ).join('');
  menu.dataset.cid = `space:${sid}`;

  const row = anchorBtn.closest('.conv-list-section-header');
  if (row) row.classList.add('is-menu-open');

  menu.style.display = 'block';
  menu.style.left = '-9999px';
  menu.style.top = '-9999px';
  const rect = anchorBtn.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const margin = 8;
  const gap = 4;
  let left = rect.right - menuRect.width;
  if (left < margin) left = margin;
  if (left + menuRect.width > window.innerWidth - margin) left = window.innerWidth - menuRect.width - margin;
  const below = rect.bottom + gap + menuRect.height <= window.innerHeight - margin;
  const top = below ? rect.bottom + gap : Math.max(margin, rect.top - menuRect.height - gap);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  menu.querySelectorAll('.ctx-row-menu-item').forEach((item) => {
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(item.dataset.actionIdx);
      const action = items[idx];
      _closeConversationActionMenu();
      if (action && typeof action.onClick === 'function') action.onClick();
    });
  });
}

/** 空间置顶/取消置顶（spaces.update pinned_at）。 */
async function _toggleSpacePinned(sid, pinned) {
  try {
    const res = await window.cogseed.invoke('spaces.update', {
      spaceId: sid,
      pinned_at: pinned ? new Date().toISOString() : null,
    });
    if (!res || res.error) throw new Error((res && res.error) || 'pin failed');
    const sp = _spaceById(sid);
    if (sp) {
      if (pinned) sp.pinned_at = res.space ? res.space.pinned_at : new Date().toISOString();
      else delete sp.pinned_at;
    }
  } catch (err) {
    _convLog.warn('toggle space pin failed', err);
    try { await uiAlert(t('chat.pin_failed', '置顶失败')); } catch (_) {}
  }
  renderConversationList();
}

/** 空间行内联重命名开始。 */
function _startSpaceRename(sid) {
  const sp = _spaceById(sid);
  if (!sp) return;
  _spaceRenameId = sid;
  _spaceRenameValue = _conversationSpaceDisplayName(sp) || sid;
  renderConversationList();
}

/** 保存空间重命名（spaces.update name）。 */
async function _saveSpaceRename(sid, raw) {
  const name = String(raw || '').trim();
  _spaceRenameId = '';
  renderConversationList();
  if (!name || name === _conversationSpaceDisplayName(_spaceById(sid))) return;
  try {
    const res = await window.cogseed.invoke('spaces.update', { spaceId: sid, name });
    if (!res || res.error) throw new Error((res && res.error) || 'rename failed');
  } catch (err) {
    _convLog.warn('space rename failed', err);
    try { await uiAlert(t('chat.conv_rename_failed', '重命名失败')); } catch (_) {}
  }
  // 刷新空间列表缓存（名称变化）
  try { await _reloadSidebarSpaces(); } catch (_) {}
  renderConversationList();
}

/** 删除空间（确认后 spaces.delete，删除后刷新侧栏）。 */
async function _deleteSpaceWithConfirm(sid) {
  const sp = _spaceById(sid);
  const name = sp ? (_conversationSpaceDisplayName(sp) || sid) : sid;
  let ok = false;
  try { ok = await uiConfirm(t('ws.delete_space_confirm', { name })); } catch (_) { ok = false; }
  if (!ok) return;
  try {
    const res = await window.cogseed.invoke('spaces.delete', { spaceId: sid });
    if (res && res.error) throw new Error(res.error);
  } catch (err) {
    _convLog.warn('space delete failed', err);
    try { await uiAlert(t('ws.delete_space_failed')); } catch (_) {}
    return;
  }
  _sidebarSpaces = _sidebarSpaces.filter((s) => s && s.space_id !== sid);
  _invalidateSidebarSpaces();
  await loadConversations();
  if (window.getPersonalBotConversationBinding?.(currentCid)?.spaceId === sid) {
    await window.refreshPersonalBotWorkbench?.();
  }
}

/** 重新拉取侧栏空间列表（重命名/删除后同步名称）。 */
async function _reloadSidebarSpaces() {
  try {
    const res = await window.cogseed.invoke('spaces.list', {});
    if (res && Array.isArray(res.spaces)) _sidebarSpaces = res.spaces;
  } catch (err) {
    _convLog.warn('reload sidebar spaces failed', err);
  }
}

document.addEventListener('mousedown', (e) => {
  const menu = document.getElementById('conversation-action-menu');
  if (!menu || menu.style.display === 'none') return;
  if (menu.contains(e.target)) return;
  if (e.target.closest && e.target.closest('.conv-item-menu')) return;
  if (e.target.closest && e.target.closest('.conv-space-more-btn')) return;
  if (e.target.closest && e.target.closest('.chat-header-menu-btn')) return;
  _closeConversationActionMenu();
}, true);
window.addEventListener('resize', _closeConversationActionMenu);
window.addEventListener('personal-bot:conversation', event => {
  if (currentCid && (!event.detail?.cid || event.detail.cid === currentCid)) {
    if (window.getPersonalBotConversationBinding?.(currentCid)?.agentId) _syncRecipientFromMembers('conversation');
    else _renderRecipientChip('conversation');
    _refreshChatHeader();
  }
});
window.addEventListener('i18n-change', () => {
  _closeConversationActionMenu();
  _renderRecipientChip();
  renderConversationList();
  _mountConversationResultCard(currentCid);
});
window.openConversationActionMenu = _openConversationActionMenu;
window.closeConversationActionMenu = _closeConversationActionMenu;
window.invalidateSidebarSpaces = _invalidateSidebarSpaces;

function _bindConversationSidebarItems(container, opts = {}) {
  if (!container) return;
  const selector = opts.selector || '.conv-item';
  container.querySelectorAll('[data-conv-bucket-toggle="1"]').forEach((btn) => {
    if (btn.dataset.bucketBound === '1') return;
    btn.dataset.bucketBound = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const scope = btn.dataset.convBucketScope || 'sidebar';
      const bucket = btn.dataset.convBucket || '';
      if (!bucket) return;
      const key = _conversationBucketKey(scope, bucket);
      if (_conversationExpandedBuckets.has(key)) _conversationExpandedBuckets.delete(key);
      else _conversationExpandedBuckets.add(key);
      if (typeof opts.onBucketToggle === 'function') {
        opts.onBucketToggle(scope, bucket);
      } else {
        renderConversationList();
      }
    });
  });
  // 侧栏「空间」折叠组切换（状态持久化 localStorage）
  container.querySelectorAll('[data-conv-space-toggle="1"]').forEach((btn) => {
    if (btn.dataset.spaceBound === '1') return;
    btn.dataset.spaceBound = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sid = btn.dataset.convSpace || '';
      if (!sid) return;
      _sidebarCollapse.spaceGroups[sid] = !_sidebarCollapse.spaceGroups[sid];
      _saveSidebarCollapse();
      renderConversationList();
    });
  });
  // 空间组内「展开其余 N 个会话 / 收起」与「最近任务」的同名入口。
  //
  // 这四个入口走容器级事件委托，不逐元素绑定：链接节点每次 renderConversationList
  // 都会被 innerHTML 重建，而侧栏还会被异步刷新（空间列表回填、会话列表更新）。
  // 逐元素绑定时，真实鼠标的 mousedown 与 mouseup 若跨过一次重渲染，浏览器会把
  // click 派发到两者的共同祖先，绑在旧节点上的处理器就永远收不到——表现为
  // 「点了没反应」，且只在第二次点、也就是重渲染恰好插进来时复现。
  // 委托绑在稳定的容器上，一次绑定长期有效。
  _bindConvListPagerDelegation(container);
  // 侧栏「消息渠道」折叠组切换（飞书/微信等；状态持久化 localStorage）
  container.querySelectorAll('[data-conv-channel-toggle="1"]').forEach((btn) => {
    if (btn.dataset.channelBound === '1') return;
    btn.dataset.channelBound = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const platform = btn.dataset.convChannel || '';
      if (!platform) return;
      _sidebarCollapse.channelGroups[platform] = !_sidebarCollapse.channelGroups[platform];
      _saveSidebarCollapse();
      renderConversationList();
    });
  });
  // 侧栏空间行 ⋯ 菜单（置顶/重命名/在访达中显示/删除）
  container.querySelectorAll('[data-conv-space-more]').forEach((el) => {
    if (el.dataset.moreBound === '1') return;
    el.dataset.moreBound = '1';
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      _openSpaceActionMenu(el, el.dataset.convSpaceMore || '');
    });
  });
  // 空间快捷建任务：空间组头「+」→ 直接在该空间下新建任务并进入会话页（无二次弹窗）
  container.querySelectorAll('[data-conv-space-quick-task]').forEach((el) => {
    if (el.dataset.quickTaskBound === '1') return;
    el.dataset.quickTaskBound = '1';
    const fire = (e) => {
      e.preventDefault();
      e.stopPropagation();
      _quickNewTaskInSpace(el.dataset.convSpaceQuickTask || '');
    };
    el.addEventListener('click', fire);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') fire(e);
    });
  });
  // 空间行内联重命名：回车保存、Esc 取消、失焦保存
  container.querySelectorAll('[data-conv-space-rename-input]').forEach((input) => {
    if (input.dataset.renameBound === '1') return;
    input.dataset.renameBound = '1';
    const sid = input.dataset.convSpaceRenameInput || '';
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); _saveSpaceRename(sid, input.value); }
      else if (e.key === 'Escape') { e.preventDefault(); _spaceRenameId = ''; renderConversationList(); }
    });
    input.addEventListener('blur', () => _saveSpaceRename(sid, input.value));
    input.addEventListener('click', (e) => e.stopPropagation());
    setTimeout(() => { try { input.focus(); input.select(); } catch (_) {} }, 0);
  });
  // 分区折叠（置顶/空间/最近）切换（状态持久化 localStorage）
  container.querySelectorAll('[data-sidebar-fold]').forEach((btn) => {
    if (btn.dataset.foldBound === '1') return;
    btn.dataset.foldBound = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const section = btn.dataset.sidebarFold || '';
      if (!section || !(section in _sidebarCollapse)) return;
      _sidebarCollapse[section] = !_sidebarCollapse[section];
      _saveSidebarCollapse();
      renderConversationList();
    });
  });
  // 分区标题右侧操作按钮：新建空间 / 新建任务
  container.querySelectorAll('[data-sidebar-action]').forEach((btn) => {
    if (btn.dataset.actionBound === '1') return;
    btn.dataset.actionBound = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const action = btn.dataset.sidebarAction;
      if (action === 'new-task') {
        // 若最近区被折叠，先展开（否则输入条渲染不出来，点了没反馈）
        if (_sidebarCollapse.recent) {
          _sidebarCollapse.recent = false;
          _saveSidebarCollapse();
        }
        _sidebarNewTaskOpen = true;
        renderConversationList();
        const input = document.querySelector('[data-sidebar-new-task-input]');
        if (input) setTimeout(() => input.focus(), 30);
      } else if (action === 'new-space') {
        _openSidebarNewSpace();
      }
    });
  });
  // 「最近任务」内联新建任务输入条：回车创建、输入记忆
  const newTaskInput = (typeof container.querySelector === 'function')
    ? container.querySelector('[data-sidebar-new-task-input]')
    : null;
  if (newTaskInput) {
    if (newTaskInput.dataset.taskBound !== '1') {
      newTaskInput.dataset.taskBound = '1';
      newTaskInput.addEventListener('input', () => { _sidebarNewTaskValue = newTaskInput.value; });
      newTaskInput.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); _createSidebarNewTask(); }
        else if (e.key === 'Escape') { e.preventDefault(); _sidebarNewTaskOpen = false; renderConversationList(); }
      });
      setTimeout(() => newTaskInput.focus(), 30);
    }
  }
  container.querySelectorAll('[data-conv-bucket-more="1"]').forEach((btn) => {
    if (btn.dataset.moreBound === '1') return;
    btn.dataset.moreBound = '1';
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (btn.disabled) return;
      btn.disabled = true;
      const scope = btn.dataset.convBucketScope || 'sidebar';
      const bucket = btn.dataset.convBucket || '';
      try {
        if (typeof opts.onBucketLoadMore === 'function') {
          await opts.onBucketLoadMore(scope, bucket);
        }
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });
  container.querySelectorAll('input.conv-item-title-input').forEach((input) => {
    if (input.dataset.renameBound === '1') return;
    input.dataset.renameBound = '1';
    if (typeof window.bindNameLimitControl === 'function') window.bindNameLimitControl(input);
    const cid = input.dataset.convRenameCid;
    const original = input.value;
    let committing = false;
    const commit = async (accept) => {
      if (committing) return;
      committing = true;
      const next = _normaliseConversationTitle(input.value);
      if (!accept || !next || next === original) {
        _cancelConversationInlineRename(cid);
        committing = false;
        return;
      }
      const ok = await _saveConversationTitle(cid, next, opts);
      committing = false;
      if (!ok && _conversationInlineRenameCid === cid) {
        input.focus();
        input.select();
      }
    };
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); commit(true); }
      else if (e.key === 'Escape') { e.preventDefault(); commit(false); }
    });
    input.addEventListener('blur', () => commit(true));
  });
  container.querySelectorAll('.conv-item-select').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      _toggleConversationMergeSelection(btn.dataset.convSelectCid);
    });
  });
  container.querySelectorAll(selector).forEach(el => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('.conv-item-title-input')) return;
      if (e.target.closest('.conv-item-action')) return;
      if (_conversationMergeSelectionActive) {
        _toggleConversationMergeSelection(el.dataset.cid);
        return;
      }
      setView('conversation', el.dataset.cid);
    });
  });
  container.querySelectorAll('.conv-item-menu').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      _openConversationActionMenu(btn, btn.dataset.convMenuCid, {
        ...opts,
        hidePin: btn.dataset.hidePin === '1' || !!opts.hidePin,
      });
    });
  });
}

/** 侧栏空间列表懒加载（spaces.list）；加载完触发一次重绘让空间分组出现。
 *  失败静默降级为无空间区（最近任务照常）。 */
function _ensureSidebarSpaces() {
  if (_sidebarSpacesLoaded || _sidebarSpacesLoading) return _sidebarSpacesLoading || Promise.resolve();
  _sidebarSpacesLoading = (async () => {
    try {
      const res = await window.cogseed.invoke('spaces.list', {});
      _sidebarSpaces = Array.isArray(res && res.spaces) ? res.spaces : [];
    } catch (err) {
      _convLog.warn('load spaces for sidebar failed', err);
      _sidebarSpaces = [];
    } finally {
      _sidebarSpacesLoaded = true;
      _sidebarSpacesLoading = null;
      renderConversationList();
    }
  })();
  return _sidebarSpacesLoading;
}

/** 强制刷新侧栏空间缓存（新建/删除空间后调用，保证新空间组立即可见）。 */
function _invalidateSidebarSpaces() {
  _sidebarSpacesLoaded = false;
  _sidebarSpaces = [];
  _ensureSidebarSpaces();
}

/** 侧栏分区块共用的「展开其余 N 个会话 / 收起」链接行。
 *  对齐 CLI 侧栏的空态文案形态：折叠后的补充入口是纯文本链接，
 *  不占按钮重量；展开过就同时给出「收起」，避免只能一路往下翻。 */
function _renderConvListPager(opts) {
  const visibleCount = Math.max(0, Number(opts && opts.visibleCount) || 0);
  const totalCount = Math.max(0, Number(opts && opts.totalCount) || 0);
  const page = Math.max(1, Number(opts && opts.page) || 1);
  const canExpand = totalCount > visibleCount;
  const canCollapse = visibleCount > page;
  if (!canExpand && !canCollapse) return '';
  const links = [];
  if (canExpand) {
    const n = totalCount - visibleCount;
    const key = 'sidebar.expand_remaining';
    const raw = t(key, { n });
    links.push(uiButton({
      label: raw === key ? `展开其余 ${n} 个会话` : raw,
      role: 'ghost',
      size: 'sm',
      className: 'conv-list-pager-link',
      attrs: opts.expandAttrs || {},
    }));
  }
  if (canCollapse) {
    const key = 'sidebar.collapse_tasks';
    const raw = t(key);
    links.push(uiButton({
      label: raw === key ? '收起' : raw,
      role: 'ghost',
      size: 'sm',
      className: 'conv-list-pager-link',
      attrs: opts.collapseAttrs || {},
    }));
  }
  return `<div class="conv-list-pager">${links.join('')}</div>`;
}

const _CONV_PAGER_SELECTOR = '[data-conv-space-more-tasks],[data-conv-space-collapse-tasks],'
  + '[data-sidebar-recent-more],[data-sidebar-recent-collapse]';

/** 侧栏分页链接的容器级事件委托（只绑一次）。
 *  链接节点每次 renderConversationList 都会重建，侧栏还会被异步刷新回填；
 *  逐元素绑定时真实鼠标的 mousedown/mouseup 跨过一次重渲染，click 会被派发到
 *  共同祖先，旧节点上的处理器收不到——表现为「点了没反应」。 */
function _bindConvListPagerDelegation(container) {
  if (!container || typeof container.addEventListener !== 'function') return;
  const ds = container.dataset || null;
  if (ds && ds.convPagerDelegated === '1') return;
  if (ds) ds.convPagerDelegated = '1';
  container.addEventListener('click', (e) => {
    const raw = e && e.target;
    const hit = raw && typeof raw.closest === 'function' ? raw.closest(_CONV_PAGER_SELECTOR) : null;
    if (!hit) return;
    if (typeof container.contains === 'function' && !container.contains(hit)) return;
    e.preventDefault();
    e.stopPropagation();
    const data = hit.dataset || {};
    if (data.convSpaceMoreTasks) {
      const sid = data.convSpaceMoreTasks;
      _spaceTaskLimit.set(sid, (_spaceTaskLimit.get(sid) || _SPACE_TASKS_PAGE) + _SPACE_TASKS_PAGE);
      renderConversationList();
      return;
    }
    if (data.convSpaceCollapseTasks) {
      _spaceTaskLimit.set(data.convSpaceCollapseTasks, _SPACE_TASKS_PAGE);
      renderConversationList();
      return;
    }
    if (data.sidebarRecentMore !== undefined) {
      _sidebarRecentLimit += _SIDEBAR_RECENT_PAGE;
      renderConversationList();
      return;
    }
    if (data.sidebarRecentCollapse !== undefined) {
      _sidebarRecentLimit = _SIDEBAR_RECENT_PAGE;
      renderConversationList();
    }
  }, true);
}

/** 按空间分组当前缓存会话：{ spaceId: Conversation[] }（按最近活跃倒序）。 */
function _spaceConversationMap() {
  const map = new Map();
  for (const c of conversations || []) {
    // 排除 pinned：置顶会话只在「置顶区」出现，不重复进空间组
    if (!c || !c.space_id || c.pinned_at) continue;
    if (!map.has(c.space_id)) map.set(c.space_id, []);
    map.get(c.space_id).push(c);
  }
  for (const list of map.values()) list.sort(_compareConversationsForSidebar);
  return map;
}

/** 空间折叠组：组头（空间名 + chevron + 会话数 + hover 显示 ⋯ 菜单按钮）+ 组内会话行。默认展开。 */
function _renderSpaceSidebarGroup(sp, convs) {
  const collapsed = !!_sidebarCollapse.spaceGroups[sp.space_id];
  const name = _conversationSpaceDisplayName(sp);
  const moreTitle = t('project.menu.more_actions', '更多操作');
  const renaming = _spaceRenameId === sp.space_id;
  const labelHtml = renaming
    ? uiInput({
        id: `conv-space-rename-input-${sp.space_id}`,
        className: 'conv-space-rename-input',
        value: _spaceRenameValue,
        attrs: { 'data-conv-space-rename-input': sp.space_id, autocomplete: 'off', spellcheck: 'false' },
      })
    : `<span class="conv-list-section-label" title="${escapeHtml(name)}">${escapeHtml(name)}</span>`;
  // 组内条数分页：每个空间组首屏只铺 5 条，组头计数保留该空间的真实总数，
  // 多出来的靠组内「展开其余 N 个会话」揭示，展开过就给出「收起」。
  const allTasks = Array.isArray(convs) ? convs : [];
  const taskLimit = _spaceTaskLimit.get(sp.space_id) || _SPACE_TASKS_PAGE;
  const visibleTasks = allTasks.slice(0, taskLimit);
  const rowsHtml = collapsed ? '' : visibleTasks.map((c) => _renderConversationSidebarItem(c, {
    bucketScope: `space:${sp.space_id}`,
    nested: true,
  })).join('');
  const moreHtml = collapsed ? '' : _renderConvListPager({
    visibleCount: visibleTasks.length,
    totalCount: allTasks.length,
    page: _SPACE_TASKS_PAGE,
    expandAttrs: { 'data-conv-space-more-tasks': escapeHtml(sp.space_id) },
    collapseAttrs: { 'data-conv-space-collapse-tasks': escapeHtml(sp.space_id) },
  });
  return `
    <button type="button" class="conv-list-section-header is-collapsible${collapsed ? ' is-collapsed' : ''}${renaming ? ' is-renaming' : ''}"
      data-conv-space-toggle="1" data-conv-space="${escapeHtml(sp.space_id)}"
      aria-expanded="${collapsed ? 'false' : 'true'}">
      <span class="conv-list-section-caret" aria-hidden="true">${_uiIconHtml(collapsed ? 'chevron-right' : 'chevron-down', 'conv-list-section-caret-icon')}</span>
      <span class="conv-space-group-icon" aria-hidden="true">${_uiIconHtml('space', 'conv-space-group-icon-svg')}</span>
      ${labelHtml}
      <span class="conv-list-section-count">${allTasks.length}</span>
      <span class="conv-space-quick-task" role="button" tabindex="0" data-conv-space-quick-task="${escapeHtml(sp.space_id)}"
        title="${escapeHtml(t('sidebar.space_new_task', '在该空间下新建任务'))}" aria-label="${escapeHtml(t('sidebar.space_new_task', '在该空间下新建任务'))}">
        ${_uiIconHtml('plus', 'conv-space-quick-task-icon')}</span>
      <span class="conv-space-more-btn" role="button" tabindex="0" data-conv-space-more="${escapeHtml(sp.space_id)}"
        title="${escapeHtml(moreTitle)}" aria-label="${escapeHtml(moreTitle)}">
        ${_uiIconHtml('more-horizontal', 'conv-space-more-icon')}</span>
    </button>
    ${rowsHtml}${moreHtml}`;
}

// ── 消息渠道分组（飞书/微信等渠道会话在「最近任务」tab 的聚合展示）──
// 渠道会话 = conversations 列表里带 channel_platform 的行（主进程列表响应
// 标注：新会话创建时落盘 + 存量经 binding join 兜底）。分组只收非置顶的
// 渠道会话（用户置顶 = 想常驻顶部，不进组）。折叠状态持久化
// _sidebarCollapse.channelGroups[platform]，默认展开。
const CHANNEL_SIDEBAR_ICONS = {
  feishu_lark: 'feishu',
  wechat_personal: 'wechat',
  wecom: 'wecom',
  telegram: 'telegram',
};
const CHANNEL_SIDEBAR_NAMES = {
  feishu_lark: '飞书',
  wechat_personal: '微信',
  wecom: '企业微信',
  telegram: 'Telegram',
};
function _channelGroupLabel(platform, convs) {
  const first = (convs || []).find(Boolean);
  const live = first && typeof first.channel_name === 'string' && first.channel_name.trim();
  return live || CHANNEL_SIDEBAR_NAMES[platform] || platform;
}
function _channelGroupIcon(platform) {
  return CHANNEL_SIDEBAR_ICONS[platform] || 'message-square';
}
/** 渠道分组区：每组一个可折叠组头（图标+渠道名+会话数）+ 组内会话行。
 *  组间按组内最新活跃倒序；组内排序复用置顶/最近的比较器。 */
function _renderChannelSidebarGroups(channelConvs) {
  if (!channelConvs.length) return '';
  const byPlatform = new Map();
  for (const conv of channelConvs) {
    const platform = conv.channel_platform;
    if (!platform) continue;
    if (!byPlatform.has(platform)) byPlatform.set(platform, []);
    byPlatform.get(platform).push(conv);
  }
  const groups = Array.from(byPlatform.entries())
    .map(([platform, convs]) => ({ platform, convs }))
    .sort((a, b) => {
      const latest = (list) => list.reduce((acc, c) => {
        const at = (c && (c.last_active_at || c.updated_at)) || '';
        return at > acc ? at : acc;
      }, '');
      return latest(b.convs).localeCompare(latest(a.convs));
    });
  return groups.map(({ platform, convs }) => {
    const collapsed = !!_sidebarCollapse.channelGroups[platform];
    const label = _channelGroupLabel(platform, convs);
    // 与「最近任务」等分区头同构（conv-list-space-title + fold 按钮 +
    // 渐变线 + 计数徽章），保证侧栏所有标题行视觉一致；渠道差异只保留
    // 标签前的渠道图标与组内会话数徽章。
    return `
    <div class="conv-list-section-header conv-list-space-title${collapsed ? ' is-collapsed' : ''}">
      <button type="button" class="conv-list-section-fold" data-conv-channel-toggle="1" data-conv-channel="${escapeHtml(platform)}"
        aria-expanded="${collapsed ? 'false' : 'true'}">
        <span class="conv-list-section-caret" aria-hidden="true">${_uiIconHtml(collapsed ? 'chevron-right' : 'chevron-down', 'conv-list-section-caret-icon')}</span>
        <span class="conv-channel-group-icon" aria-hidden="true">${_uiIconHtml(_channelGroupIcon(platform), 'conv-channel-group-icon-svg')}</span>
        <span class="conv-list-section-label">${escapeHtml(label)}</span>
      </button>
      <span class="conv-list-section-count">${convs.length}</span>
    </div>
    ${collapsed ? '' : _renderConversationFlatList(convs, { bucketScope: `channel:${platform}`, nested: true })}`;
  }).join('');
}

/** 分区标题行：可折叠（data-sidebar-fold）+ 可选右侧操作按钮（data-sidebar-action）。 */
function _renderSidebarSectionHeader(section, label, opts = {}) {
  const collapsed = !!_sidebarCollapse[section];
  const actionHtml = opts.action
    ? uiIconButton({
        label: opts.actionTitle || '',
        icon: opts.actionIcon || 'plus',
        className: 'conv-list-section-action',
        attrs: { 'data-sidebar-action': opts.action },
      })
    : '';
  return `
    <div class="conv-list-section-header conv-list-space-title${collapsed ? ' is-collapsed' : ''}">
      <button type="button" class="conv-list-section-fold" data-sidebar-fold="${escapeHtml(section)}"
        aria-expanded="${collapsed ? 'false' : 'true'}">
        <span class="conv-list-section-caret" aria-hidden="true">${_uiIconHtml(collapsed ? 'chevron-right' : 'chevron-down', 'conv-list-section-caret-icon')}</span>
        <span class="conv-list-section-label">${escapeHtml(label)}</span>
      </button>
      ${actionHtml}
    </div>`;
}

/** 平铺会话列表（置顶/最近区用，不渲染时间桶标题；按最近活跃倒序）。 */
function _renderConversationFlatList(items, itemOpts = {}) {
  const rows = (Array.isArray(items) ? items : []).filter(Boolean).slice();
  rows.sort(_compareConversationsForSidebar);
  const parts = rows.map((c) => _renderConversationSidebarItem(c, itemOpts));
  if (itemOpts.loadMore) {
    parts.push(uiButton({
      label: t('sidebar.load_more_conversations'),
      role: 'ghost',
      size: 'sm',
      className: 'conversation-list-load-more',
      attrs: { 'data-conv-bucket-more': '1', 'data-conv-bucket': itemOpts.loadMoreBucket || 'last30', 'data-conv-bucket-scope': 'sidebar' },
    }));
  }
  return parts.join('');
}

/** 「最近任务」分区内联新建任务输入条（＋ 展开，回车即建普通会话）。 */
function _renderSidebarNewTaskComposer() {
  return `
    <div class="conv-sidebar-new-task">
      ${uiInput({
        id: 'sidebar-new-task-input',
        value: _sidebarNewTaskValue,
        placeholder: t('sidebar.new_task_ph', '输入任务描述，回车创建…'),
        attrs: { 'data-sidebar-new-task-input': '', maxlength: '500', autocomplete: 'off', spellcheck: 'false' },
      })}
    </div>`;
}

/** 侧栏「最近任务」＋ → 新建普通会话（无空间）。 */
async function _createSidebarNewTask() {
  const input = document.querySelector('[data-sidebar-new-task-input]');
  const title = String((input ? input.value : _sidebarNewTaskValue) || '').trim();
  if (!title) { if (input) input.focus(); return; }
  try {
    const res = await apiFetch('/api/conversations/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'normal', title }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || t('chat.create_conv_failed'));
    const conv = data.conversation;
    conv.last_active_at = new Date().toISOString();
    _markConversationListLocallyChanged();
    conversations.unshift(conv);
    _sidebarNewTaskOpen = false;
    _sidebarNewTaskValue = '';
    renderConversationList();
    if (typeof setView === 'function') setView('conversation', conv.conversation_id, { skipLoad: true });
  } catch (err) {
    _convLog.warn('create sidebar new task failed', err);
    try { await uiAlert(t('chat.create_conv_failed')); } catch (_) {}
  }
}

/** 侧栏「空间」＋ → 跳空间中心并打开新建空间弹窗（workspace.js 懒加载，需轮询等它注册）。 */
function _openSidebarNewSpace() {
  if (typeof setView === 'function') setView('workspace'); // 触发 boot 懒加载 workspace.js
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

/** 最近区是否还有未加载的旧会话（加载更多按钮判定）。 */
function _sidebarHasMoreOld() {
  return ['last30', 'older'].some((b) => {
    const page = _oldConversationPages[b];
    if (!page) return false;
    if (page.initialized) return page.nextOffset !== null;
    return (Number(page.total) || 0) > 0;
  });
}

function renderConversationList() {
  _conversationBucketDateKey = _conversationLocalDateKey();
  const container = document.getElementById('conversation-list');
  _ensureConversationTimeTicker();
  _sortConversationCacheForSidebar();
  if (typeof window.renderTaskConversationList === 'function') {
    _ensureSidebarSpaces();
    if (window.renderTaskConversationList(container)) {
      if (typeof _refreshAutoExpandedTaskConvs === 'function') _refreshAutoExpandedTaskConvs();
      return;
    }
  }
  // 三段结构：置顶（pinned）→ 最近（无 space_id，含纯 project_id 旧孤儿 F2-A）→ 空间（space_id）。
  // pin 的会话只在置顶区出现（不重复进空间/最近区）。
  const all = (conversations || []).filter(Boolean);
  const pinned = all.filter((c) => c.pinned_at);
  const recent = all.filter((c) => !c.pinned_at && !c.space_id);
  const hasDeferredRecent = _conversationDeferredBuckets.last30 > 0
    || _conversationDeferredBuckets.older > 0;
  const spaceMap = _spaceConversationMap();
  // 触发空间列表懒加载（异步；加载完成后会再次 renderConversationList）
  _ensureSidebarSpaces();
  // 空间组 = 会话里出现过的全部 space_id 并集（含新建空间：缓存未刷新时用 sid 兜底名，
  // 避免「新空间有会话但侧栏不显示组」）。
  const spaceMetaById = new Map(_sidebarSpaces.map((s) => [s.space_id, s]));
  const spacesWithConvs = Array.from(spaceMap.keys())
    .map((sid) => spaceMetaById.get(sid) || { space_id: sid, name: sid })
    .sort((a, b) => {
      // 置顶空间优先（按置顶时间倒序），其余按最近活跃倒序
      const pa = a.pinned_at || '';
      const pb = b.pinned_at || '';
      if (pa && pb) return pb.localeCompare(pa);
      if (pa) return -1;
      if (pb) return 1;
      const aa = _spaceLatestAt(spaceMap.get(a.space_id));
      const bb = _spaceLatestAt(spaceMap.get(b.space_id));
      return (bb || '').localeCompare(aa || '');
    });
  const hasVisibleContent = pinned.length > 0
    || recent.length > 0
    || hasDeferredRecent
    || spacesWithConvs.length > 0;
  if (!hasVisibleContent) {
    container.innerHTML = `<div class="conv-empty" data-i18n="sidebar.conv_empty">${escapeHtml(t('sidebar.conv_empty'))}</div>`;
    if (typeof _refreshAutoExpandedTaskConvs === 'function') _refreshAutoExpandedTaskConvs();
    return;
  }
  const parts = [];
  // 单列任务树：置顶 → 最近任务 → 空间。所有原有任务与空间操作保留。
  if (pinned.length) {
    parts.push(_renderSidebarSectionHeader('pinned', t('sidebar.pinned_section', '置顶')));
    if (!_sidebarCollapse.pinned) {
      parts.push(_renderConversationFlatList(pinned, { bucketScope: 'pinned' }));
    }
  }
  const channelConvs = recent.filter((c) => c && typeof c.channel_platform === 'string' && c.channel_platform);
  const plainRecent = channelConvs.length
    ? recent.filter((c) => !(c && typeof c.channel_platform === 'string' && c.channel_platform))
    : recent;
  if (plainRecent.length || hasDeferredRecent || channelConvs.length) {
    parts.push(_renderSidebarSectionHeader('recent', t('sidebar.recent_tasks'), {
      action: 'new-task',
      actionTitle: t('sidebar.new_task', '新建任务'),
      actionIcon: 'plus',
    }));
    if (!_sidebarCollapse.recent) {
      // 条数分页优先于时间桶：先把已加载的最近任务按页铺开，翻完了才用
      // 原来的「加载更多」去拉 last30/older（否则会跳过中间的任务）。
      const visibleRecent = plainRecent.slice(0, _sidebarRecentLimit);
      const hasMoreRecent = plainRecent.length > visibleRecent.length;
      if (_sidebarNewTaskOpen) parts.push(_renderSidebarNewTaskComposer());
      parts.push(_renderConversationFlatList(visibleRecent, {
        bucketScope: 'sidebar',
        // 条数还有得翻时不出时间桶按钮，两个入口并存会互相打断。
        loadMore: !hasMoreRecent && _sidebarHasMoreOld(),
        loadMoreBucket: 'last30',
      }));
      parts.push(_renderConvListPager({
        visibleCount: visibleRecent.length,
        totalCount: plainRecent.length,
        page: _SIDEBAR_RECENT_PAGE,
        expandAttrs: { 'data-sidebar-recent-more': '1' },
        collapseAttrs: { 'data-sidebar-recent-collapse': '1' },
      }));
      if (channelConvs.length) parts.push(_renderChannelSidebarGroups(channelConvs));
    }
  }
  if (spacesWithConvs.length) {
    parts.push(_renderSidebarSectionHeader('spaces', t('sidebar.spaces_section', '空间'), {
      action: 'new-space',
      actionTitle: t('sidebar.new_space', '新建空间'),
      actionIcon: 'plus',
    }));
  }
  if (spacesWithConvs.length && !_sidebarCollapse.spaces) {
    for (const sp of spacesWithConvs) {
      parts.push(_renderSpaceSidebarGroup(sp, spaceMap.get(sp.space_id)));
    }
  }
  container.innerHTML = parts.join('');

  _bindConversationSidebarItems(container, {
    onBucketLoadMore(scope, bucket) {
      if (scope !== 'sidebar') return;
      // 条数分页由 _renderConvListPager 的「展开其余 N 个会话」承担；
      // 这个按钮只剩时间桶取数：优先加载 last30，完了再 older。
      const pick = () => {
        if (_sidebarHasMoreOld()) {
          const p = _oldConversationPages[bucket];
          if (p && (p.initialized ? p.nextOffset !== null : (Number(p.total) || 0) > 0)) return bucket;
          return bucket === 'last30' ? 'older' : 'last30';
        }
        return null;
      };
      const target = pick();
      if (!target) return Promise.resolve();
      return _loadOldUnprojectedConversations(target).catch((err) => {
        _convLog.warn('load more old conversations failed', err);
      });
    },
  });

  if (typeof _refreshAutoExpandedTaskConvs === 'function') _refreshAutoExpandedTaskConvs();

  // 侧栏行不显示进行中徽标（_updateConvSidebarBadge 已空化），仅刷新全局 chip 与当前头。
  _refreshAllConvBadges();
}

/** 空间组内最近活跃时间（排序用）。 */
function _spaceLatestAt(convs) {
  let latest = '';
  for (const c of convs || []) {
    const at = _conversationActivityIso(c);
    if (at && at > latest) latest = at;
  }
  return latest;
}

// ─── Conversation history render ───

// Inline "create agent" entry that lives at the very end of the conversation
// history — visually a divider with a small button in the middle, anchored
// to the last message. Hidden while a stream is in flight (the scroll-pin
// spacer is present then) so it doesn't tempt the user to sediment a
// half-finished reply.
function _ensureConvCreateAgentInline() {
  const container = document.getElementById('chat-history');
  if (!container) return;
  let el = document.getElementById('conv-create-agent-inline');
  if (!el) {
    el = document.createElement('div');
    el.id = 'conv-create-agent-inline';
    el.className = 'conv-create-agent-inline';
    el.style.display = 'none';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-i18n', 'chat.create_agent_inline');
    btn.textContent = t('chat.create_agent_inline');
    btn.addEventListener('click', () => {
      if (!currentCid) return;
      if (window.Monitor) (() => {})('create_agent_from_chat', { cid: currentCid });
      const input = document.getElementById('chat-input');
      if (!input) return;
      input.value = t('chat.create_agent_message');
      autoGrow(input, 200);
      handleChatSubmit();
    });
    el.appendChild(btn);
  }
  // Position: last child of chat-history, but BEFORE the scroll-pin spacer
  // when one exists (spacer's job is to be the literal final element).
  const spacer = container.querySelector('.chat-scroll-spacer');
  if (spacer) {
    if (el.nextSibling !== spacer) container.insertBefore(el, spacer);
  } else if (container.lastChild !== el) {
    container.appendChild(el);
  }
  const hasUserMsg = !!container.querySelector('.chat-message.user');
  const runtimeBusy = _isConvCreateAgentInlineRuntimeBusy(currentCid);
  const isStreaming = !!spacer || runtimeBusy;
  // Once any agent (other than commander / user) joins the conversation,
  // hide the entry — in a multi-agent flow the "promote a single agent"
  // semantic no longer holds. Either signal counts:
  //   1) The roster contains a member with kind === 'agent' (most
  //      authoritative — includes agents that were @-mentioned but
  //      haven't spoken yet).
  //   2) The DOM contains an utterance whose _from / fromActor is
  //      non-empty and not commander/user (fallback that fires before
  //      the member cache loads).
  const members = _groupMembersCache.get(currentCid) || [];
  const hasAgentMember = members.some((a) => a && a.kind === 'agent');
  const hasAgentMsg = hasAgentMember || Array.from(
    container.querySelectorAll('.chat-message.assistant'),
  ).some((m) => {
    const f = m.dataset.from || m.dataset.fromActor;
    return f && f !== 'commander' && f !== 'user';
  });
  el.style.display = _shouldShowConvCreateAgentInline(hasUserMsg, isStreaming, hasAgentMsg) ? '' : 'none';
}

function _isConvCreateAgentInlineRuntimeBusy(cid) {
  return !!cid && isConvPending(cid);
}

function _shouldShowConvCreateAgentInline(hasUserMsg, isStreaming, hasAgentMsg) {
  return !!hasUserMsg && !isStreaming && !hasAgentMsg;
}

// Single observer wired once — any childList change on chat-history
// (history load, send, stream final, spacer add/remove) re-runs ensure.
let _createAgentInlineObserver = null;
// Conversation detail history is deliberately page-sized. Each "older"
// request carries the previous page's opaque byte cursor, so both disk reads
// and first paint stay bounded even for very long JSONL transcripts.
const HISTORY_PAGE_SIZE = 10;
const HISTORY_AUTO_LOAD_THRESHOLD = 48;

function _isConversationMissingResponse(data) {
  if (!data || data.ok !== false) return false;
  const code = String(data.code || '').toUpperCase();
  const message = String(data.error || '').trim().toLowerCase();
  return code === 'E_CONVERSATION_NOT_FOUND'
    || code === 'E_NOT_FOUND'
    || message === 'conversation not found';
}

async function _recoverMissingConversation(cid, source = 'history') {
  if (!cid) return;
  try { abortConvStream(cid); } catch (_) {}
  try { _forgetConvLocal(cid); } catch (_) {}
  _markConversationListLocallyChanged();
  conversations = (Array.isArray(conversations) ? conversations : [])
    .filter((item) => item && item.conversation_id !== cid);
  try { renderConversationList(); } catch (_) {}
  if (currentCid === cid) {
    try { setView('new-chat'); } catch (_) {}
  }
  try { await loadConversations(); } catch (_) {}
  void source;
}

function _historyRequestUrl(cid, before = null, limit = HISTORY_PAGE_SIZE, aroundIndex = null) {
  const pageSize = Math.max(1, Math.min(500, Math.floor(Number(limit) || HISTORY_PAGE_SIZE)));
  let url = `/api/conversations/${encodeURIComponent(cid)}/history?limit=${pageSize}`;
  if (Number.isSafeInteger(before) && before >= 0) url += `&before=${before}`;
  if (Number.isSafeInteger(aroundIndex) && aroundIndex >= 0) url += `&around_index=${aroundIndex}`;
  // The sidebar already knows the physical owner. Main treats this only as a
  // validated lookup hint and falls back safely if sync moved the conversation.
  url += `&project_id=${encodeURIComponent(_projectIdForConversation(cid))}`;
  return url;
}

// ── 每会话访问权限模式（Claude Code 风格三档）──────────────────────────
// full = 完全访问（bypass）；auto_approve = 帮我批准（敏感操作自动放行）；
// ask = 请求批准（敏感操作弹窗确认）。三档都在执行层（bash-permissions）生效。
const _PERMISSION_MODES = [
  { id: 'full', labelKey: 'chat.permission.full', label: '完全访问（仅工作区）' },
  { id: 'auto_approve', labelKey: 'chat.permission.auto_approve', label: '帮我批准' },
  { id: 'ask', labelKey: 'chat.permission.ask', label: '请求批准' },
  { id: 'danger_full_access', labelKey: 'chat.permission.danger', label: '全盘访问（危险）' },
];
const _PERMISSION_MODE_IDS = _PERMISSION_MODES.map((mode) => mode.id);

let _permissionModeSelectBound = false;
let _permissionModeSelectApi = null;

function _permissionModeEl() {
  return document.getElementById('chat-permission-mode-select');
}

function _permissionModeOptions() {
  return _PERMISSION_MODES.map((mode) => ({
    value: mode.id,
    label: (typeof t === 'function' && t(mode.labelKey)) || mode.label,
  }));
}

function _ensurePermissionModeSelect() {
  const host = _permissionModeEl();
  if (!host || typeof window._aiSelectMount !== 'function') return null;
  if (_permissionModeSelectApi?.el === host) return _permissionModeSelectApi;
  _permissionModeSelectApi = window._aiSelectMount(host, {
    options: _permissionModeOptions(),
    value: 'ask',
    ariaLabel: (typeof t === 'function' && t('chat.permission.label')) || '访问权限',
    onChange: () => {},
  });
  const popover = _permissionModeSelectApi?.el?.querySelector('.ai-select-popover');
  popover?.classList.add('composer-popover', 'chat-permission-popover');
  const trigger = _permissionModeSelectApi?.el?.querySelector('.ai-select-trigger');
  trigger?.addEventListener('click', () => {
    if (typeof window.closeComposerPopovers === 'function') window.closeComposerPopovers('permission');
  });
  return _permissionModeSelectApi;
}

function _renderPermissionModeSelect(convMeta) {
  const select = _ensurePermissionModeSelect();
  if (!select) return;
  const current = convMeta && _PERMISSION_MODE_IDS.includes(convMeta.permission_mode)
    ? convMeta.permission_mode
    : 'ask';
  select.setOptions(_permissionModeOptions(), { value: current });
}

function _bindPermissionModeSelect() {
  if (_permissionModeSelectBound) return;
  const select = _ensurePermissionModeSelect();
  if (!select) return;
  _permissionModeSelectBound = true;
  select.onChange(async (mode) => {
    if (!currentCid || !_PERMISSION_MODE_IDS.includes(mode)) return;
    if (mode === 'danger_full_access') {
      const approved = typeof uiConfirmDanger === 'function'
        ? await uiConfirmDanger({
          title: (typeof t === 'function' && t('chat.permission.danger_title')) || '开启全盘访问？',
          message: (typeof t === 'function' && t('chat.permission.danger_message')) || 'Agent 将可以读写整台电脑上的文件，不再局限于当前工作区。只在你完全信任当前任务时开启。',
          okLabel: (typeof t === 'function' && t('chat.permission.danger_ok')) || '开启全盘访问',
          cancelLabel: (typeof t === 'function' && t('common.cancel')) || '取消',
        })
        : typeof confirm === 'function' && confirm('Agent 将可以读写整台电脑上的文件。确认开启全盘访问？');
      if (!approved) {
        select.setOptions(_permissionModeOptions(), { value: 'ask' });
        return;
      }
    }
    try {
      await window.cogseed.invoke('conversations.setPermissionMode', { cid: currentCid, permission_mode: mode });
    } catch (err) {
      if (typeof uiToast === 'function') uiToast((err && err.message) || '设置访问权限失败', { variant: 'warning' });
    }
  });
  if (typeof window.registerComposerPopover === 'function') {
    window.registerComposerPopover('permission', () => select.close());
  }
}

function _membersRequestUrl(cid) {
  return `/api/conversations/${encodeURIComponent(cid)}/members?project_id=${encodeURIComponent(_projectIdForConversation(cid))}`;
}

function _historyNextCursor(value) {
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) && cursor > 0 ? cursor : null;
}

function _setEarlierHistoryLoaderState(row, state, error = '') {
  if (!row) return;
  row.classList.toggle('is-loading', state === 'loading');
  row.classList.toggle('is-error', state === 'error');
  row.dataset.state = state;
  if (state === 'loading') {
    row.removeAttribute('aria-hidden');
    row.innerHTML = `<span class="chat-history-inline-spinner" aria-hidden="true"></span><span>${escapeHtml(t('chat.loading'))}</span>`;
    return;
  }
  if (state === 'error') {
    row.removeAttribute('aria-hidden');
    row.textContent = t('chat.load_failed', { msg: error });
    return;
  }
  row.setAttribute('aria-hidden', 'true');
  row.textContent = '';
}

function _maybeAutoLoadEarlierHistory(container) {
  if (!container || Number(container.scrollTop || 0) > HISTORY_AUTO_LOAD_THRESHOLD) {
    const row = container?.querySelector?.('.chat-history-load-earlier');
    if (row?.dataset.state === 'error') _setEarlierHistoryLoaderState(row, 'idle');
    return;
  }
  if (_isProgrammaticStickyScroll(container)) return;
  const row = container.querySelector('.chat-history-load-earlier');
  if (!row || row.dataset.state === 'loading' || row.dataset.state === 'error') return;
  const cursor = _historyNextCursor(row.dataset.cursor);
  const cid = String(row.dataset.cid || '');
  if (cursor === null || !cid || cid !== currentCid) return;
  void _loadOlderConversationHistory(cid, cursor);
}

function _bindAutoLoadEarlierHistory(container) {
  if (!container || container._historyAutoLoadBound) return;
  container._historyAutoLoadBound = true;
  container.addEventListener('scroll', () => _maybeAutoLoadEarlierHistory(container), { passive: true });
  // A wheel/touch gesture at scrollTop=0 does not always emit another scroll
  // event. Listen for the user's continued upward intent so short pages can
  // still advance without a button.
  container.addEventListener('wheel', (event) => {
    if (Number(event?.deltaY || 0) < 0) _maybeAutoLoadEarlierHistory(container);
  }, { passive: true });
  container.addEventListener('touchmove', () => _maybeAutoLoadEarlierHistory(container), { passive: true });
}

function _setLoadEarlierHistory(container, cid, nextCursor) {
  if (!container) return;
  const existing = container.querySelector('.chat-history-load-earlier');
  const cursor = _historyNextCursor(nextCursor);
  if (cursor === null) {
    if (existing) existing.remove();
    return;
  }
  const row = existing || document.createElement('div');
  row.className = 'chat-history-load-earlier';
  row.setAttribute('role', 'status');
  row.setAttribute('aria-live', 'polite');
  row.dataset.cid = String(cid || '');
  row.dataset.cursor = String(cursor);
  _setEarlierHistoryLoaderState(row, 'idle');
  if (!existing) container.insertBefore(row, container.firstChild);
  _bindAutoLoadEarlierHistory(container);
}

async function _loadOlderConversationHistory(cid, before) {
  if (!cid || cid !== currentCid) return;
  const container = document.getElementById('chat-history');
  if (!container) return;
  if (container._historyOlderLoading) return container._historyOlderLoading;
  const row = container.querySelector('.chat-history-load-earlier');
  const initialCursor = _historyNextCursor(before);
  if (!row || initialCursor === null) return;

  const run = (async () => {
    _setEarlierHistoryLoaderState(row, 'loading');
    const previousScrollHeight = Number(container.scrollHeight || 0);
    const previousScrollTop = Number(container.scrollTop || 0);
    try {
      const knownIds = new Set(Array.from(container.querySelectorAll('.chat-message[data-msg-id]'))
        .map((el) => el.dataset.msgId)
        .filter(Boolean));
      const visitedCursors = new Set();
      let cursor = initialCursor;
      let nextCursor = initialCursor;
      let page = [];
      let rawRows = 0;

      // Task transcripts can contain full raw pages made only of internal
      // dispatch/routing records. Advance across those pages in the same load
      // so reaching the top never appears to do nothing.
      while (cursor !== null && page.length === 0) {
        if (visitedCursors.has(cursor)) throw new Error('history cursor did not advance');
        visitedCursors.add(cursor);
        const res = await apiFetch(_historyRequestUrl(cid, cursor));
        const data = await res.json();
        if (_isConversationMissingResponse(data)) {
          await _recoverMissingConversation(cid, 'older_history');
          return;
        }
        if (!data?.ok) throw new Error(data?.error || 'load failed');
        if (cid !== currentCid || row.parentElement !== container) return;

        const rawHistory = Array.isArray(data.history) ? data.history : [];
        rawRows += rawHistory.length;
        page = _collapseSupersededInterruptionRecords(
          rawHistory.filter((gm) => (
            _isVisibleGroupHistoryRecord(gm)
            && (!gm.id || !knownIds.has(String(gm.id)))
          )),
        );
        nextCursor = _historyNextCursor(data.next_cursor);
        if (nextCursor !== null && nextCursor === cursor) {
          throw new Error('history cursor did not advance');
        }
        cursor = nextCursor;
      }

      const messages = page
        .map(_groupMsgToLegacy)
        .sort((a, b) => _msTs(a && a.time) - _msTs(b && b.time));
      const fragment = document.createDocumentFragment();
      // 与 loadConversationHistory 主路径同款隔离：单条坏消息只丢自己。
      messages.forEach((msg) => {
        try {
          appendChatMessage(msg, false, {
            cid,
            container: fragment,
            historyHydration: true,
          });
        } catch (err) {
          _convLog.warn('older history message render failed, skipping', {
            cid,
            msg_id: msg && msg._msg_id,
            error: err && err.message,
          });
        }
      });
      // Keep the auto-load sentinel as the first child. Every successively
      // older page lands immediately after it and before the already-mounted
      // transcript, preserving chronological order across repeated loads.
      container.insertBefore(fragment, row.nextSibling);
      // 更早历史也是离屏 fragment 装载，插入后补刷会话统计行（Task 8）。
      _refreshSessionStats();
      _removeSupersededInterruptionBubbles(container);
      _setLoadEarlierHistory(container, cid, nextCursor);
      _restoreOlderHistoryPrependScroll(container, previousScrollHeight, previousScrollTop);
      _convLog.info('older conversation history loaded', {
        cid,
        before: initialCursor,
        next_cursor: nextCursor,
        raw_rows: rawRows,
        visible_rows: messages.length,
      });
    } catch (err) {
      _convLog.warn('load older conversation history failed', err);
      if (row.parentElement === container) {
        _setEarlierHistoryLoaderState(row, 'error', err?.message || String(err));
      }
    }
  })();
  container._historyOlderLoading = run;
  try {
    await run;
  } finally {
    if (container._historyOlderLoading === run) container._historyOlderLoading = null;
  }
}

function _findConversationHistorySearchTarget(container, target = {}) {
  if (!container) return null;
  const messages = Array.from(container.querySelectorAll('.chat-message'));
  const msgId = String(target.msgId || '').trim();
  if (msgId) {
    const byId = messages.find((message) => String(message.dataset?.msgId || '') === msgId);
    if (byId) return byId;
  }
  const msgIndex = Number(target.msgIndex);
  if (Number.isSafeInteger(msgIndex) && msgIndex >= 0) {
    const byIndex = messages.find((message) => Number(message.dataset?.msgIndex) === msgIndex);
    if (byIndex) return byIndex;
  }
  const targetTs = _msTs(target.time);
  if (!targetTs) return null;
  const role = target.role === 'user' || target.role === 'assistant' ? target.role : '';
  return messages.find((message) => (
    Number(message.dataset?.ts || 0) === targetTs
    && (!role || message.classList?.contains(role))
  )) || null;
}

function _flashConversationHistorySearchTarget(target) {
  if (!target) return;
  const container = target.closest?.('.chat-history') || target.parentElement;
  if (container) {
    // `.chat-history` has CSS smooth scrolling for ordinary navigation. A
    // search hit is an exact address, so assign scrollTop directly and mark
    // the resulting event as programmatic. Besides making the jump instant,
    // this prevents the top-of-page auto-loader from interpreting the jump as
    // user intent and walking through earlier pages one by one.
    const previousBehavior = container.style?.scrollBehavior || '';
    if (container.style) container.style.scrollBehavior = 'auto';
    _markProgrammaticStickyScroll(container);
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const centeredTop = Number(container.scrollTop || 0)
      + targetRect.top - containerRect.top
      - (Number(container.clientHeight || 0) - targetRect.height) / 2;
    container.scrollTop = Math.max(0, centeredTop);
    container._stickyEnabled = false;
    container._stickyUserPaused = true;
    requestAnimationFrame(() => {
      if (container.style) container.style.scrollBehavior = previousBehavior;
    });
  }
  target.classList.add('search-flash');
  setTimeout(() => target.classList.remove('search-flash'), 1600);
}

function _revealConversationHistorySearchTarget(cid, target = {}) {
  if (!cid || cid !== currentCid) return false;
  const container = document.getElementById('chat-history');
  if (!container) return false;
  const message = _findConversationHistorySearchTarget(container, target);
  if (!message) return false;
  _flashConversationHistorySearchTarget(message);
  return true;
}

function focusConversationAttention(kind, ref, messageId = '') {
  if (!currentCid) return false;
  const targetKind = String(kind || '');
  const targetRef = String(ref || '');
  const fallbackMessageId = String(messageId || '');
  const escapedRef = targetRef ? CSS.escape(targetRef) : '';
  const selectors = {
    wake: escapedRef ? `.chat-wake-request[data-wake-request-id="${escapedRef}"]` : '',
  };
  if (targetKind === 'conflict') {
    const container = document.getElementById('chat-history');
    if (!container) return false;
    _flashConversationHistorySearchTarget(container);
    return true;
  }
  const selector = selectors[targetKind] || '';
  const target = selector ? document.querySelector(selector) : null;
  if (target) {
    _flashConversationHistorySearchTarget(target);
    return true;
  }
  if (fallbackMessageId) {
    return _revealConversationHistorySearchTarget(currentCid, { msgId: fallbackMessageId });
  }
  return false;
}

if (typeof window !== 'undefined') window.focusConversationAttention = focusConversationAttention;


function _collaborationCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function _collaborationClassToken(value) {
  return String(value || '').replace(/[^a-z0-9_-]/gi, '') || 'running';
}


function _collaborationPreviewItems(items) {
  return Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : [];
}

function _renderCollaborationListSection(titleKey, items, formatter) {
  const rows = _collaborationPreviewItems(items);
  if (!rows.length) return '';
  const rendered = rows.map((item) => {
    const text = formatter(item);
    return text ? `<li>${escapeHtml(text)}</li>` : '';
  }).filter(Boolean).join('');
  if (!rendered) return '';
  return `<section class="chat-collaboration-detail-section"><div class="chat-collaboration-detail-title">${escapeHtml(t(titleKey))}</div><ul>${rendered}</ul></section>`;
}

function _renderCollaborationDetails(collaboration) {
  const sections = [
    _renderCollaborationListSection('chat.collaboration.detail.steps', collaboration.steps, (item) => {
      const title = String(item.title || item.type || 'step');
      const status = String(item.status || '-');
      return `${title} (${status})`;
    }),
    _renderCollaborationListSection('chat.collaboration.detail.gates', collaboration.gates, (item) => {
      const name = String(item.name || 'gate');
      const status = String(item.status || '-');
      const reason = String(item.reason || '');
      return reason ? `${name} (${status}) — ${reason}` : `${name} (${status})`;
    }),
    _renderCollaborationListSection('chat.collaboration.detail.facts', collaboration.facts_preview, (item) => String(item.text || '')),
    _renderCollaborationListSection('chat.collaboration.detail.decisions', collaboration.decisions_preview, (item) => {
      const text = String(item.text || '');
      const reason = String(item.reason || '');
      return reason ? `${text} — ${reason}` : text;
    }),
    _renderCollaborationListSection('chat.collaboration.detail.risks', collaboration.risks_preview, (item) => {
      const text = String(item.text || '');
      const severity = String(item.severity || 'medium');
      return text ? `${text} (${severity})` : '';
    }),
    _renderCollaborationListSection('chat.collaboration.detail.open_questions', collaboration.open_questions_preview, (item) => String(item.text || '')),
    _renderCollaborationListSection('chat.collaboration.detail.artifacts', collaboration.artifacts_preview, (item) => {
      const summary = String(item.summary || item.path || item.id || '');
      const type = String(item.type || 'artifact');
      return summary ? `${type}: ${summary}` : '';
    }),
    _renderCollaborationListSection('chat.collaboration.detail.events', collaboration.recent_events, (item) => {
      const type = String(item.type || 'event');
      const summary = String(item.summary || item.step_id || item.gate_id || '');
      return summary ? `${type}: ${summary}` : type;
    }),
  ].filter(Boolean).join('');
  if (!sections) return '';
  return `<details class="chat-collaboration-details"><summary>${escapeHtml(t('chat.collaboration.details'))}</summary>${sections}</details>`;
}

function _renderCollaborationStatusHtml(collaboration) {
  if (!collaboration || typeof collaboration !== 'object') return '';
  const objective = String(collaboration.objective || '').trim();
  const status = String(collaboration.status || '').trim() || 'running';
  const statusClass = _collaborationClassToken(status);
  const phase = String(collaboration.phase || '').trim() || '-';
  const steps = Array.isArray(collaboration.steps) ? collaboration.steps : [];
  const completed = steps.filter((step) => step && step.status === 'completed').length;
  const running = steps.filter((step) => step && step.status === 'running').length;
  const failed = steps.filter((step) => step && step.status === 'failed').length;
  const counts = [
    t('chat.collaboration.counts.facts', { count: _collaborationCount(collaboration.facts_count) }),
    t('chat.collaboration.counts.decisions', { count: _collaborationCount(collaboration.decisions_count) }),
    t('chat.collaboration.counts.risks', { count: _collaborationCount(collaboration.risks_count) }),
    t('chat.collaboration.counts.open_questions', { count: _collaborationCount(collaboration.open_questions_count) }),
    t('chat.collaboration.counts.artifacts', { count: _collaborationCount(collaboration.artifacts_count) }),
  ].join(' · ');
  const latestStep = steps.length ? steps[steps.length - 1] : null;
  const detailsHtml = _renderCollaborationDetails(collaboration);
  const blockingGate = collaboration.blocking_gate && typeof collaboration.blocking_gate === 'object'
    ? collaboration.blocking_gate
    : null;
  const gateActions = blockingGate && blockingGate.id && !blockingGate.review_decision
    ? `<div class="chat-collaboration-gate-actions"><span>${escapeHtml(t('chat.collaboration.gate_blocked', { name: String(blockingGate.name || 'gate') }))}</span>${uiButton({ label: t('chat.collaboration.gate.approve'), role: 'primary', size: 'sm', attrs: { 'data-collaboration-gate-review': 'approve' } })}${uiButton({ label: t('chat.collaboration.gate.reject'), size: 'sm', attrs: { 'data-collaboration-gate-review': 'reject' } })}</div>`
    : '';
  const latestLabel = latestStep
    ? t('chat.collaboration.latest_step', {
      title: String(latestStep.title || latestStep.type || '-'),
      status: String(latestStep.status || '-'),
    })
    : t('chat.collaboration.no_steps');
  return `
    <div class="chat-collaboration-status-head">
      <div class="chat-collaboration-status-title">${escapeHtml(t('chat.collaboration.title'))}</div>
      <span class="chat-collaboration-status-chip is-${statusClass}">${escapeHtml(t(`chat.collaboration.status.${status}`))}</span>
    </div>
    ${objective ? `<div class="chat-collaboration-status-objective">${escapeHtml(objective)}</div>` : ''}
    <div class="chat-collaboration-status-meta">
      <span>${escapeHtml(t('chat.collaboration.phase', { phase }))}</span>
      <span>${escapeHtml(t('chat.collaboration.steps', { completed, running, failed, total: steps.length }))}</span>
    </div>
    <div class="chat-collaboration-status-counts">${escapeHtml(counts)}</div>
    <div class="chat-collaboration-status-latest">${escapeHtml(latestLabel)}</div>
    ${gateActions}
    ${detailsHtml}
  `;
}


async function _resolveCollaborationGate(card, collaboration, decision) {
  const gate = collaboration && collaboration.blocking_gate;
  const cid = currentCid;
  if (!card || !gate?.id || !cid || card.dataset.busy === '1') return;
  card.dataset.busy = '1';
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/collaboration/gates/${encodeURIComponent(gate.id)}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }),
    });
    const data = await res.json();
    if (!data?.ok) throw new Error(data?.error || 'collaboration gate review failed');
    _mountCollaborationStatusCard(document.getElementById('chat-history'), data.collaboration || null);
  } catch (err) {
    card.dataset.busy = '';
    _convLog.warn('collaboration gate review failed', (err && err.message) || String(err));
    try { await uiAlert(t('chat.collaboration.gate.review_failed')); } catch (_) {}
  }
}

function _mountCollaborationStatusCard(container, collaboration) {
  _latestCollaborationSnapshot = collaboration || null;
  if (!container || !container.querySelector) return;
  const card = container.querySelector('.chat-collaboration-status');
  if (card && card.parentElement) card.parentElement.removeChild(card);
}


if (typeof window !== 'undefined') {
  window.addEventListener('i18n-change', () => {
    const container = document.getElementById('chat-history');
    if (container && container.querySelector && container.querySelector('.chat-collaboration-status')) {
      _mountCollaborationStatusCard(container, _latestCollaborationSnapshot);
    }
  });
}

function _ensureCreateAgentInlineObserver() {
  if (_createAgentInlineObserver) return;
  const target = document.getElementById('chat-history');
  if (!target) return;
  _createAgentInlineObserver = new MutationObserver(_ensureConvCreateAgentInline);
  _createAgentInlineObserver.observe(target, { childList: true });
  _ensureConvCreateAgentInline();
}

// Welcome generation in flight, per cid. A history reload can re-enter
// `_showImportedConversationWelcome` before the first call clears
// `needs_welcome` (the clear happens when the commander reply is appended);
// without this guard the welcome reply would be appended twice.
const _welcomeInFlight = new Set();

/**
 * 打开导入会话时生成接续欢迎（真实消息流）：
 *  1) 校验 needs_welcome（后端不写入任何伪造的 user turn）；
 *  2) 后台生成 commander 三段式回复，期间显示轻量占位气泡。
 * 回复落盘时一并清除 needs_welcome（handoffWelcomeReply 是原子提交点）；
 * 若中途失败，标记仍在，下次打开会重试，不会留下空会话。
 */
async function _showImportedConversationWelcome(cid) {
  if (!window.cogseed?.invoke) return;
  if (!cid || _welcomeInFlight.has(cid)) return;
  _welcomeInFlight.add(cid);
  try {
    const result = await window.cogseed.invoke('chats.beginWelcome', { conversationId: cid });
    if (!result?.ok) return;
    if (cid !== currentCid) return;
    const placeholder = _appendWelcomeThinkingPlaceholder(cid);
    try {
      const reply = await window.cogseed.invoke('chats.handoffWelcomeReply', { conversationId: cid });
      if (reply?.ok && cid === currentCid) {
        await loadConversationHistory(cid, { preserveScroll: false });
      }
    } finally {
      if (placeholder && placeholder.parentElement) placeholder.remove();
    }
  } catch (err) {
    _convLog.error('welcome begin failed', { cid, error: err });
  } finally {
    _welcomeInFlight.delete(cid);
  }
}

/** 轻量占位气泡：commander 回复生成中（LLM 可能需要几秒），先告知用户在整理。 */
function _appendWelcomeThinkingPlaceholder(cid) {
  // #chat-history is shared by every conversation: never append a welcome
  // placeholder for a conversation that is not on screen.
  if (typeof currentCid !== 'undefined' && cid && cid !== currentCid) return null;
  const history = document.getElementById('chat-history');
  if (!history) return null;
  const el = document.createElement('div');
  el.className = 'chat-msg welcome-thinking';
  el.dataset.cid = cid;
  el.innerHTML = `<div class="chat-bubble"><div class="markdown-body">${escapeHtml(t('chat.welcome_thinking', 'Commander 正在整理接续信息…'))}</div></div>`;
  history.appendChild(el);
  history.scrollTop = history.scrollHeight;
  return el;
}

async function loadConversationHistory(cid, opts = {}) {
  const runtimeRead = _captureConversationRuntimeRead(cid);
  _conversationHistoryReads.set(cid, runtimeRead);
  const perfStartedAt = performance.now();
  const container = document.getElementById('chat-history');
  // The composer is shared across conversations. Drop approval cards owned by
  // the previous cid before the new transcript starts loading.
  _wakeRequestHost(cid, { create: false });
  _cancelActiveUserMessageEdit({ focus: false });
  const preserveScroll = opts && opts.preserveScroll === true;
  const scrollSnapshot = preserveScroll ? _captureHistoryReloadScroll(container) : null;
  container.classList.remove('has-scroll-offset');
  if (!preserveScroll) {
    container.innerHTML = `<div class="empty">${escapeHtml(t('chat.loading'))}</div>`;
  }
  _ensureCreateAgentInlineObserver();
  try {
    // Start the independent IPC requests first. Agent names are still ready
    // before transcript rendering, but a cold summary-cache fill no longer
    // serializes ahead of the history round trip.
    const historyStartedAt = performance.now();
    const historyPromise = apiFetch(_historyRequestUrl(
      cid,
      null,
      HISTORY_PAGE_SIZE,
      Number(opts.searchTarget?.msgIndex),
    ));
    const membersStartedAt = performance.now();
    const membersPromise = _refreshGroupMembers(cid).then((actors) => {
      _convLog.info('conversation detail members ready', {
        cid,
        ms: Math.round(performance.now() - membersStartedAt),
        count: Array.isArray(actors) ? actors.length : 0,
      });
      return actors;
    }).catch((err) => {
      _convLog.warn('conversation detail members refresh failed', err);
      return [];
    });
    // Warm `_agentsCache` if a chat-first session never visited the agents
    // tab — `_buildMentionRe` / `_groupActorLabel` both read it for current
    // names. Without this, a user who lands straight in a conversation gets
    // multi-word `@<name>` highlighting truncated to the first whitespace.
    const agentsStartedAt = performance.now();
    if (typeof loadAgents === 'function'
        && typeof _agentsCache !== 'undefined' && !_agentsCache) {
      try {
        await loadAgents(false, { summary: true });
        if (cid === currentCid && typeof _personalBotPane !== 'undefined' && _personalBotPane.cid === cid
            && typeof _pbRenderPane === 'function') _pbRenderPane();
      } catch (_) { /* non-fatal */ }
    }
    const agentsReadyMs = Math.round(performance.now() - agentsStartedAt);
    // Member avatars and deleted-Agent fallback names are secondary detail.
    // Start their refresh with history, but do not make the 10-row transcript
    // wait for member-file reads and per-Agent enrichment. The startup Agent
    // summary covers normal labels; completion repaints header/placeholders.
    const res = await historyPromise;
    const historyResponseMs = Math.round(performance.now() - historyStartedAt);
    const parseStartedAt = performance.now();
    const data = await res.json();
    const jsonParseMs = Math.round(performance.now() - parseStartedAt);
    if (_isConversationMissingResponse(data)) {
      await _recoverMissingConversation(cid, 'history');
      return;
    }
    if (!data.ok) throw new Error(data.error || 'load failed');
    if (cid !== currentCid || _conversationHistoryReads.get(cid) !== runtimeRead
        || (typeof currentUserId === 'undefined' ? '' : currentUserId) !== runtimeRead.userId
        || !_slowSwitchEventScopeCurrent(runtimeRead.slowSwitchScope)) return;
    const convMeta = data.conversation || {};
    // Auto-task time-adjust suggestion: check if this conversation was created
    // by a daily auto-task and the user opens it at a different time.
    if (convMeta.origin_auto_task_id && typeof checkAndSuggestAutoTaskTimeAdjustment === 'function') {
      checkAndSuggestAutoTaskTimeAdjustment(cid, convMeta.origin_auto_task_id);
    }
    _serverFloorByCid.set(cid, typeof convMeta.active_recipient === 'string' ? convMeta.active_recipient : '');
    // History reload: drop per-actor placeholder map entries — the
    // `container.innerHTML=''` below detaches every placeholder DOM node.
    // Exception: LIVE placeholders of THIS conversation (turn still running
    // server-side) STAY in the map. The send-stream/observer closures keep
    // pointing at those exact nodes, and recovery ticks call
    // _ensureActorPlaceholder during this async reload — removing the entry
    // (even temporarily, to re-admit it later) opens a window in which those
    // ticks mint a duplicate bubble while the original node's closure
    // re-attaches it: the "two cards after switching conversations twice"
    // symptom. Stale entries (turn finished while away) are swept right
    // after the active-turn metadata is parsed below.
    for (const [k, ph] of Array.from(_groupPlaceholders.entries())) {
      if (!k.startsWith(`${cid}:`)) continue;
      if (!ph || ph.dataset.finalized === '1' || !ph.dataset.fromActor) _groupPlaceholders.delete(k);
    }
    // Drop internal plan-step dispatch messages (commander → agent
    // hand-off) AND redundant routing-only commander tails (the "second
    // commander bubble" — read agent.json + hand_off_to, no prose). The user
    // already saw the narration seg bubble; surfacing these adds noise. The
    // agent's visibility slice still carries dispatches so the agent has the
    // dispatch text in its own context.
    const renderStartedAt = performance.now();
    // 教学回执已并入保存回执（2026-09-28 四病整改 7.0 修7）：历史消息不再
    // 补拉教学信号对账撤销态——教学卡已删，新教学走 cognition_save_receipts
    // （taught-pending-review），旧消息上的 teaching_receipts 只作数据留存、
    // 不再渲染。
    const rawHistory = Array.isArray(data.history) ? data.history : [];
    const responseIndexes = Array.isArray(data.history_indexes) ? data.history_indexes : [];
    const responsePageStart = Number(data.page_start);
    const indexedHistory = rawHistory.map((gm, offset) => {
      if (!gm || typeof gm !== 'object') return gm;
      const explicitIndex = Number(responseIndexes[offset]);
      const fallbackIndex = Number.isSafeInteger(responsePageStart) && responsePageStart >= 0
        ? responsePageStart + offset
        : Number.NaN;
      const sourceIndex = Number.isSafeInteger(explicitIndex) && explicitIndex >= 0
        ? explicitIndex
        : fallbackIndex;
      return Number.isSafeInteger(sourceIndex) && sourceIndex >= 0
        ? { ...gm, _history_index: sourceIndex }
        : gm;
    });
    window.composerDraftState?.bindMessage('conversation',[...indexedHistory].reverse().find(m=>m.form&&(!m.form.submitted||m.form.continuation_pending))||null);
    const visibleGroupHistory = _collapseSupersededInterruptionRecords(
      indexedHistory.filter(_isVisibleGroupHistoryRecord),
    );
    const history = visibleGroupHistory
      .map(_groupMsgToLegacy)
      // Defensive sort by ts: jsonl is append-ordered (already chronological),
      // but stable-sort guards against any future writer that lands a message
      // out of order so loadConversationHistory matches `_insertByTimestamp`.
      .sort((a, b) => _msTs(a && a.time) - _msTs(b && b.time));
    if (!history.length) {
      container.innerHTML = `<div class="empty" data-chat-empty>${escapeHtml(t('chat.empty'))}</div>`;
    } else {
      container.innerHTML = '';
      // 兼容旧导入会话（seed 未带 imported_seed 标记）：若会话是 imported 且
      // 第一条是 commander 的上下文占位（有 model_text），前端按 seed 隐藏。
      if (convMeta.imported === true && history.length && history[0]
        && history[0].role === 'assistant' && history[0]._from === 'commander'
        && history[0].model_text) {
        history[0].imported_seed = true;
      }
      // The history array is already time-sorted above. Stage it off-DOM and
      // bypass the live-event dedupe/sorted-insertion work: doing either for
      // every persisted row turns even a small paged cold open into repeated DOM
      // tree scans. Live messages and recovery paths still use the guarded
      // incremental insertion path below.
      const historyFragment = document.createDocumentFragment();
      // 单条消息渲染失败只丢该条并记日志——一条坏消息不能把整个会话
      // 炸成"加载失败"（2026-09-11 codex 会话 usage 缺失事故的教训）。
      let renderFailures = 0;
      history.forEach((msg) => {
        try {
          appendChatMessage(msg, false, {
            cid,
            // Only stamp authoritative source indexes returned by an anchored
            // history read. A normal latest-page row has no global index; using
            // its local 0..9 offset would let a later search falsely match it.
            msgIndex: Number.isSafeInteger(msg?._history_index) ? msg._history_index : undefined,
            container: historyFragment,
            historyHydration: true,
          });
        } catch (err) {
          renderFailures += 1;
          _convLog.warn('history message render failed, skipping', {
            cid,
            msg_id: msg && msg._msg_id,
            error: err && err.message,
          });
        }
      });
      if (renderFailures > 0) {
        _convLog.warn('history render skipped broken messages', { cid, count: renderFailures });
      }
      container.appendChild(historyFragment);
    }
    // 历史重载汇合点（空/非空分支都经过）：fragment 离屏装载期间
    // appendChatMessage 里的刷新查不到已挂载消息，插入完成后统一刷一次
    // 会话统计行（Task 8）。统计/协作卡属聚合侧功能：失败降级隐藏，不拖垮历史加载。
    try {
      _refreshSessionStats();
      _mountCollaborationStatusCard(container, convMeta.collaboration || null);
    } catch (err) {
      _convLog.warn('session stats/collaboration card refresh failed, hiding', {
        cid,
        error: err && err.message,
      });
    }
    _setLoadEarlierHistory(container, cid, data.next_cursor);
    const searchTargetRevealed = opts.searchTarget
      ? _revealConversationHistorySearchTarget(cid, opts.searchTarget)
      : false;
    const renderMs = Math.round(performance.now() - renderStartedAt);
    _convLog.info('conversation detail first paint', {
      cid,
      total_ms: Math.round(performance.now() - perfStartedAt),
      agents_ms: agentsReadyMs,
      history_response_ms: historyResponseMs,
      json_ms: jsonParseMs,
      render_ms: renderMs,
      rows: history.length,
    });
    await _evaluateAutoRecipient(cid);
    // Detect unanswered user message (e.g. after page refresh while server was processing).
    // Only show the "thinking…" bubble while the authoritative runtime still
    // reports active work. Elapsed time is display-only and cannot end a task.
    const lastMsg = history[history.length - 1];
    // Cache the conv-bound agent's enabled state so _updateConvSendUI can
    // grey out the input without a second IPC round trip. Backend stamps
    // `agent_enabled` on the conversation payload (true when no agent_id).
    convAgentEnabledByCid.set(cid, convMeta.agent_enabled !== false);
    _renderConvDisabledBanner(cid);
    _renderPermissionModeSelect(convMeta);
    // A newer live event invalidates only the runtime metadata, not the history
    // body. Otherwise switching back during a run can stay stuck on loading.
    const historyRuntime = _conversationRuntimeReadIsCurrent(cid, runtimeRead) ? convMeta : {};
    const wasPendingBeforeHistoryRecovery = isConvPending(cid);
    const hasLiveController = !!pendingConvs.get(cid)?.controller && _convChatCtrls.has(cid);
    if (!hasLiveController && _applyConversationRuntimeSnapshot(cid, historyRuntime, runtimeRead.slowSwitchScope)
        && !_conversationRuntimeIsActive(historyRuntime)) {
      _stopRuntimeActorRecovery(cid);
      _stopGroupEventObserver(cid);
      pendingConvs.delete(cid);
      stopPolling(cid);
      _updateConvSidebarBadge(cid);
      if (cid === currentCid) _updateConvSendUI(cid);
    }
    const processingActive = _conversationRuntimeIsActive(historyRuntime);
    const inFlightActors = Array.isArray(historyRuntime.in_flight)
      ? historyRuntime.in_flight.filter(Boolean).map(String)
      : [];
    const hasActiveTurnsField = Array.isArray(historyRuntime.active_turns);
    const activeTurns = _normaliseActiveTurns(historyRuntime.active_turns);
    // Sweep live placeholders whose turn finished while the user was away:
    // their final message is part of the history rendered above, so keeping
    // the entry would let a later annex revive it into a duplicate bubble.
    if (processingActive || Array.isArray(historyRuntime.active_turns) || Array.isArray(historyRuntime.in_flight)) {
      const runningActorIds = new Set(
        (hasActiveTurnsField ? activeTurns.map((t) => String(t.actor)) : inFlightActors).filter(Boolean),
      );
      for (const [k, ph] of Array.from(_groupPlaceholders.entries())) {
        if (!k.startsWith(`${cid}:`)) continue;
        if (ph && ph.dataset.finalized !== '1' && ph.dataset.fromActor
            && runningActorIds.size > 0 && !runningActorIds.has(String(ph.dataset.fromActor))) {
          _groupPlaceholders.delete(k);
        }
      }
    }
    if (processingActive && !wasPendingBeforeHistoryRecovery) {
      setGroupConversationBusy(cid, true);
      _updateConvSidebarBadge(cid, true);
      startPolling(cid);
      if (cid === currentCid) _updateConvSendUI(cid);
    }
    const shouldRecoverRunningUi = !wasPendingBeforeHistoryRecovery
      && processingActive
      && (lastMsg?.role === 'user'
        || inFlightActors.length > 0
        || activeTurns.length > 0
        || historyRuntime.backend_active === true);
    if (shouldRecoverRunningUi) {
      pollMsgCounts.set(cid, String(lastMsg?._msg_id || ''));
      const loadingEl = _createStreamingAssistantMessage(container, { hiddenUntilActor: true });
      pendingConvs.set(cid, {
        loadingEl,
        needsIndicator: false,
        startedAtMs: Math.max(0, new Date(historyRuntime.processing_since).getTime() || 0),
        slowSwitchScope: runtimeRead.slowSwitchScope,
      });
      _checkConversationStopOwner(cid);
      if (hasActiveTurnsField) {
        for (const turn of activeTurns) {
          _ensureActorPlaceholder(cid, turn.actor, loadingEl, turn.turn_id, turn.msg_id, turn.started_at_ms);
        }
      } else {
        for (const actorId of inFlightActors) {
          _ensureActorPlaceholder(cid, actorId, loadingEl);
        }
      }
      // Opening/reloading into an already-running plan still needs the
      // group event stream; runtime polling can recover placeholders, but
      // it cannot replay live text deltas.
      _observeConversationRunFromPlanAction(cid, { attachExisting: true, source: 'load_history_running', slowSwitchScope: runtimeRead.slowSwitchScope });
      _startRuntimeActorRecovery(cid);
      _updateConvSendUI(cid);
    } else if (isConvPending(cid)) {
      // User navigated away and back during an in-flight request. The stream
      // reader loop in createChatController.send() holds the original msgEl
      // in closure and keeps dispatching deltas/final to that *specific* node
      // — so we must re-attach the original node, not mint a fresh bubble.
      // Minting a new one here (as before) stranded the stream: events kept
      // landing on the orphaned node and the new bubble stayed at "thinking…"
      // until stream end / polling rescue.
      let state = pendingConvs.get(cid);
      if (!state) {
        state = { loadingEl: null, needsIndicator: false, controller: null, aborted: false, slowSwitchScope: runtimeRead.slowSwitchScope };
        pendingConvs.set(cid, state);
        _checkConversationStopOwner(cid);
      }
      pollMsgCounts.set(cid, String(lastMsg?._msg_id || ''));
      if (state.loadingEl) {
        const emptyEl = container.querySelector('.empty');
        if (emptyEl) emptyEl.remove();
        _appendBeforeSpacer(container, state.loadingEl);
        // Re-attaching a node that was detached by the conversation switch:
        // its activity ticker self-cleaned on detach — re-arm it or the
        // elapsed clock stays frozen at the switch-away snapshot.
        _streamingEnsureActivityTimer(state.loadingEl);
      } else {
        const loadingEl = _createStreamingAssistantMessage(container, { hiddenUntilActor: true });
        state.loadingEl = loadingEl;
      }
      if (hasActiveTurnsField) {
        for (const turn of activeTurns) {
          _ensureActorPlaceholder(cid, turn.actor, state.loadingEl, turn.turn_id, turn.msg_id, turn.started_at_ms);
        }
      } else {
        for (const actorId of inFlightActors) {
          _ensureActorPlaceholder(cid, actorId, state.loadingEl);
        }
      }
      if (!state.controller) {
        // Same recovery path for a detached pending state: reconnect to the
        // live group event stream so the bubble streams instead of waiting
        // for the final history reconcile.
        _observeConversationRunFromPlanAction(cid, { attachExisting: true, source: 'load_history_pending', slowSwitchScope: runtimeRead.slowSwitchScope });
        _startRuntimeActorRecovery(cid);
      }
      state.needsIndicator = false;
      startPolling(cid); // ensure polling is running as backup
    }

    _replayBufferedGroupEvents(cid);
    void _hydratePendingWakeRequests(cid);

    _mountConversationResultCard(cid);

    // Check if this is an imported conversation that needs a welcome message
    if (convMeta.needs_welcome === true) {
      _showImportedConversationWelcome(cid).catch((err) => {
        _convLog.warn('failed to show welcome panel', { cid, error: err });
      });
    }

    // Re-add the inline "create agent" entry BEFORE scrolling so it's part of
    // scrollHeight when we jump to the bottom — otherwise the MutationObserver
    // adds it post-scroll and it ends up below the visible area.
    _ensureConvCreateAgentInline();
    if (cid !== currentCid) return;
    if (preserveScroll) _restoreHistoryReloadScroll(container, scrollSnapshot);
    else if (!searchTargetRevealed) _scrollToBottomNoAnim(container);
    if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid);
    if (cid === currentCid && !isConvPending(cid) && (messageQueues.get(cid) || []).length) {
      // Fire-and-forget: _dispatchNextQueued is async (ontology_group token
      // expansion needs an IPC round-trip); this call site never awaited it.
      Promise.resolve(_dispatchNextQueued(cid)).catch(() => {});
    }
    void membersPromise;
  } catch (e) {
    if (!preserveScroll) {
      container.innerHTML = `<div class="empty">${escapeHtml(t('chat.load_failed', { msg: e.message || '' }))}</div>`;
    }
    // 加载失败时消息区只剩占位——统计行随之隐藏，避免残留上个会话的数据
    // （Task 8）。preserveScroll 的部分重载保留现有消息，刷新结果不变。
    _refreshSessionStats();
    if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid);
  }
}

function _messageRecordHasMountedSidecars(gm, el, opts = {}) {
  if (!gm || !el) return true;
  if (gm.form && !el.querySelector('.chat-input-form')) return false;
  if (opts.checkMutableState !== false
      && gm.form?.submitted
      && !el.querySelector('.chat-input-form.is-submitted')) return false;
  if (opts.checkMutableState !== false && gm.form?.submitted
      && (gm.form.continuation_pending === true)
        !== (el.querySelector('.chat-input-form')?.dataset.formContinuationPending === '1')) return false;
  if (gm.plan_announcement && !el.querySelector('.chat-plan-announce')) return false;
  if (Array.isArray(gm.references) && gm.references.length && !el.querySelector('.chat-reference-bundle')) return false;
  if (Array.isArray(gm.space_asset_refs) && gm.space_asset_refs.length && !el.querySelector('.chat-space-asset-refs')) return false;
  if (Array.isArray(gm.produced) && gm.produced.length && !el.querySelector('.chat-msg-produced')) return false;
  if ((_normalizeCreatedAgents(gm) || _normalizeCreatedSkills(gm)) && !el.querySelector('.chat-msg-created-agent-chip')) return false;
  if (Array.isArray(gm.artifacts) && gm.artifacts.length && !el.querySelector('.chat-artifact-host')) return false;
  if (Array.isArray(gm.cognition_save_receipts) && gm.cognition_save_receipts.length && !el.querySelector('.chat-cognition-save-receipts')) return false;
  if (Array.isArray(gm.marketplace_requests) && gm.marketplace_requests.length && !el.querySelector('.chat-marketplace-request')) return false;
  if (gm.kstar_review_card && !el.querySelector('.chat-kstar-result-review')) return false;
  // 合并卡（拍板项 #8）挂载标记：投影补全后 host 带 data-projection-id。
  if (gm.recall_projection_card && !el.querySelector('.chat-recall-citations[data-projection-id]')) return false;
  // conv-core：过程显示已由 chat-stream 面板（.cs-flow）接管，老 details
  // 折叠卡（.stream-process）退役。两者任一在挂即算已挂载——只认老卡会让
  // 带过程的消息永远判"缺挂件"，触发 loadConversationHistory 全量重载循环，
  // 历史消息的过程面板在循环中被反复清除（真机踩坑 2026-09-08：历史回复
  // 的「已完成」徽章全部丢失，仅最新一条幸存）。
  const _hasProcessSidecar = Array.isArray(gm?.process) && gm.process.length
    ? !!(el.querySelector('.stream-process') || el.querySelector('.cs-flow'))
    : true;
  if (_processItemsHaveRenderableLine(gm.process) && !_hasProcessSidecar) return false;
  return true;
}

function _processItemsHaveRenderableLine(items) {
  if (!Array.isArray(items) || !items.length) return false;
  return items.some((item) => {
    if (!item || typeof item !== 'object') return false;
    if (item.type === 'progress') return !!String(item.text || '').trim();
    if (item.type === 'event') return !!_formatEventLine(item.event);
    return false;
  });
}

function _scheduleHistoryReconcileAfterStream(cid, opts = {}) {
  if (!cid) return;
  setTimeout(async () => {
    if (cid !== currentCid || (!opts.force && isConvPending(cid))) return;
    const container = document.getElementById('chat-history');
    if (!container) return;
    try {
      const res = await apiFetch(_historyRequestUrl(cid));
      const data = await res.json();
      if (!data.ok || !Array.isArray(data.history)) return;
      const visible = _collapseSupersededInterruptionRecords(
        data.history.filter(_isVisibleGroupHistoryRecord),
      );
      // Pending confirmations are mutable even when newer mounted rows put
      // them outside the normal last-eight sidecar probe. Reconcile only
      // these existing widgets against this authorized history page; retain
      // message DOM, disclosure state and scroll instead of reloading chat.
      if (cid !== currentCid) return;
      const pendingForms = new Map(Array.from(container.querySelectorAll(
        '.chat-input-form[data-form-continuation-pending="1"]',
      )).map(host => [host.closest('.chat-message')?.dataset.msgId, host]));
      for (const gm of visible) {
        const host = gm?.id && pendingForms.get(String(gm.id));
        if (!host || !gm.form?.submitted || gm.form.continuation_pending === true) continue;
        const messageEl = host.closest('.chat-message');
        if (!messageEl) continue;
        host.innerHTML = '';
        _mountChatInputForm(host, messageEl, _groupMsgToLegacy(gm), { cid });
      }
      for (const gm of visible.slice(-8)) {
        if (!gm || !gm.id) continue;
        const el = _findRenderedMessageForHistoryRecord(container, gm);
        if (!el || !_messageRecordHasMountedSidecars(gm, el)) {
          loadConversationHistory(cid, { preserveScroll: true });
          return;
        }
      }
    } catch (_) { /* history reconcile is a best-effort UI repair */ }
  }, 80);
}

async function _recoverPolledVisibleMessages(cid, rawMessages) {
  if (!cid || cid !== currentCid || !Array.isArray(rawMessages)) return false;
  const container = document.getElementById('chat-history');
  if (!container) return false;
  let changed = _removeSupersededInterruptionBubbles(container) > 0;
  try { await _refreshGroupMembers(cid); } catch (_) { /* best effort */ }
  const visible = _collapseSupersededInterruptionRecords(
    rawMessages.filter((gm) => _isVisibleGroupHistoryRecord(gm) && gm.from !== 'user'),
  );
  for (const gm of visible) {
    if (!gm.id) continue;
    const existing = _findRenderedMessageForHistoryRecord(container, gm);
    if (existing) {
      if (!_messageRecordHasMountedSidecars(gm, existing, { checkMutableState: false })) {
        loadConversationHistory(cid, { preserveScroll: true });
        return true;
      }
      continue;
    }
    const ph = _consumePlaceholderForHistoryRecord(cid, gm);
    if (ph && ph.parentElement) {
      _finalizeActorPlaceholder(ph, gm, cid, true);
      changed = true;
      continue;
    }
    // An uncorrelated interruption row can be stale while a newer exact turn
    // for the same actor is live (or can itself be a false row from deferred
    // boot maintenance). Do not append a second bubble mid-stream. Once the
    // runtime settles, normal history reconciliation either removes the row as
    // superseded by the final message or renders it when it was genuine.
    if (_shouldDeferInterruptedHistoryRecord(cid, gm)) continue;
    let bubble = null;
    try {
      const legacy = _groupMsgToLegacy(gm);
      bubble = appendChatMessage(legacy, true, { cid, archive: true });
    } catch (err) {
      _convLog.warn('interruption replay render failed, skipping', { cid, msg_id: gm && gm._msg_id, error: err && err.message });
    }
    if (bubble) bubble.dataset.fromActor = String(gm.from || '');
    changed = true;
  }
  if (_removeSupersededInterruptionBubbles(container) > 0) changed = true;
  if (changed) {
    try { if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid); } catch (_) {}
    _scheduleConversationInfoFileRefresh(cid);
  }
  return changed;
}

function _claimPersistedUserMessage(cid, gm) {
  if (!cid || cid !== currentCid || !gm || gm.from !== 'user' || !gm.id) return false;
  const container = document.getElementById('chat-history');
  if (!container) return false;
  const existing = container.querySelector(`.chat-message[data-msg-id="${CSS.escape(String(gm.id))}"]`);
  if (existing) {
    _moveUserBeforeOrphanLivePlaceholder(container, existing);
    return true;
  }

  const pairCandidates = Array.from(
    container.querySelectorAll('.chat-message.user[data-conv-pair]:not([data-msg-id])'),
  );
  const fallbackCandidates = Array.from(
    container.querySelectorAll('.chat-message.user:not([data-msg-id])'),
  );
  const target = pairCandidates[pairCandidates.length - 1]
    || fallbackCandidates[fallbackCandidates.length - 1];
  if (!target) return false;

  _syncRenderedGroupMessageIdentity(target, gm);
  _moveUserBeforeOrphanLivePlaceholder(container, target);
  return true;
}

function _renderOrClaimPersistedUserMessage(cid, gm, opts = {}) {
  if (!cid || cid !== currentCid || !gm || gm.from !== 'user') return false;
  if (_claimPersistedUserMessage(cid, gm)) return true;
  let bubble = null;
  try {
    bubble = appendChatMessage(_groupMsgToLegacy(gm), opts.autoScroll !== false, { cid, archive: true });
  } catch (err) {
    _convLog.warn('persisted user message render failed, skipping', { cid, msg_id: gm && gm._msg_id, error: err && err.message });
    return false;
  }
  if (!bubble) return false;
  bubble.dataset.fromActor = 'user';
  if (gm.id) bubble.dataset.msgId = String(gm.id);
  _syncRenderedGroupMessageIdentity(bubble, gm);
  const container = document.getElementById('chat-history');
  if (container) _moveUserBeforeOrphanLivePlaceholder(container, bubble);
  return true;
}

// Render missing persisted user messages for the open conversation.
async function _renderRelayUserMessagesIfMissing(cid) {
  if (!cid || cid !== currentCid) return;
  const container = document.getElementById('chat-history');
  if (!container) return;
  let data;
  try {
    const res = await apiFetch(_historyRequestUrl(cid));
    data = await res.json();
  } catch (_) { return; }
  if (!data || !data.ok || !Array.isArray(data.history)) return;
  if (cid !== currentCid) return; // user navigated away mid-fetch
  for (const gm of data.history) {
    if (!gm || gm.dispatch || gm.from !== 'user' || !gm.id) continue;
    if (container.querySelector(`.chat-message[data-msg-id="${CSS.escape(String(gm.id))}"]`)) continue;
    _renderOrClaimPersistedUserMessage(cid, gm);
  }
}

// Jump to bottom without smooth animation. Use when opening a conversation —
// the last message should appear immediately, no scrolling effect.
function _scrollToBottomNoAnim(container) {
  if (!container) return;
  const prev = container.style.scrollBehavior;
  container.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(container);
  container.scrollTop = container.scrollHeight;
  // Explicit jump-to-bottom = the user is now pinned to the bottom; arm
  // the sticky-follow flag so subsequent stream content keeps tracking.
  container._stickyUserPaused = false;
  container._stickyEnabled = true;
  _bindStickToBottom(container);
  requestAnimationFrame(() => {
    container.style.scrollBehavior = prev || '';
  });
}

function _olderHistoryPrependTop(previousScrollTop, previousScrollHeight, nextScrollHeight) {
  const addedHeight = Math.max(0, Number(nextScrollHeight || 0) - Number(previousScrollHeight || 0));
  return Math.max(0, Number(previousScrollTop || 0) + addedHeight);
}

function _restoreOlderHistoryPrependScroll(container, previousScrollHeight, previousScrollTop) {
  if (!container) return;
  const prev = container.style.scrollBehavior;
  container.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(container);
  container.scrollTop = _olderHistoryPrependTop(
    previousScrollTop,
    previousScrollHeight,
    container.scrollHeight,
  );
  // Loading older history is explicit upward-reading intent. Do not let the
  // sticky-bottom stream path pull the viewport back to the newest message.
  container._stickyEnabled = false;
  container._stickyUserPaused = true;
  requestAnimationFrame(() => {
    container.style.scrollBehavior = prev || '';
  });
}

function _captureHistoryReloadScroll(container) {
  if (!container) return null;
  const top = Number(container.scrollTop || 0);
  const scrollHeight = Number(container.scrollHeight || 0);
  const clientHeight = Number(container.clientHeight || 0);
  const maxTop = Math.max(0, scrollHeight - clientHeight);
  return {
    top,
    bottom: Math.max(0, maxTop - top),
    nearBottom: _isNearFollowTarget(container),
  };
}

function _historyReloadTopForSnapshot(container, snapshot) {
  if (!container || !snapshot) return 0;
  const maxTop = Math.max(0, Number(container.scrollHeight || 0) - Number(container.clientHeight || 0));
  if (snapshot.nearBottom) {
    return Math.min(maxTop, Math.max(0, maxTop - Number(snapshot.bottom || 0)));
  }
  return Math.min(Math.max(0, Number(snapshot.top || 0)), maxTop);
}

function _restoreHistoryReloadScroll(container, snapshot) {
  if (!container || !snapshot) return;
  const prev = container.style.scrollBehavior;
  container.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(container);
  container.scrollTop = _historyReloadTopForSnapshot(container, snapshot);
  container._stickyEnabled = _isNearFollowTarget(container);
  container._stickyUserPaused = !container._stickyEnabled;
  _bindStickToBottom(container);
  requestAnimationFrame(() => {
    _markProgrammaticStickyScroll(container);
    container.scrollTop = _historyReloadTopForSnapshot(container, snapshot);
    container._stickyEnabled = _isNearFollowTarget(container);
    container._stickyUserPaused = !container._stickyEnabled;
    container.style.scrollBehavior = prev || '';
  });
}

// ─── Sticky-bottom auto-scroll ─────────────────────────────────────────────
// Track per-container "is the user pinned to the bottom?" so streaming
// content (process info / token deltas / new bubbles) auto-scrolls down
// only while the user wants to follow. Any mid-stream scroll gesture
// suspends auto-stick; scrolling back to (near) bottom resumes it. Tab-switch
// back re-applies the stick if it was on at the moment of going hidden.
//
// Why a threshold (32 px) instead of strict equality: programmatic scrolls
// (`scrollTop = scrollHeight`) and Chromium's sub-pixel rounding leave a
// 1–2 px gap that would otherwise toggle the flag off on the first scroll
// event. 32 px is comfortable for the user too — being "almost at bottom"
// counts as following.
const STICKY_BOTTOM_THRESHOLD = 32;
const STICKY_PROGRAMMATIC_SCROLL_GRACE_MS = 160;
function _isNearBottom(el, threshold = STICKY_BOTTOM_THRESHOLD) {
  if (!el) return true;
  return (el.scrollHeight - el.scrollTop - el.clientHeight) <= threshold;
}
function _isNearFollowTarget(el, threshold = STICKY_BOTTOM_THRESHOLD) {
  return _isNearBottom(el, threshold);
}
function _markProgrammaticStickyScroll(el, graceMs = STICKY_PROGRAMMATIC_SCROLL_GRACE_MS) {
  if (!el) return;
  el._stickyProgrammaticUntil = Date.now() + graceMs;
}
function _isProgrammaticStickyScroll(el) {
  return !!el && Number(el._stickyProgrammaticUntil || 0) >= Date.now();
}
function _markStickyPausedByUser(el) {
  if (!el) return;
  el._stickyUserPaused = true;
  el._stickyEnabled = false;
}
// The send-time spacer is only a positioning aid: it lets a short outgoing
// message sit near the top before the reply has enough height of its own.
// Keeping that artificial scroll range for the whole run makes a downward
// wheel / trackpad gesture at the pinned edge appear to do nothing. As soon
// as the user expresses any scroll intent, remove the spacer and let the
// browser's real transcript height own scrolling for the rest of the turn.
function _releaseChatScrollPinForUser(el) {
  if (!el || !el._scrollPinActive) return false;
  _setChatScrollOffset(false, el);
  _markStickyPausedByUser(el);
  return true;
}
function _isStickyPausedByUser(el) {
  if (!el || !el._stickyUserPaused) return false;
  if (_isNearFollowTarget(el)) {
    el._stickyUserPaused = false;
    el._stickyEnabled = true;
    return false;
  }
  return true;
}
function _bindStickToBottom(el) {
  if (!el || el._stickyBound) return;
  el._stickyBound = true;
  if (el._stickyEnabled === undefined) el._stickyEnabled = true;
  el.addEventListener('wheel', (ev) => {
    const dy = Number(ev?.deltaY || 0);
    const releasedPin = dy !== 0 && _releaseChatScrollPinForUser(el);
    if (releasedPin || dy < 0 || (dy !== 0 && !_isNearFollowTarget(el))) {
      _markStickyPausedByUser(el);
    }
  }, { passive: true });
  el.addEventListener('touchmove', () => {
    const releasedPin = _releaseChatScrollPinForUser(el);
    if (releasedPin || !_isNearFollowTarget(el)) _markStickyPausedByUser(el);
  }, { passive: true });
  el.addEventListener('scroll', () => {
    const nearBottom = _isNearFollowTarget(el);
    if (nearBottom) {
      el._stickyUserPaused = false;
      el._stickyEnabled = true;
      return;
    }
    if (!_isProgrammaticStickyScroll(el)) el._stickyUserPaused = true;
    el._stickyEnabled = nearBottom;
  }, { passive: true });
}

// Scroll the container to the bottom, but only if the user hasn't scrolled
// up. Safe to call after every DOM mutation that adds height — the no-op
// branch (sticky off) lets the user keep reading process info undisturbed.
//
// `scroll-behavior: smooth` is set on every chat history surface so the
// scrollbar drag / search-jump feels animated. Honouring that on a stream
// hot path queues overlapping ~300 ms animated scrolls per delta and the
// view visibly shakes; force `auto` for this programmatic stick so each
// call lands instantly without fighting the previous animation.
function _stickBottomIfPinned(el) {
  if (!el) return;
  if (el._scrollPinActive) {
    return;
  }
  if (el._stickyEnabled === false) return;
  if (_isStickyPausedByUser(el)) return;
  const prev = el.style.scrollBehavior;
  el.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(el);
  el.scrollTop = el.scrollHeight;
  if (prev) el.style.scrollBehavior = prev;
  else el.style.removeProperty('scroll-behavior');
}
// Convenience for stream handlers that hold a `msg` element. The container
// is whatever element the bubble lives in (chat-history for the main conv,
// or a skill/agent edit chat's messages box) — same generic stickiness
// applies to all of them.
function _stickBottomFromMsg(msg) {
  if (!msg) return;
  _stickBottomIfPinned(msg.parentElement);
}

if (typeof document !== 'undefined') {
  document.addEventListener('chat-image-settled', (event) => {
    const msg = event.target?.closest?.('.chat-message');
    if (msg) _stickBottomFromMsg(msg);
  });
}

function _streamMathSignatureForText(text) {
  const src = String(text || '');
  if (!src || (src.indexOf('$') < 0 && src.indexOf('\\') < 0)) return '';
  const scrubbed = src.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  const formulas = [];
  const collect = (re) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(scrubbed)) !== null) formulas.push(m[0]);
  };
  collect(/\$\$[\s\S]+?\$\$/g);
  collect(/\\\[[\s\S]+?\\\]/g);
  collect(/\\\([\s\S]+?\\\)/g);
  collect(/(^|[^\\$])\$(?!\s|\d)[^\$\n]+?\$(?!\d)/g);
  return formulas.join('\n\x1e\n');
}

const STREAMING_MATH_RENDER_DEFER_MS = 40;

function _streamingMarkdownBodyHtml(display) {
  return `<div class="markdown-body">${_renderMessageMarkdown(display)}</div>`;
}

function _streamingStableMediaKey(kind, src) {
  const normalizedKind = String(kind || '').trim().toLowerCase();
  const normalizedSrc = String(src || '').trim();
  if (!normalizedKind || !normalizedSrc) return '';
  return `${normalizedKind}\x1f${normalizedSrc}`;
}

const _STREAMING_MANAGED_MEDIA_SELECTOR = '.chat-md-img-shell, .chat-md-video-shell, .chat-md-audio-card';

function _streamingStandaloneMediaKind(node) {
  const tag = String(node?.tagName || '').toLowerCase();
  if (tag === 'img') return 'image-node';
  if (tag === 'video') return 'video-node';
  if (tag === 'audio') return 'audio-node';
  return '';
}

function _streamingIsManagedMediaChild(node) {
  return !!(node && typeof node.closest === 'function' && node.closest(_STREAMING_MANAGED_MEDIA_SELECTOR));
}

function _streamingCollectStableMedia(root) {
  const stable = new Map();
  if (!root || typeof root.querySelectorAll !== 'function') return stable;
  const add = (kind, src, node) => {
    const key = _streamingStableMediaKey(kind, src);
    if (!key || !node) return;
    const list = stable.get(key) || [];
    list.push(node);
    stable.set(key, list);
  };
  root.querySelectorAll('.chat-md-img-shell').forEach((shell) => {
    const image = shell && shell.querySelector ? shell.querySelector('img.chat-md-img[src]') : null;
    add('image', image && image.getAttribute ? image.getAttribute('src') : '', shell);
  });
  root.querySelectorAll('.chat-md-video-shell').forEach((shell) => {
    const video = shell && shell.querySelector ? shell.querySelector('video.chat-md-video[src]') : null;
    add('video', video && video.getAttribute ? video.getAttribute('src') : '', shell);
  });
  root.querySelectorAll('.chat-md-audio-card').forEach((card) => {
    const audio = card && card.querySelector ? card.querySelector('audio.chat-md-audio[src]') : null;
    add('audio', audio && audio.getAttribute ? audio.getAttribute('src') : '', card);
  });
  // Dashboard Image nodes and sanitized raw HTML media do not use the
  // markdown media shells above. Preserve them directly so a stream repaint
  // cannot restart image decoding or reset native audio/video playback.
  root.querySelectorAll('img[src], video[src], audio[src]').forEach((media) => {
    if (_streamingIsManagedMediaChild(media)) return;
    const kind = _streamingStandaloneMediaKind(media);
    add(kind, media && media.getAttribute ? media.getAttribute('src') : '', media);
  });
  return stable;
}

function _streamingCopyElementAttributes(target, source) {
  if (!target || !source || !target.attributes || !source.attributes) return;
  const keep = new Set();
  Array.from(source.attributes).forEach((attr) => {
    keep.add(attr.name);
    if (target.getAttribute(attr.name) !== attr.value) target.setAttribute(attr.name, attr.value);
  });
  Array.from(target.attributes).forEach((attr) => {
    if (!keep.has(attr.name)) target.removeAttribute(attr.name);
  });
}

function _streamingSyncStableMediaNode(existing, fresh) {
  if (!existing || !fresh) return existing;
  _streamingCopyElementAttributes(existing, fresh);
  const existingMedia = existing.querySelector
    ? existing.querySelector('video.chat-md-video[src], audio.chat-md-audio[src]')
    : null;
  const freshMedia = fresh.querySelector
    ? fresh.querySelector('video.chat-md-video[src], audio.chat-md-audio[src]')
    : null;
  if (existingMedia && freshMedia) _streamingCopyElementAttributes(existingMedia, freshMedia);

  const existingOpen = existing.querySelector
    ? existing.querySelector('[data-chat-md-video-open="1"]')
    : null;
  const freshOpen = fresh.querySelector
    ? fresh.querySelector('[data-chat-md-video-open="1"]')
    : null;
  if (existingOpen && freshOpen) _streamingCopyElementAttributes(existingOpen, freshOpen);
  else if (!existingOpen && freshOpen && existing.appendChild) existing.appendChild(freshOpen);
  else if (existingOpen && !freshOpen && existingOpen.remove) existingOpen.remove();
  return existing;
}

function _streamingSyncStableImageNode(existing, fresh) {
  if (!existing || !fresh) return existing;
  const existingImage = existing.querySelector
    ? existing.querySelector('img.chat-md-img[src]')
    : null;
  const freshImage = fresh.querySelector
    ? fresh.querySelector('img.chat-md-img[src]')
    : null;
  if (existingImage && freshImage) _streamingCopyElementAttributes(existingImage, freshImage);
  // The existing shell owns the real image request and its settled state.
  // Copying the fresh shell would reset a decoded image back to `is-loading`;
  // because the reused <img> does not load twice, it would then stay hidden.
  return existing;
}

function _streamingRestoreStableMedia(nextRoot, stable) {
  if (!nextRoot || !stable || !stable.size || typeof nextRoot.querySelectorAll !== 'function') return;
  nextRoot.querySelectorAll('.chat-md-img-shell').forEach((freshShell) => {
    const image = freshShell && freshShell.querySelector ? freshShell.querySelector('img.chat-md-img[src]') : null;
    const key = _streamingStableMediaKey('image', image && image.getAttribute ? image.getAttribute('src') : '');
    const reusable = key ? stable.get(key) : null;
    const existing = reusable && reusable.shift ? reusable.shift() : null;
    if (existing && freshShell.replaceWith) freshShell.replaceWith(_streamingSyncStableImageNode(existing, freshShell));
  });
  nextRoot.querySelectorAll('.chat-md-video-shell').forEach((freshShell) => {
    const video = freshShell && freshShell.querySelector ? freshShell.querySelector('video.chat-md-video[src]') : null;
    const key = _streamingStableMediaKey('video', video && video.getAttribute ? video.getAttribute('src') : '');
    const reusable = key ? stable.get(key) : null;
    const existing = reusable && reusable.shift ? reusable.shift() : null;
    if (existing && freshShell.replaceWith) freshShell.replaceWith(_streamingSyncStableMediaNode(existing, freshShell));
  });
  nextRoot.querySelectorAll('.chat-md-audio-card').forEach((freshCard) => {
    const audio = freshCard && freshCard.querySelector ? freshCard.querySelector('audio.chat-md-audio[src]') : null;
    const key = _streamingStableMediaKey('audio', audio && audio.getAttribute ? audio.getAttribute('src') : '');
    const reusable = key ? stable.get(key) : null;
    const existing = reusable && reusable.shift ? reusable.shift() : null;
    if (existing && freshCard.replaceWith) freshCard.replaceWith(_streamingSyncStableMediaNode(existing, freshCard));
  });
  nextRoot.querySelectorAll('img[src], video[src], audio[src]').forEach((freshMedia) => {
    if (_streamingIsManagedMediaChild(freshMedia)) return;
    const kind = _streamingStandaloneMediaKind(freshMedia);
    const src = freshMedia && freshMedia.getAttribute ? freshMedia.getAttribute('src') : '';
    const key = _streamingStableMediaKey(kind, src);
    const reusable = key ? stable.get(key) : null;
    const existing = reusable && reusable.shift ? reusable.shift() : null;
    if (!existing || !freshMedia.replaceWith) return;
    _streamingCopyElementAttributes(existing, freshMedia);
    freshMedia.replaceWith(existing);
  });
}

function _setStreamingFinalHtml(finalEl, html) {
  if (!finalEl) return;
  _replaceStreamingFinalHtml(finalEl, html);
  // Every live paint (deltas, finalize, deferred math) lands here; cached
  // resolutions re-apply synchronously, new file names resolve once per batch.
  if (typeof window !== 'undefined' && typeof window.decorateChatPathCodes === 'function') {
    void window.decorateChatPathCodes(finalEl);
  }
}

function _replaceStreamingFinalHtml(finalEl, html) {
  if (
    typeof document === 'undefined'
    || !document.createElement
    || typeof finalEl.querySelectorAll !== 'function'
    || typeof finalEl.replaceChildren !== 'function'
  ) {
    finalEl.innerHTML = html;
    return;
  }
  const stable = _streamingCollectStableMedia(finalEl);
  if (!stable.size) {
    finalEl.innerHTML = html;
    return;
  }
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  _streamingRestoreStableMedia(tmp, stable);
  finalEl.replaceChildren(...Array.from(tmp.childNodes));
}

function _invalidateStreamingMathPaint(msg) {
  if (!msg) return;
  if (msg._streamMathTimer) {
    clearTimeout(msg._streamMathTimer);
    msg._streamMathTimer = null;
  }
  msg._streamMathLatestPaint = null;
  msg._streamMathPaintToken = (msg._streamMathPaintToken || 0) + 1;
}

function _scheduleStreamingMathPaint(msg) {
  if (!msg || msg._streamMathTimer || msg._streamMathPaintBusy) return;
  msg._streamMathTimer = setTimeout(() => {
    msg._streamMathTimer = null;
    _flushStreamingMathPaint(msg);
  }, STREAMING_MATH_RENDER_DEFER_MS);
}

async function _flushStreamingMathPaint(msg) {
  const job = msg?._streamMathLatestPaint;
  if (!msg || !job || !job.finalEl) return;
  msg._streamMathPaintBusy = true;
  let rendered = job.html;
  try {
    rendered = await typesetMathHtml(job.html);
  } catch (_) {
    rendered = job.html;
  } finally {
    msg._streamMathPaintBusy = false;
  }

  const latest = msg._streamMathLatestPaint;
  if (
    latest
    && latest.token === job.token
    && latest.finalEl === job.finalEl
    && job.finalEl.isConnected !== false
  ) {
    _setStreamingFinalHtml(job.finalEl, rendered);
    msg.dataset.streamPaintedDisplay = job.display;
    msg._streamMathLatestPaint = null;
    if (job.stickBottom) _stickBottomFromMsg(msg);
    return;
  }

  if (msg._streamMathLatestPaint) _scheduleStreamingMathPaint(msg);
}

function _paintStreamingFinalMarkdown(msg, finalEl, display, { stickBottom = false } = {}) {
  if (!msg || !finalEl) return;
  const html = _streamingMarkdownBodyHtml(display);
  const sig = _streamMathSignatureForText(display);
  if (!sig || typeof typesetMathHtml !== 'function') {
    _invalidateStreamingMathPaint(msg);
    _setStreamingFinalHtml(finalEl, html);
    msg.dataset.streamPaintedDisplay = display;
    if (sig && typeof typesetMath === 'function') typesetMath(finalEl);
    if (stickBottom) _stickBottomFromMsg(msg);
    return;
  }

  const token = (msg._streamMathPaintToken || 0) + 1;
  msg._streamMathPaintToken = token;
  msg._streamMathLatestPaint = { token, finalEl, display, html, stickBottom };
  _scheduleStreamingMathPaint(msg);
}

// Tab visibility: while the renderer is hidden, scroll events don't fire
// and stream content piles up below the fold. On return, if the user was
// pinned to the bottom before going hidden, jump to the latest content so
// the conversation tracks live again.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    // Cover every chat history surface (main conv + skill/agent edit chats).
    const ids = ['chat-history', 'skills-chat-messages', 'agents-chat-messages'];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el && el._stickyEnabled !== false) _stickBottomIfPinned(el);
    }
  });
}

// ─── 会话统计行（输入框下方，Task 8）────────────────────────────────────
// 折叠当前会话所有带 metrics 的 assistant 消息：轮数/步数、LLM 总耗时、
// 首 token 平均与速率、缓存命中、上下文占用、token 合计与费用。常驻显示
// （不受消息级 .chat-msg-meta 的 hover 显隐影响）；无带 metrics 的消息整行
// hidden；窗口/单价未知就省略对应段——诚实省略，不编数字。

// 单价复用 dashboard 成本页同一 localStorage key（'dashboard-price-table'，
// 实测结构 { [modelId]: { in: ¥/1M, out: ¥/1M } }，成本页保存时只写 '*'
// 默认条目、无模型名，也无 cacheRead/cacheWrite 单价），不另立存储。
// 结构对不上或没有可用的 '*'/'default' 条目 → 返回 null（不显示费用段）。
function _userPriceForStats() {
  try {
    const raw = JSON.parse(localStorage.getItem('dashboard-price-table') || '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const def = raw['*'] || raw.default;
    if (!def || typeof def !== 'object') return null;
    const pin = Number(def.in);
    const pout = Number(def.out);
    const hasIn = Number.isFinite(pin) && pin > 0;
    const hasOut = Number.isFinite(pout) && pout > 0;
    if (!hasIn && !hasOut) return null;
    // 现场价格表没有缓存单价（成本页同样只按 in/out 折算）→ 按 0 计，
    // 费用是下界估算，费用段的 title 已注明非账单金额。
    return { in: hasIn ? pin : 0, out: hasOut ? pout : 0, cacheRead: 0, cacheWrite: 0 };
  } catch (_) {
    return null;
  }
}

// 当前模型 contextWindow：渲染层没有现成全局，走已有 auth.* IPC（不新造）
// ——auth.listEntries[0] 是默认模型（与 model-chip 同源），auth.listModels
// 的 curated 分支透传 contextWindow；未策展/custom provider 的 fallback
// 分支没有该字段 → null，统计行只显示已用量。结果缓存 60s（负结果也在
// 内，避免每条消息挂载都打 IPC）；取到非空窗口后异步重刷统计行补分母。
let _statsModelWindowCache = null; // { value: number|null, at: ms }
function getCurrentModelContextWindow() {
  const now = Date.now();
  if (!_statsModelWindowCache || now - _statsModelWindowCache.at > 60_000) {
    _statsModelWindowCache = {
      value: _statsModelWindowCache ? _statsModelWindowCache.value : null,
      at: now,
    };
    _fetchCurrentModelContextWindow();
  }
  return _statsModelWindowCache.value;
}
async function _fetchCurrentModelContextWindow() {
  try {
    const entries = await window.cogseed.invoke('auth.listEntries');
    const current = entries && entries.ok && Array.isArray(entries.entries)
      ? entries.entries[0] : null;
    if (!current || !current.provider || !current.model) return;
    const res = await window.cogseed.invoke('auth.listModels', { provider: current.provider });
    const models = res && res.ok && Array.isArray(res.models) ? res.models : [];
    const hit = models.find((m) => m && typeof m === 'object' && m.id === current.model);
    const cw = hit && Number.isSafeInteger(hit.contextWindow) && hit.contextWindow > 0
      ? hit.contextWindow : null;
    _statsModelWindowCache = { value: cw, at: Date.now() };
    if (cw) _refreshSessionStats();
  } catch (_) {
    // 取不到保持现状（null 或旧值）——只显示已用量。
  }
}
window.getCurrentModelContextWindow = getCurrentModelContextWindow;

// 会话统计的 CLI 类型推断：取最近一条带 exec_meta.cli 的 assistant 消息
// （外接智能体回合的模型窗口解析需要知道 CLI 类型；混合会话按最近的算）。
function _dominantCliTypeForStats() {
  let cli = null;
  document.querySelectorAll('#chat-history .chat-message.assistant').forEach((el) => {
    const meta = el._msgExecMeta;
    if (meta && typeof meta.cli === 'string' && meta.cli) cli = meta.cli;
  });
  return cli;
}

// 渲染 #chat-session-stats：段顺序固定 counts → llm → speed → cache →
// ctx → tokens → cost；ctx 超阈值（≥80%）整段标 .seg-hot 警示色。i18n 走
// 经典 script 全局 t()（渲染层的 i18n 助手不在 window 上，见 Task 7 教训）。
function _refreshSessionStats() {
  const box = document.getElementById('chat-session-stats');
  if (!box || !window.conversationMetrics) return;
  const list = [];
  document.querySelectorAll('#chat-history .chat-message.assistant').forEach((el) => {
    if (el._msgMetrics) list.push(el._msgMetrics);
  });
  if (!list.length) { box.hidden = true; return; }
  const contextWindow = typeof window.getCurrentModelContextWindow === 'function'
    ? window.getCurrentModelContextWindow() : null;
  const price = _userPriceForStats();
  // CLI 回合的 ctx 分母：按该回合自报模型解析窗口（cli-exec-control 的
  // 映射 + 已缓存的扫描条目），解析不到回退全局模型窗口。
  const resolveWindowForModel = (modelId) => {
    if (!modelId || !window.cliExecControl) return null;
    const cli = _dominantCliTypeForStats();
    return window.cliExecControl.contextWindowForCliModel(cli, modelId, window.cliExecControl.cachedCliModels(cli));
  };
  const f = window.conversationMetrics.foldSessionMetrics(list, { contextWindow, price, resolveWindowForModel });
  // 段结构 {k, v, hot}：k=浅色小标签（可空=纯数值段），v=等宽数值。
  // 视觉语言与悬停信息条一致（标签 muted + mono 数值 + 发丝分隔线）。
  const segs = [];
  segs.push({ v: t('chat.stats.counts', { turns: f.turns, steps: f.steps }) });
  if (f.llmMs > 0) {
    segs.push({ k: t('chat.stats.llmK'), v: window.conversationMetrics.formatDuration(f.llmMs) });
  }
  if (f.ttftAvgText) {
    // 速率段继续停显（step 级/时间口径反复不收敛，见 foldSessionMetrics rateText）。
    segs.push({ k: t('chat.stats.speedK'), v: f.ttftAvgText });
  }
  if (f.cacheHitText) segs.push({ k: t('chat.stats.cacheK'), v: f.cacheHitText });
  // 上下文段独立加框突出（2026-09-11 需求）：总窗口 + 占用量一眼可辨。
  if (f.ctxText) segs.push({ k: t('chat.stats.ctxK'), v: f.ctxText, hot: f.ctxHot, cls: 'ctx' });
  if (f.costText) segs.push({ v: t('chat.stats.cost', { c: f.costText }) });
  box.innerHTML = '';
  box.hidden = false;
  segs.forEach((s) => {
    const seg = document.createElement('span');
    seg.className = ['seg', s.hot ? 'seg-hot' : '', s.cls ? `seg-${s.cls}` : ''].filter(Boolean).join(' ');
    if (s.k) {
      const k = document.createElement('span');
      k.className = 'k';
      k.textContent = s.k;
      seg.appendChild(k);
    }
    const v = document.createElement('span');
    v.className = 'v';
    v.textContent = s.v;
    seg.appendChild(v);
    box.appendChild(seg);
  });
  // 费用段标注依据：CLI 自报（准确，CLI 侧计价）vs 价格表估算（下界、非
  // 账单）。价格表只有 '*' 默认单价、无模型名，title 不带模型字段。
  if (f.costText) {
    const costSpan = box.lastElementChild;
    if (costSpan) {
      costSpan.title = f.costReported
        ? t('chat.stats.costReportedTitle', { c: f.costText })
        : t('chat.stats.costTitle', { c: f.costText });
    }
  }
  _syncStatsWidthToComposer();
}

// 统计行与输入卡左右边缘实时对齐（2026-08-27 反馈）。卡宽随内容收缩
// （chip 增删、附件条出现都会变），CSS 定宽追不上；此处每次刷新直读卡宽
// 同步一次，并挂 ResizeObserver 让后续卡片尺寸变化即时跟随（首次 observe
// 也会回调一次）。vm 测试环境无 ResizeObserver，守卫跳过。
let _statsComposerObserver = null;
function _syncStatsWidthToComposer() {
  const box = document.getElementById('chat-session-stats');
  const card = document.querySelector('.chat-input-area');
  if (!box || !card) return;
  if (!_statsComposerObserver && typeof ResizeObserver !== 'undefined') {
    _statsComposerObserver = new ResizeObserver(() => _syncStatsWidthToComposer());
    _statsComposerObserver.observe(card);
  }
  const cw = card.getBoundingClientRect().width;
  if (cw > 0) box.style.width = `${Math.round(cw)}px`;
}

// 消息级用量信息条：悬停显示（与 chat-msg-actions 同节奏）。数据来自
// gm.metrics（可选字段），无数据不渲染。数字与时间戳，无正文无凭证。
// 挂在操作行（[data-role=msg-actions]）内右对齐——与复制/引用图标同一行
// （2026-08-27 反馈：独立成行位置不对）。行不存在就懒创建，与
// _attachBubbleActions 共用同一行；flex order 保证图标永远在左。
function _mountMsgMeta(ph, metrics) {
  // VCache 模板已标注缓存读时不再叠加命中 badge（信息重复）。
  const hasCacheReadLabelled = (parts) => parts.some((p) => String(p.v || '').includes('缓存读'));
  const line = window.conversationMetrics
    ? window.conversationMetrics.messageMetricsLine(metrics) : null;
  if (!line) return;
  let row = ph.querySelector('[data-role="msg-actions"]');
  if (!row) {
    row = document.createElement('div');
    row.className = 'chat-msg-actions';
    row.dataset.role = 'msg-actions';
    ph.appendChild(row);
  }
  let meta = row.querySelector('[data-role="msg-meta"]');
  if (!meta) {
    meta = document.createElement('div');
    meta.className = 'chat-msg-meta';
    meta.dataset.role = 'msg-meta';
    row.appendChild(meta);
  }
  // 分段结构与会话统计行同一视觉语言：.mseg > (.k 浅色标签 + .v mono 数值)。
  const parts = [];
  parts.push({ k: t('chat.metrics.durationK'), v: window.conversationMetrics.formatDuration(line.durationMs) });
  if (line.latencyText) parts.push({ k: t('chat.metrics.ttftK'), v: `${line.latencyText}s` });
  if (line.inText) {
    // 主读数 = 纯 fresh 输入（2026-09-08 分层定稿 + PR198 4a 合并）：
    // 缓存读取是前缀复用非新增输入，并入会让数值虚大。有缓存读时走
    // PR198 拆分模板 tokensVCache（fresh 输入 + 括注缓存读全量与命中率
    // ——一眼可核对，数值仍以 fresh 为主）；无缓存回退 tokensV。
    const hasCacheRead = !!line.cacheReadText;
    parts.push({
      k: t('chat.metrics.tokensK'),
      v: hasCacheRead
        ? t('chat.metrics.tokensVCache', { i: line.inFreshText || line.inText, c: line.cacheReadText, h: line.cacheHitText || '0%', o: line.outText })
        : t('chat.metrics.tokensV', { i: line.inFreshText || line.inText, o: line.outText }),
    });
  }
  // 缓存命中正向标记（≥50% 才显示，2026-09-08 分层定稿）：VCache 模板
  // 已带缓存读全量时 badge 只补命中率达标场景；无 VCache 时 badge 的
  // title 带缓存读全量——主界面保持小数值，审计明细收在悬停。
  if (line.cacheBadgeText && !hasCacheReadLabelled(parts)) {
    const badge = { v: line.cacheBadgeText };
    if (line.cacheReadText) badge.title = `缓存读 ${line.cacheReadText} tok`;
    parts.push(badge);
  }
  if (line.costText) parts.push({ v: line.costText });
  meta.textContent = '';
  parts.forEach((s) => {
    const seg = document.createElement('span');
    seg.className = 'mseg';
    if (s.k) {
      const k = document.createElement('span');
      k.className = 'k';
      k.textContent = s.k;
      seg.appendChild(k);
    }
    const v = document.createElement('span');
    v.className = 'v';
    v.textContent = s.v;
    seg.appendChild(v);
    meta.appendChild(seg);
  });
  meta.title = line.titleLines.join('\n');
  // 消息级 meta 更新后同步刷会话统计行（覆盖流式 finalize 路径——它不走
  // appendChatMessage 尾部；Task 8）。
  _refreshSessionStats();
}

function appendChatMessage(message, autoScroll = true, opts = {}) {
  const container = opts.container
    ? (typeof opts.container === 'string' ? document.getElementById(opts.container) : opts.container)
    : document.getElementById('chat-history');
  if (!container) return null;
  const archive = opts.archive !== false;   // default on for backwards compat
  const historyHydration = opts.historyHydration === true;

  // 导入会话的 seed 消息（imported_seed）：只给模型当上下文（model_text），
  // 不渲染气泡——接续准备面板替代其用户可见呈现。
  if (message && message.imported_seed === true) {
    return null;
  }

  // Dedupe by `_msg_id`: when the user switches conv tabs during a
  // streaming turn, the same persisted message can reach the renderer
  // twice — once via `loadConversationHistory` reading jsonl on
  // switch-back, once via the trailing group-bus `message` event whose
  // cid-mismatch guard had dropped its DOM update on the way out and
  // now arrives after `currentCid` has flipped back. Without this
  // guard, the second arrival's fallback `appendChatMessage` (used
  // when the stale per-actor placeholder no longer has a
  // `parentElement`) prints a duplicate bubble below the history-painted
  // one. Idempotent re-render is the right contract — return the
  // existing node so callers that want to mutate it (chip mounting /
  // dataset writes) still find the right target.
  if (!historyHydration && message && message._msg_id) {
    const existing = container.querySelector(
      `.chat-message[data-msg-id="${CSS.escape(String(message._msg_id))}"]`,
    );
    if (existing) {
      _syncRenderedGroupMessageIdentity(existing, message);
      return existing;
    }
  }
  if (!historyHydration) {
    const existingBySig = _findRenderedGroupMessage(container, message);
    if (existingBySig) {
      _syncRenderedGroupMessageIdentity(existingBySig, message);
      return existingBySig;
    }
  }

  const emptyEl = container.querySelector('.empty');
  if (emptyEl) emptyEl.remove();

  const role = message.role === 'assistant' ? 'assistant' : 'user';
  const messageCid = opts.cid || currentCid;
  const msgDiv = document.createElement('div');
  msgDiv.className = `chat-message ${role}`;
  if (message?.recall_projection_card?.presentation === 'sidecar') {
    msgDiv.hidden = true;
    msgDiv.classList.add('is-sidecar');
  }
  // Sender id stamp — used by `_ensureConvCreateAgentInline` to detect
  // whether any agent (≠ user / commander) has spoken in this conversation.
  // Empty when unknown (e.g. stale records lacking _from); the inline button
  // treats unknown as "not an agent" to avoid hiding by mistake.
  if (message._from) msgDiv.dataset.from = String(message._from);

  const rawContent = message.content || '';
  const isHtmlSnippet = typeof rawContent === 'string' && rawContent.startsWith('<');
  // User messages carrying an `<agent-input-submission>` tag (form submit
  // replay) strip the XML tag for display — the bullet list above it
  // describes the same values, and the LLM still parses the tag from the
  // stored raw text. Assistant messages get a defensive structural-block
  // strip covering `<agent>` / `<agent-input-form>` / `<agent-input-submission>`
  // in case the backend's extractor missed a format variant (see
  // `_stripSurvivingStructuralBlocks` in strip-structural-blocks.js).
  let displayContent = rawContent;
  if (!isHtmlSnippet) {
    if (role === 'user') displayContent = _stripUserStructuralBlocksForDisplay(rawContent);
    else if (role === 'assistant') displayContent = _stripSurvivingStructuralBlocks(rawContent);
  }
  // P3394 node messages: `[来自 P3394 节点 <node>] <text>` → node badge card.
  let p3394BadgeHtml = '';
  if (role === 'user' && !isHtmlSnippet) {
    const badgeMatch = /^\[来自 P3394 节点 ([^\]]+)\]\s*([\s\S]*)$/.exec(displayContent);
    if (badgeMatch) {
      const nodeName = badgeMatch[1].trim();
      displayContent = badgeMatch[2];
      p3394BadgeHtml = `<div class="p3394-node-badge"><span class="p3394-node-badge-icon">🤖</span><span class="p3394-node-badge-name">${escapeHtml(nodeName)}</span><span class="p3394-node-badge-tag">P3394</span></div>`;
    }
  }
  // A projection card is a governed sidecar, not assistant prose. The main-process
  // transport still carries an English fallback string for older clients and
  // search/history compatibility; rendering both would duplicate the receipt.
  // A model-selected projection is posted as a durable sidecar so prompt
  // injection can discover it across turns. Once the final reply arrives, the
  // visible receipt belongs on that reply—not as a second Cogseed message.
  const explicitProjectionReceipt = _projectionReceiptForMessage(message);
  const citationProjectionIds = explicitProjectionReceipt
    ? []
    : _projectionIdsFromCitations(message.recall_citations);
  const coalescedProjectionMatch = role === 'assistant' && !explicitProjectionReceipt
    ? _findProjectionSidecar(container, message)
    : null;
  const coalescedProjectionSidecar = coalescedProjectionMatch?.sidecar || null;
  const coalescedProjectionCard = coalescedProjectionMatch
    ? { projectionId: coalescedProjectionMatch.projectionId, authorization: 'model_selected' }
    : null;
  // 两卡互斥抑制已删（拍板项 #8）：投影与带入回执合并进同一张状态卡
  // 卡，引用行不再因投影卡在场而被抑制。
  const projectionCardForBubble = _projectionReceiptForMessage(message)
    || message.recall_projection_card
    || coalescedProjectionCard;
  const suppressProjectionTransportProse = _shouldSuppressProjectionTransportProse(message, coalescedProjectionCard);
  const contentHtml = suppressProjectionTransportProse
    ? ''
    : isHtmlSnippet
      ? sanitizeHtml(rawContent)
      : `<div class="markdown-body">${_renderMessageMarkdown(displayContent)}</div>`;
  // 空间构建师的 space-draft 块 → 渲染「创建空间」按钮（用户确认后调 spaces.create）。
  const spaceDraft = (!isHtmlSnippet && role === 'assistant')
    ? _extractSpaceDraft(displayContent)
    : null;
  const spaceDraftHtml = spaceDraft ? _renderSpaceDraftButtonHtml(spaceDraft) : '';
  const welcomeCarryHtml = (role === 'assistant' && message.welcome_carry)
    ? _renderWelcomeCarryHtml(_parseWelcomeCarry(message.welcome_carry), message.welcome_resume || '')
    : (role === 'assistant' && message.welcome_pending === true)
      ? _renderWelcomePendingHtml(message.welcome_resume || '')
      : '';
  const runSummaryHtml = role === 'assistant' && message.run_summary && message.run_id
    ? _renderRunSummaryHtml(message.run_summary, message.run_id)
    : '';

  const attachmentCid = message.attachment_cid || message.attachments_cid || opts.cid || currentCid;
  // Attachments render on user bubbles AND on P3394 peer bubbles — an
  // external Agent may deliver files that should stay visible/reachable.
  const attachmentsHtml = (Array.isArray(message.attachments) && message.attachments.length)
    ? _renderMessageAttachmentsHtml(message.attachments, attachmentCid)
    : '';
  const producedPaths = (role === 'assistant' && Array.isArray(message.produced) && message.produced.length)
    ? message.produced
    : null;
  const referencesHtml = (Array.isArray(message.references) && message.references.length)
    ? _renderMessageReferencesHtml(message.references)
    : '';
  // 空间任务引用（@ 资产）可见反馈：user 气泡显示「引用资产」chips
  const spaceAssetRefsHtml = (Array.isArray(message.space_asset_refs) && message.space_asset_refs.length)
    ? _renderSpaceAssetRefsHtml(message.space_asset_refs)
    : '';
  const failedAssistant = role === 'assistant' && _isFailedAssistantContent(rawContent, message);
  const createdAgentsList = role === 'assistant' ? _normalizeCreatedAgents(message) : null;
  const createdAgentHtml = createdAgentsList
    ? _renderMessageCreatedAgentHtml(createdAgentsList)
    : '';
  const createdSkillsList = role === 'assistant' ? _normalizeCreatedSkills(message) : null;
  const createdSkillHtml = createdSkillsList
    ? _renderMessageCreatedSkillHtml(createdSkillsList)
    : '';
  const cognitionSaveReceiptsHtml = role === 'assistant'
    ? _renderCognitionSaveReceiptsHtml(message.cognition_save_receipts)
    : '';
  // 9.1 统一框架 · 中间区「Evidence 结果块」（恢复自 e88275e1）：来源引用 +
  // 保存回执（含并入的教学回执，2026-09-28 四病整改 7.0 修7）统一收进一个
  // 默认展开的「证据」块（数量角标 = 引用数 + 回执数），放在正文之前，与
  // Artifact / Receipt 同一视觉语言。
  const evidenceRefCount = Array.isArray(message.references) ? message.references.length : 0;
  const evidenceHtml = (referencesHtml || cognitionSaveReceiptsHtml)
    ? _compactResultBlockHtml({
        label: t('chat.result_block.evidence'),
        icon: 'link',
        count: evidenceRefCount + (Array.isArray(message.cognition_save_receipts) ? message.cognition_save_receipts.length : 0),
        open: true,
        bodyHtml: `${referencesHtml}${cognitionSaveReceiptsHtml}`,
      })
    : '';
  const recallCitationsHtml = role === 'assistant'
    ? _renderRecallCitationsHtml(message.recall_citations, message.recall_fallback)
    : '';
  // Group-chat header sits **above** the bubble, outside it: sender name +
  // timestamp on one row. Same DOM strip for historical (loaded via
  // getMessages) and live-streamed messages so users always see "who said
  // what when" at the same place. User messages drop the sender chip
  // (it's their own bubble) and right-align the time to match the
  // right-aligned bubble below.
  // Always go through _groupActorLabel for non-user messages so we never
  // accidentally render the raw agent_id. _from_label was eagerly computed
  // at translate time but the cache may have been empty then; recompute.
  // 空间模式会话：构建师回复的消息头显示「空间构建师」（actor 在群聊机制里
  // 仍是指挥官，但 UI 上必须让用户看到"对话对象是构建师"）。
  const isSpaceBuilderCid = role !== 'user'
    && typeof conversations !== 'undefined' && Array.isArray(conversations)
    && conversations.some((c) => c && c.conversation_id === (opts.cid || currentCid) && c.kind === 'space_builder');
  const headerActorId = role === 'user' ? '' : String(message._from || '');
  // Resolved label for this actor (registry / roster cache). Empty when the
  // cache hasn't caught up yet (e.g. a P3394 peer that just joined).
  const resolvedActorLabel = role === 'user' || isSpaceBuilderCid
    ? ''
    : _groupActorLabel(headerActorId);
  // _from_label may carry the raw actor id when the cache was stale at
  // translate time — never surface raw ids as the sender name.
  const fromLabel = message._from_label
    && message._from_label !== headerActorId
    ? message._from_label
    : '';
  // P3394 peer fallback: strip the actor prefix ('p3394_hermes' → 'hermes')
  // so a just-joined peer shows a meaningful name immediately; the chip
  // upgrades to the registry name ('Hermes') once the roster cache lands.
  const p3394Fallback = typeof headerActorId === 'string' && headerActorId.startsWith('p3394_')
    ? headerActorId.slice(7)
    : '';
  // A2A 对端助理：名册还没到就先显示「对方助理」，同时补一次名册刷新让 chip 升级成
  // 「X 的助理」——否则第一条回答会一直顶着通用的「智能体」。
  const a2aPeer = typeof headerActorId === 'string' && headerActorId.startsWith('a2a_');
  if (a2aPeer) {
    // 注意：这里不能用下面才声明的 _a2aCid（会 TDZ 抛错，整条对端气泡渲染不出来）。
    const peerCid = opts.cid || currentCid || '';
    const peerRole = String(headerActorId).endsWith('_assistant') ? 'initiator' : 'receiver';
    // An incoming actor cannot erase an observed outgoing direction. List metadata wins below.
    if (peerCid && (peerRole === 'initiator' || !_a2aRoleCache.has(peerCid))) {
      _a2aRoleCache.set(peerCid, peerRole);
    }
  }
  const a2aFallback = a2aPeer ? t('a2a.peer_assistant_generic') : '';
  if (a2aPeer && !resolvedActorLabel) _scheduleA2aMemberRefresh(opts.cid || currentCid);
  const headerName = role === 'user'
    ? ''
    : isSpaceBuilderCid
      ? t('chat.recipient_space_builder')
      : resolvedActorLabel || fromLabel || a2aFallback || p3394Fallback || t('chat.from_agent_unknown');
  const avatarHtml = role === 'user' ? '' : _renderActorAvatarHtml(headerActorId);
  // Unified execution entry: the actual execution config persisted with the
  // message rides the header as a subtle meta chip — 发送前（composer 配置
  // chip）、执行中（流式占位 meta）、结果（这里）三处展示保持一致。
  const execMetaHtml = role !== 'user' && message.exec_meta && _formatExecMetaText(message.exec_meta)
    ? `<span class="chat-msg-exec-meta">${escapeHtml(_formatExecMetaText(message.exec_meta))}</span>`
    : '';
  const _a2aCid = opts.cid || currentCid || '';
  const _a2aRole = _a2aRoleFor(_a2aCid);
  // FR-27: peer and local assistant replies are relayed. Own user bubbles are
  // shared when this thread has an outgoing direction, including bidirectional
  // threads; receiver-only local instructions remain private.
  //
  // T1.3: a message that carries its own routing fact (`a2a`) decides for itself.
  // The session-level heuristic below only serves legacy rows written before the
  // field existed — for those we keep the coarse badge but never invent a
  // recipient, because the exchange marker says nothing about this message.
  const _a2aFact = message && message.a2a && typeof message.a2a === 'object' ? message.a2a : null;
  const _a2aCross = _a2aFact
    ? _a2aFact.visibility === 'cross'
    : ((a2aPeer)
      || (role === 'user' && _a2aRole === 'initiator')
      || (role !== 'user' && !!_a2aRole));
  const a2aMarks = typeof window !== 'undefined' ? window.a2aMessageMarks : null;
  const a2aRecipientHtml = _a2aCross && _a2aFact && _a2aFact.recipient_name
    && a2aMarks && typeof a2aMarks.recipientLabel === 'function'
    ? `<span class="chat-msg-a2a-to">${a2aMarks.recipientLabel(_a2aFact.recipient_name)}</span>`
    : '';
  const a2aVisHtml = _a2aCross && a2aMarks && typeof a2aMarks.visBadge === 'function'
    ? `<span class="chat-msg-a2a-vis">${a2aMarks.visBadge()}</span>`
    : '';

  const headerHtml = role === 'user'
    ? `<div class="chat-msg-header chat-msg-header-user"><span class="chat-msg-time">${formatTime(message.time || new Date().toISOString())}</span>${a2aRecipientHtml}${a2aVisHtml}</div>`
    : `<div class="chat-msg-header">${avatarHtml}<span class="chat-msg-from${_isActorDetailTarget(headerActorId) ? ' is-agent-link' : ''}"${_actorLinkAttrs(headerActorId)}>${escapeHtml(headerName)}</span>${execMetaHtml}<span class="chat-msg-time">${formatTime(message.time || new Date().toISOString())}</span>${a2aRecipientHtml}${a2aVisHtml}</div>`;
  const planAnnHtml = message._plan_announcement
    ? `<div class="chat-plan-announce">${_uiIconHtml('clipboard-list', 'ui-icon chat-plan-announce-icon')}<span>${escapeHtml(t('chat.plan_announce'))}</span></div>` : '';
  // Deliverables mount last inside the bubble as a footer strip. The separate
  // action row remains for created-agent/skill links and message actions.
  msgDiv.innerHTML = `
    ${headerHtml}
    <div class="chat-bubble">${planAnnHtml}${p3394BadgeHtml}${evidenceHtml}${spaceAssetRefsHtml}${contentHtml}${spaceDraftHtml}${welcomeCarryHtml}${runSummaryHtml}${attachmentsHtml}${recallCitationsHtml}</div>
    <div class="chat-msg-actions" data-role="msg-actions">${createdAgentHtml}${createdSkillHtml}</div>
  `;
  if (typeof opts.msgIndex === 'number') msgDiv.dataset.msgIndex = String(opts.msgIndex);
  if (message._msg_id) msgDiv.dataset.msgId = String(message._msg_id);
  if (message.recall_projection_card?.projectionId) {
    msgDiv.dataset.recallProjectionId = String(message.recall_projection_card.projectionId);
  }
  if (coalescedProjectionSidecar) {
    coalescedProjectionSidecar.hidden = true;
    coalescedProjectionSidecar.classList.add('is-coalesced');
  }
  if (message._from) msgDiv.dataset.fromActor = String(message._from);
  // Sender label rendered from a stale roster cache: keep the bubble marked
  // so _repaintPendingActorHeaders can upgrade the chip (and avatar) as soon
  // as the members cache catches up.
  if (role !== 'user' && !isSpaceBuilderCid && headerActorId && !resolvedActorLabel) msgDiv.dataset.actorPending = '1';
  // 消息归属会话（welcome 块「查看依据 / 带着这些继续」事件委托需要）。
  msgDiv.dataset.cid = String(opts.cid || currentCid || '');
  const turnId = message._turn_id || message.turn_id;
  if (turnId) msgDiv.dataset.turnId = String(turnId);
  if (role === 'assistant' && (message._turn_end === true || message.turn_end === true)) {
    msgDiv.dataset.turnEnded = '1';
  }
  if (message._system_kind) msgDiv.dataset.systemKind = String(message._system_kind);
  if (message.failure_kind) msgDiv.dataset.failureKind = String(message.failure_kind);
  if (message.failure_code) msgDiv.dataset.failureCode = String(message.failure_code);
  msgDiv.dataset.ts = String(_msTs(message.time));
  if (role === 'user') {
    msgDiv.dataset.retryContent = String(rawContent || '');
    msgDiv.dataset.messageEditContent = String(rawContent || '');
    if (Array.isArray(message.attachments) && message.attachments.length) {
      msgDiv.dataset.retryAttachments = JSON.stringify(message.attachments);
    }
  }
  if (failedAssistant) msgDiv.dataset.failed = '1';
  _stampRenderedGroupMessage(msgDiv, message);
  // Stash chip-tracked produced paths on the DOM so the 引用 handler can
  // attach them to the quote payload without plumbing message into every
  // _attachBubbleArchiveBtn call site. Only chip-tracked files belong here
  // (write_file / edit_file / markdown_to_pdf / html_to_pdf / generate_image);
  // bash scratch is intentionally outside this set.
  if (Array.isArray(message.produced) && message.produced.length) {
    msgDiv.dataset.produced = JSON.stringify(message.produced);
  }
  if (Array.isArray(message.attachments) && message.attachments.length) {
    msgDiv.dataset.attachments = JSON.stringify(message.attachments);
  }
  if (Array.isArray(message.references) && message.references.length) {
    msgDiv.dataset.referenceCount = String(message.references.length);
    msgDiv.dataset.references = JSON.stringify(message.references.slice(0, 20));
  }
  if (historyHydration) container.appendChild(msgDiv);
  else _insertByTimestamp(container, msgDiv);
  if (role === 'user') _moveUserBeforeOrphanLivePlaceholder(container, msgDiv);
  // Token 用量信息条（悬停显示）：历史 gm.metrics 经 _groupMsgToLegacy 透传，
  // 无 metrics 不产生节点；`msgDiv._msgMetrics` 供会话级统计行（Task 8）读取。
  msgDiv._composerMessageBinding={run_id:message.run_id,task_learning_deny_refs:message.task_learning_deny_refs,task_learning_unresolved:message.task_learning_unresolved};
  msgDiv._msgMetrics = message.metrics || null;
  msgDiv._msgExecMeta = message.exec_meta || null;
  _mountMsgMeta(msgDiv, message.metrics);
  // 挂载完成后直刷会话统计行（历史重载也覆盖；无 metrics 的消息也走到
  // 这里，保证清空会话/切换会话时统计行随最新 DOM 状态更新。Task 8）。
  _refreshSessionStats();
  if (!isHtmlSnippet && typeof typesetMath === 'function') {
    const md = msgDiv.querySelector('.markdown-body');
    if (md) typesetMath(md);
  }
  if (!isHtmlSnippet && role !== 'user' && typeof window.decorateChatPathCodes === 'function') {
    void window.decorateChatPathCodes(msgDiv.querySelector('.markdown-body'), {
      fresh: true,
      cid: opts.cid || currentCid || '',
    });
  }
  if (attachmentsHtml) _hydrateMessageAttachmentThumbs(msgDiv, attachmentCid);
  if (referencesHtml) _hydrateMessageReferenceFiles(msgDiv);
  _hydrateActorHeaderLinks(msgDiv);
  if (createdAgentHtml) _hydrateMessageCreatedAgentChip(msgDiv);
  if (createdSkillHtml) _hydrateMessageCreatedSkillChip(msgDiv);
  if (recallCitationsHtml) _hydrateRecallCitations(msgDiv, attachmentCid, message._msg_id);
  if (runSummaryHtml) _hydrateRunSummary(msgDiv, opts.cid || currentCid, message.run_id, message.run_summary);
  // Interactive input-form widget (assistant messages only). Appended inside
  // the bubble after markdown + chips so it reads as "reply text → confirm
  // this form". See chat-input-form.js for the widget implementation.
  if (role === 'assistant' && message.form && typeof window.renderChatInputForm === 'function') {
    const bubble = msgDiv.querySelector('.chat-bubble');
    if (bubble) {
      const formHost = document.createElement('div');
      bubble.appendChild(formHost);
      _mountChatInputForm(formHost, msgDiv, message, opts);
    }
  }
  // P3394 Wake Gate approval cards are rendered in the current composer
  // pending-action area, not inside historical chat bubbles. That keeps the
  // human approval affordance near the input instead of forcing users to scroll
  // back to the message that triggered the gate.

  // Commander → user marketplace install confirmation cards. The model can
  // request approval, but only this human click path performs the install.
  if (role === 'assistant' && Array.isArray(message.marketplace_requests) && message.marketplace_requests.length) {
    const bubble = msgDiv.querySelector('.chat-bubble');
    if (bubble) _mountMarketplaceInstallRequests(bubble, msgDiv, message, opts);
  }
  if (role === 'assistant' && message.kstar_review_card) {
    const bubble = msgDiv.querySelector('.chat-bubble');
    if (bubble) _mountKstarResultReviewCard(bubble, message.kstar_review_card);
  }

  // 资产检索与带入状态卡补全（拍板项 #8，2026-09-28）：带入回执与投影卡
  // 合并为一张——有引用数据时同步骨架已随气泡渲染（recallCitationsHtml），
  // 这里把投影数据（带入/省略/状态/撤销口）补进同一张卡；没有骨架时（仅投影
  // 无引用）创建空 host 交给合并卡填充。其它授权维持"不挂卡"现状（2026-08-17
  // 决策不动，onlyModelSelected 门在卡模块内判定）。
  if (role === 'assistant' && projectionCardForBubble?.projectionId
      && message.recall_projection_card?.presentation !== 'sidecar'
      && typeof window.mountRecallProjectionCard === 'function') {
    const bubble = msgDiv.querySelector('.chat-bubble');
    const host = bubble ? bubble.querySelector('.chat-recall-citations') : null;
    if (bubble && (!host || !host.dataset.recallProjectionBound)) {
      const cardHost = host || document.createElement('div');
      if (!host) {
        cardHost.className = 'chat-recall-citations';
        bubble.appendChild(cardHost);
      }
      if (message.recall_projection_card) cardHost.dataset.recallProjectionTransport = 'sidecar';
      _hydrateRecallCitations(msgDiv, attachmentCid, message._msg_id);
      window.mountRecallProjectionCard(cardHost, projectionCardForBubble, {
        cid: opts.cid || currentCid,
        onlyModelSelected: true,
        citations: Array.isArray(message.recall_citations) ? message.recall_citations : [],
        fallback: message.recall_fallback,
      });
    }
  }

  // Interactive web-app artifacts (assistant messages only) — sandboxed
  // `<iframe>` over the `chat-app://` protocol, appended after the form so it
  // reads as "reply text → embedded app". See chat-artifact.js.
  if (role === 'assistant' && Array.isArray(message.artifacts) && message.artifacts.length
      && typeof window.mountMessageArtifacts === 'function') {
    const bubble = msgDiv.querySelector('.chat-bubble');
    if (bubble) window.mountMessageArtifacts(bubble, message.artifacts, opts.cid || currentCid);
  }
  if (producedPaths) _mountMessageProducedFooter(msgDiv, producedPaths, {
    status: _producedStatusFromReviewStatus(message.kstar_review?.status),
    results: message.produced_results,
  });
  // Every assistant reply gets actions. Archive remains limited to final
  // raw-markdown replies; sanitized HTML status stubs are not archivable.
  if (role === 'assistant' && failedAssistant) {
    _attachFailedAssistantActions(msgDiv, () => _messageTextForActions(msgDiv, rawContent));
  } else if (role === 'assistant') {
    _attachAssistantActions(msgDiv, () => _messageTextForActions(msgDiv, rawContent), {
      archive: !isHtmlSnippet && archive,
    });
  } else if (role === 'user') {
    _attachBubbleActions(msgDiv, () => (
      _textFromBubbleWithout(
        msgDiv,
        '.chat-reference-bundle, .chat-msg-attachments, .chat-input-form, .chat-artifacts, iframe',
      ) || String(displayContent || '')
    ), { archive: false });
    if (message._msg_id) _attachUserMessageEditAction(msgDiv);
  }
  // Persisted-process trail is independent of body type — it must render
  // for HTML-stub bodies too (e.g. CLI warning spans),
  // otherwise after a refresh the only visible signal of a failed run is
  // the red error line and "what happened" is gone. Auto-expand for any
  // empty / abort-stub / HTML-stub body so the rail IS the content.
  if (role === 'assistant' && Array.isArray(message.process) && message.process.length) {
    const bodyText = String(displayContent || '').trim();
    // Match both possible forms — jsonl history can carry either depending
    // on the UI language at the time of write (i18n key `model.aborted` →
    // '(stopped)' in en, '（已中断）' in zh).
    const isAbortStub = bodyText === '（已中断）' || bodyText === '(stopped)' || bodyText === '';
    const expanded = isAbortStub || isHtmlSnippet;
    // 普通会话的认知写入回执：历史消息从 process 双轨条目里扫描重建
    // （与流式同一入口，_mountCognitionWriteFeedback 幂等防重）。
    _mountCognitionWriteFeedback(msgDiv, _scanCognitionWriteOutcomes(message.process));
    // conv-core：chat-stream 面板接管完成态过程显示（统一过程 UI，老
    // details 折叠卡退役）；面板函数不可用时走老路径兜底。面板默认收起
    // （摘要行，点开看全程），仅空正文异常回合 expanded:true 展开。
    if (typeof window.chatStreamRenderPersisted === 'function'
        && window.chatStreamRenderPersisted(currentCid, msgDiv, message.process, {
          finalText: bodyText,
          terminalStatus: message.terminal_status,
          actorName: String(message.from || message._from || message.actor || ''),
          turnId: turnId || (message._msg_id ? `m:${message._msg_id}` : undefined),
          expanded,
          metrics: message.metrics,
        })) {
      // 面板已重建，跳过老 details 渲染。
    } else {
      _renderPersistedProcess(msgDiv, message.process, { expanded });
    }
  }

  if (autoScroll) {
    // Respect the user's scroll position: only follow if they were already
    // pinned to the bottom (sticky on). This preserves the legacy "new
    // message arrives → snap to bottom" behaviour for users who were
    // following, without yanking users who scrolled up to read older
    // process info. _bindStickToBottom is a no-op after first bind.
    _bindStickToBottom(container);
    _stickBottomIfPinned(container);
  }
  if (role === 'assistant' && autoScroll !== false) {
    _scheduleConversationInfoFileRefresh(opts.cid || currentCid);
  }
  if (!historyHydration && _messageSelectionState?.cid === currentCid) _syncMessageSelectionUi();
  return msgDiv;
}

// Mount the input-form widget into a bubble. Wires the widget's submit
// callback to (a) flag the assistant form as submitted server-side and
// (b) fire the composed user message through the normal send-stream pipeline.
// That IPC handler subscribes to the group bus before enqueuing the user
// message, so form-driven plan handoffs use the same event path as normal
// sends instead of a second observer stream.
function _mountChatInputForm(host, msgDiv, message, opts) {
  const cid = opts.cid || currentCid;
  if (!cid) return;
  // A confirmed session abort covers mounted older pages too. Keep the exact
  // form record at its mount seam so clearing pending UI needs no history fetch
  // and cannot imply that any other execution was accepted.
  host._clearPendingContinuationAfterAbort = (composerFence) => {
    if (cid !== currentCid || !message.form?.submitted || message.form.continuation_pending !== true) return;
    message.form.continuation_pending = false;
    // An acknowledged stop ends this continuation too, and only its own binding
    // may be released — never a newer form/run/account/cid binding.
    window.composerDraftState?.releaseMessage('conversation',
      { run_id: message.run_id, _msg_id: message._msg_id || msgDiv.dataset.msgId || '' }, composerFence);
    host.innerHTML = '';
    _mountChatInputForm(host, msgDiv, message, opts);
  };
  window.renderChatInputForm(host, message, {
    readonly: !!(message.form && message.form.submitted),
    cid,
    acquireComposerBinding: opts.historyHydration !== true,
    onSubmit: async (_encodedText, values, attachments) => {
      // Group chat form submit is a TWO-STEP operation:
      //   1. POST `form-submitted` → backend marks the form submitted on
      //      both the main jsonl and the agent's visibility slice. Returns
      //      the encoded submission text + recipient agent_id so the
      //      renderer doesn't have to re-encode (XML format must match
      //      bus's submission decoder exactly).
      //   2. Send the returned text through `/send/stream`. The main-process
      //      stream handler subscribes before calling send(), and send()
      //      includes the user-step plan reconcile, so the downstream agent
      //      dispatch cannot race past the UI listener.
      const msgId = msgDiv.dataset.msgId || (message._msg_id || message.id || '');
      if (!msgId) {
        _convLog.warn('form submit missing msgId');
        throw new Error(t('chat.form.submit_failed'));
      }
      const composerFence = window.composerDraftState?.captureMessage('conversation',
        { run_id: message.run_id, _msg_id: msgId });
      let submissionText = null;
      let submissionAgentId = '';
      let submissionRequestId = '';
      let continuationPending = false;
      try {
        const res = await apiFetch(`/api/conversations/${cid}/form-submitted`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ msgId, formId: message.form.form_id, values }),
        });
        const data = await res.json();
        if (!data || data.ok === false) {
          _convLog.warn('markFormSubmitted failed', data && data.error);
          throw new Error(t('chat.form.submit_failed'));
        }
        submissionText = data.submission && data.submission.text;
        submissionAgentId = String(data.submission && data.submission.agent_id || '').trim();
        submissionRequestId = String(data.submission && data.submission.submit_request_id || '').trim();
        continuationPending = data.submission && data.submission.continuation_pending === true;
      } catch (err) {
        _convLog.warn('markFormSubmitted threw', err && err.message ? err.message : err);
        throw new Error(t('chat.form.submit_failed'));
      }
      if (!submissionText) throw new Error(t('chat.form.submit_failed'));
      // Legacy hosts need the localized skipped note. A durable submission
      // already encodes __skipped; preserve its exact saved text on replay.
      if (!submissionRequestId && values && values.__skipped === true) {
        submissionText = `${t('chat.form.skipped_note')}\n\n${submissionText}`;
      }
      message.form = { ...message.form, submitted: true, values, continuation_pending: continuationPending };
      const extra = {
        ...(submissionRequestId ? { submit_request_id: submissionRequestId } : {}),
        ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
        ...(submissionAgentId ? {
          recipient_agent_id: submissionAgentId,
          recipient_origin: 'user_selection',
        } : {}),
      };
      try {
        const sent = await sendInConversation(cid, submissionText, extra);
        // Transport/read failure after the exact host receipt cannot reopen an
        // accepted continuation. Queueing or a clean stream alone is no receipt.
        if (submissionRequestId && _isExplicitSubmitAcceptance(sent, cid, submissionRequestId)) {
          message.form.continuation_pending = false;
          // Only this exact form/run accepted its continuation, so only its own
          // inherited binding may be released. A late receipt for an older form
          // must never clear a replacement form's binding.
          window.composerDraftState?.releaseMessage('conversation',
            { run_id: message.run_id, _msg_id: msgId }, composerFence);
          return;
        }
        if (sent?.errored || sent?.aborted) throw new Error(t('chat.form.submit_failed'));
      } catch (err) {
        _convLog.error('form replay send failed', err);
        throw new Error(t('chat.form.submit_failed'));
      }
    },
  });
}

function _marketplaceRequestKindLabel(kind) {
  return kind === 'skill' ? t('marketplace_request.kind_skill') : t('marketplace_request.kind_agent');
}

function _marketplaceInstallFailedText(kind, name, reason) {
  const kindLabel = _marketplaceRequestKindLabel(kind);
  const displayName = name || '';
  const text = String(reason || '');
  if (displayName && text.includes(displayName) && text.includes(kindLabel)) {
    return t('marketplace.install_failed').replace('{reason}', text);
  }
  const tmpl = t('marketplace.install_failed_resource');
  if (tmpl && tmpl !== 'marketplace.install_failed_resource') {
    return tmpl
      .replace('{kind}', kindLabel)
      .replace('{name}', displayName)
      .replace('{reason}', text);
  }
  return t('marketplace.install_failed').replace('{reason}', `${kindLabel}: ${displayName}: ${text}`);
}

function _marketplaceIsMissingDependencySkillError(requestedKind, installError, reason) {
  const text = String(installError?.reason || reason || '').toLowerCase();
  return requestedKind === 'agent'
    && installError?.kind === 'skill'
    && (text === 'not_found' || text.includes('not_found'));
}

function _marketplaceTrackInstallFailure(req, installError, surface = 'conversation') {
  if (!_marketplaceIsMissingDependencySkillError(req?.kind, installError, installError?.reason)) return;
  _convTrackError('marketplace_dependency_skill_missing', {
    surface,
    requested_kind: req?.kind || '',
    requested_id: req?.id || '',
    requested_name: req?.name || '',
    dependency_skill_id: installError?.id || '',
    dependency_skill_name: installError?.name || '',
    reason: installError?.reason || '',
  });
}

function _marketplaceRequestStatusLabel(status) {
  if (status === 'installed') return t('marketplace_request.status_installed');
  if (status === 'skipped') return t('marketplace_request.status_skipped');
  if (status === 'failed') return t('marketplace_request.status_failed');
  return t('marketplace_request.status_pending');
}

function _marketplaceRequestAgentAvatarHtml(req) {
  return renderAvatarHtml(req.icon || '', req.color || '', {
    size: 32,
    seed: req.id || req.name || 'marketplace-agent',
    extraClass: 'marketplace-card-avatar chat-marketplace-request-avatar',
    dataAttrs: { 'mp-avatar-slot': '1' },
  });
}

const _MARKETPLACE_REQUEST_CATEGORY_LABELS = {
  education: { zh: '教育', en: 'Education', ja: '教育' },
  ecommerce: { zh: '电商', en: 'E-commerce', ja: 'EC' },
  rnd: { zh: '产研', en: 'R&D', ja: '研究開発' },
  creation: { zh: '创作', en: 'Creation', ja: '創作' },
  writing: { zh: '创作', en: 'Creation', ja: '創作' },
  data: { zh: '数据', en: 'Data', ja: 'データ' },
  general: { zh: '通用', en: 'General', ja: '汎用' },
};

function _marketplaceRequestCategoryLabel(code, lang) {
  if (!code) return '';
  const row = _MARKETPLACE_REQUEST_CATEGORY_LABELS[String(code)] || null;
  if (!row) return String(code);
  const base = _baseLang(lang);
  return row[base] || row.en;
}

async function _hydrateMarketplaceRequestMeta(card, req, cid, msgId) {
  if (!card || !req) return;
  const hasAvatar = req.kind !== 'agent' || req.icon || req.color;
  const hasCardMeta = req.description_zh || req.description_en || req.category;
  if (hasAvatar && hasCardMeta) return;
  try {
    const q = req.name || req.id || '';
    const channel = req.kind === 'skill' ? 'marketplace.listSkills' : 'marketplace.listAgents';
    const res = await window.cogseed.invoke(channel, { q, size: 20 });
    const row = (res?.list || []).find((x) => x && x.id === req.id);
    if (!row) return;
    req.icon = row.icon || '';
    req.color = row.color || '';
    req.description_zh = row.description_zh || '';
    req.description_en = row.description_en || '';
    req.category = row.category || '';
    _renderMarketplaceInstallCard(card, req, cid, msgId);
  } catch (_) { /* fallback content is already rendered */ }
}

function _setMarketplaceCardBusy(card, busy) {
  if (!card) return;
  card.dataset.busy = busy ? '1' : '0';
  card.classList.toggle('is-busy', !!busy);
  card.querySelectorAll('button').forEach((btn) => { btn.disabled = !!busy; });
}

function _renderMarketplaceInstallCard(card, req, cid, msgId) {
  if (!card || !req) return;
  const status = req.status || 'pending';
  const kind = req.kind === 'skill' ? 'skill' : 'agent';
  card.className = `marketplace-card chat-marketplace-request is-${status}`;
  card.dataset.marketplaceRequestId = String(req.request_id || '');
  card.dataset.marketplaceKind = kind;
  const name = req.name || req.id || '';
  const kindLabel = _marketplaceRequestKindLabel(kind);
  const statusLabel = _marketplaceRequestStatusLabel(status);
  // 技能安装请求卡不再展示版本号（与技能库/市场页口径一致）；智能体保留。
  const version = (req.version && kind !== 'skill') ? t('marketplace.version').replace('{version}', String(req.version)) : '';
  const lang = getLang();
  const descText = pickDesc(req, lang) || req.reason || '';
  const desc = descText ? `<div class="marketplace-card-desc">${escapeHtml(descText)}</div>` : '';
  const catLabel = _marketplaceRequestCategoryLabel(req.category, lang);
  const meta = [
    version ? `<span class="marketplace-card-chip is-version">${escapeHtml(version)}</span>` : '',
    catLabel ? `<span class="marketplace-card-chip">${escapeHtml(catLabel)}</span>` : '',
  ].filter(Boolean).join('');
  const error = req.error ? `<div class="chat-marketplace-request-error">${escapeHtml(req.error)}</div>` : '';
  const iconHtml = kind === 'agent'
    ? _marketplaceRequestAgentAvatarHtml(req)
    : '';
  const actions = status === 'pending'
    ? `<div class="marketplace-card-actions chat-marketplace-request-actions">
        ${uiButton({ label: t('marketplace_request.install'), role: 'primary', size: 'sm', attrs: { 'data-mp-decision': 'install' } })}
        ${uiButton({ label: t('marketplace_request.skip'), size: 'sm', attrs: { 'data-mp-decision': 'skip' } })}
      </div>`
    : `<div class="marketplace-card-actions chat-marketplace-request-actions">
        <span class="chat-marketplace-request-status">${escapeHtml(statusLabel)}</span>
      </div>`;
  card.innerHTML = `
    <div class="marketplace-card-header chat-marketplace-request-head">
      ${iconHtml}
      <div class="chat-marketplace-request-main">
        <div class="chat-marketplace-request-title-row">
          <span class="marketplace-card-name chat-marketplace-request-title">${escapeHtml(name)}</span>
          <span class="marketplace-card-chip chat-marketplace-request-kind">${escapeHtml(kindLabel)}</span>
        </div>
      </div>
    </div>
    ${desc}
    ${error}
    <div class="marketplace-card-footer chat-marketplace-request-footer">
      <div class="marketplace-card-meta">${meta}</div>
      ${actions}
    </div>
  `;

  const installBtn = card.querySelector('[data-mp-decision="install"]');
  const skipBtn = card.querySelector('[data-mp-decision="skip"]');
  if (installBtn) {
    installBtn.addEventListener('click', () => {
      _resolveMarketplaceInstallRequest(card, { ...req, kind }, cid, msgId, 'install');
    });
  }
  if (skipBtn) {
    skipBtn.addEventListener('click', () => {
      _resolveMarketplaceInstallRequest(card, { ...req, kind }, cid, msgId, 'skip');
    });
  }
  _hydrateMarketplaceRequestMeta(card, { ...req, kind }, cid, msgId);
}

/* ── 复盘卡（specs/015 US-704 / contracts/renderer-seams.md §一）─────────────
 * 三档措辞按主进程**始终下发**的 `expectedSource`（`user` / `inferred` / `none`）
 * 分档，不按"有没有 expectedResult"猜档：`none` 档省掉的是字段，而字段还在的档位
 * 不能被读成"用户做过预测"。把系统推断的预期说成用户自述，是这张卡最要命的失真。
 *
 * 这两个函数保持**自包含**（不借本文件里的其它函数/常量）：`kstar-review-card.test.ts`
 * 把它们从源码里切出来、单独喂进一个只有 t/escapeHtml/uiButton 的沙箱里真跑，
 * 引用外部名字会当场 ReferenceError——而那两条断言是锁定的，不许改。 */
function _renderKstarResultReviewCard(card, review) {
  if (!card || !review) return;
  const declaredSource = String(review.expectedSource || '');
  const expectedText = String(review.expectedResult || '').trim();
  // 判据：只认下发值。三档之外的取值说明这是本次扩展前落库的历史消息（当年没有这个
  // 字段），按旧版行为呈现：有正文就当用户说过的预期。
  const source = (declaredSource === 'user' || declaredSource === 'inferred' || declaredSource === 'none')
    ? declaredSource
    : (expectedText ? 'user' : 'none');
  // 只有用户确实说过的预期才展示；系统推断的预期不摆出来让用户核对。
  const hasExpected = source === 'user' && Boolean(expectedText);
  const status = String(review.status || 'pending');
  const disposed = status !== 'pending';
  card.dataset.busy = '';
  card.dataset.status = status;
  card.dataset.expectedSource = source;
  card.className = `chat-kstar-review chat-kstar-result-review is-${status}`;
  card.dataset.kstarReviewId = String(review.reviewId || '');
  const expected = hasExpected
    ? `<div class="chat-kstar-status"><strong>${escapeHtml(t('kstar.review.expected'))}</strong> ${escapeHtml(expectedText)}</div>`
    : '';
  const actual = review.actualResult
    ? `<div class="chat-kstar-status"><strong>${escapeHtml(t('kstar.review.actual'))}</strong> ${escapeHtml(review.actualResult)}</div>` : '';
  // 已处置态：控件留在原位但**禁用**（不是消失，用户回看时看得见自己处置过什么），
  // 并写明已记录。刷新/历史重放走同一条渲染路径（见 _mountKstarResultReviewCard）。
  const actions = disposed
    ? `<div class="chat-kstar-actions">
        ${uiButton({ label: t('kstar.review.confirm'), role: 'primary', size: 'sm', disabled: true, attrs: { 'data-kstar-result-action': 'confirm' } })}
        ${uiButton({ label: t('kstar.review.correct'), size: 'sm', disabled: true, attrs: { 'data-kstar-result-action': 'correct' } })}
      </div>
      <div class="chat-kstar-status">${escapeHtml(t('kstar.review.confirmed'))}</div>`
    : `<div class="chat-kstar-actions">
        ${uiButton({ label: t('kstar.review.confirm'), role: 'primary', size: 'sm', attrs: { 'data-kstar-result-action': 'confirm' } })}
        ${uiButton({ label: t('kstar.review.correct'), size: 'sm', attrs: { 'data-kstar-result-action': 'correct' } })}
      </div>`;
  card.innerHTML = `<div class="chat-kstar-title">${escapeHtml(t('kstar.review.card_title'))}</div>${expected}${actual}<div class="chat-kstar-status">${escapeHtml(t('kstar.review.feedback_use'))}</div>${actions}`;
  // 已处置的卡不再绑处置回调：按钮已 disabled，绑上也只是死按钮。
  if (disposed) return;
  for (const button of card.querySelectorAll('[data-kstar-result-action]')) {
    button.addEventListener('click', () => _resolveKstarResultReview(card, review, button.dataset.kstarResultAction));
  }
}

async function _resolveKstarResultReview(card, review, action) {
  if (!card || card.dataset.busy === '1') return;
  // 「没达到」先补一句原因；取消则保持待处理，不落任何判定。
  let verdict = 'met';
  let reason = '';
  if (action === 'correct') {
    const input = typeof uiPrompt === 'function'
      ? await uiPrompt(t('kstar.review.not_met_prompt'), '')
      : null;
    if (input === null || input === undefined) return;
    verdict = 'not_met';
    reason = String(input).trim().slice(0, 1000);
  }
  card.dataset.busy = '1';
  card.querySelectorAll('button').forEach((button) => { button.disabled = true; });
  try {
    const result = await window.cogseed.invoke('kstar.review.confirm', {
      episodeId: review.episodeId,
      verdict,
      ...(reason ? { reason } : {}),
    });
    if (!result?.ok) throw new Error(result?.error || 'kstar review confirmation failed');
    // 落终态后按「已处置」重绘：控件进禁用态 + 显示已记录（失败则回到可点，见 catch）。
    _renderKstarResultReviewCard(card, { ...review, status: 'confirmed' });
  } catch (error) {
    card.dataset.busy = '';
    card.querySelectorAll('button').forEach((button) => { button.disabled = false; });
    if (typeof uiAlert === 'function') await uiAlert((error && error.message) || String(error));
  }
}

function _mountKstarResultReviewCard(host, review) {
  if (!host || !review?.reviewId || !review?.episodeId) return;
  const selector = `.chat-kstar-result-review[data-kstar-review-id="${CSS.escape(String(review.reviewId))}"]`;
  // 一 reviewId 一卡：重复消息/重复渲染不挂第二张（与 :8937 的已挂守卫同一口径）。
  if (host.querySelector(selector)) return;
  const card = document.createElement('div');
  host.appendChild(card);
  _renderKstarResultReviewCard(card, review);
  // 消息载荷里没有处置状态，只有 review 记录里有：刷新/历史重放时补读一次，
  // 已处置的卡要**保持**已处置态（否则刷新一次就又能重复处置）。`confirmed`= 点了
  // 确认事实；`unknown`= 点了纠正说明（skip 落 unknown，见 task-closure.ts 的
  // confirmationReviewInput）——两者都已处置。正忙时不插手，免得把处置中的卡
  // 还原成可点。
  window.cogseed.invoke('kstar.review.read', { episodeId: review.episodeId }).then((result) => {
    const state = result?.review?.reviewState;
    if (card.dataset.busy === '1' || card.dataset.status !== 'pending') return;
    if (state === 'confirmed' || state === 'unknown') {
      _renderKstarResultReviewCard(card, { ...review, status: 'confirmed' });
    }
  }).catch(() => {});
}

function _wakeRequestHost(cid, options = {}) {
  if (!cid || cid !== currentCid) return null;
  const wrap = document.querySelector('#panel-conversation .chat-input-wrapper');
  if (!wrap) return null;
  let host = wrap.querySelector('.chat-wake-pending-host');
  if (host && host.dataset.cid !== cid) {
    host.remove();
    host = null;
    try { _updateChatInputReserve(); } catch (_) {}
  }
  if (!host && options.create !== false) {
    host = document.createElement('div');
    host.className = 'chat-wake-pending-host';
    host.dataset.cid = cid;
    host.setAttribute('role', 'region');
    host.setAttribute('aria-live', 'polite');
    const anchor = wrap.querySelector('.chat-input-area');
    wrap.insertBefore(host, anchor || wrap.firstChild);
    try { _updateChatInputReserve(); } catch (_) {}
  }
  return host || null;
}

async function _hydratePendingWakeRequests(cid) {
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/wake-requests`);
    const data = await res.json();
    if (!data?.ok || cid !== currentCid) return;
    const requests = Array.isArray(data.requests)
      ? data.requests.filter((request) => String(request?.status || 'pending') === 'pending')
      : [];
    _mountWakeRequestCards(_wakeRequestHost(cid, { create: requests.length > 0 }), { wake_requests: requests }, { cid, replace: true });
  } catch (err) {
    _convLog.warn('wake request hydration failed', (err && err.message) || String(err));
  }
}

function _wakeRequestSemanticKey(request) {
  return `${String(request?.agent_id || request?.agent_name || '')}::${String(request?.objective || '').trim().replace(/\s+/g, ' ')}`;
}

function _wakeRequestPreview(text, max = 120) {
  const normalized = String(text || '')
    .replace(/[#*_`>\[\]().-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function _renderWakeRequestCard(card, request, cid) {
  const status = String(request?.status || 'pending');
  const pending = status === 'pending';
  const agentName = String(request?.agent_name || request?.agent_id || t('chat.from_agent_unknown'));
  const objective = String(request?.objective || '');
  const preview = _wakeRequestPreview(objective) || t('p3394.wake.scope');
  const hasDetails = objective.trim().length > preview.replace(/…$/, '').length;
  const detailsOpen = card.dataset.detailsOpen === '1';
  card.className = `chat-wake-request is-${status}${detailsOpen ? ' is-expanded' : ''}`;
  card.dataset.wakeRequestId = String(request?.id || '');
  card.dataset.wakeRequestKey = _wakeRequestSemanticKey(request);
  card.innerHTML = `
    <div class="chat-wake-request-row">
      <div class="chat-wake-request-main">
        <div class="chat-wake-request-title"><span class="chat-wake-request-title-text">${escapeHtml(t('p3394.wake.title'))}</span><span class="chat-wake-request-agent">${escapeHtml(t('p3394.wake.agent', { name: agentName }))}</span></div>
        <div class="chat-wake-request-objective" title="${escapeHtml(objective)}">${escapeHtml(preview)}</div>
      </div>
      <div class="chat-wake-request-actions">
        ${hasDetails ? uiButton({ label: t(detailsOpen ? 'p3394.wake.details.hide' : 'p3394.wake.details.show'), size: 'sm', attrs: { 'data-wake-details': '' } }) : ''}
        ${pending ? `${uiButton({ label: t('p3394.wake.approve'), role: 'primary', size: 'sm', attrs: { 'data-wake-decision': 'approve' } })}${uiButton({ label: t('p3394.wake.reject'), size: 'sm', attrs: { 'data-wake-decision': 'reject' } })}` : `<span class="chat-wake-request-status">${escapeHtml(t(`p3394.wake.status.${status}`))}</span>`}
      </div>
    </div>
    ${detailsOpen ? `<div class="chat-wake-request-details">${escapeHtml(objective)}</div>` : ''}`;
  const detailsButton = card.querySelector('[data-wake-details]');
  if (detailsButton) {
    detailsButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      card.dataset.detailsOpen = detailsOpen ? '0' : '1';
      _renderWakeRequestCard(card, request, cid);
    });
  }
  for (const button of card.querySelectorAll('[data-wake-decision]')) {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      _resolveWakeRequest(card, request, cid, button.dataset.wakeDecision);
    });
  }
}

function _pruneWakeRequestHost(host) {
  if (!host) return;
  if (!host.querySelector('.chat-wake-request')) {
    host.remove();
    try { _updateChatInputReserve(); } catch (_) {}
  }
}

function _mountWakeRequestCards(host, message, opts = {}) {
  const cid = opts.cid || currentCid;
  if (!cid) return;
  if (!host) {
    if (opts.replace) _pruneWakeRequestHost(_wakeRequestHost(cid, { create: false }));
    return;
  }
  if (host.dataset.cid !== cid) return;
  const requestsByKey = new Map();
  for (const request of message.wake_requests || []) {
    if (!request?.id || String(request.status || 'pending') !== 'pending') continue;
    const key = _wakeRequestSemanticKey(request);
    if (!requestsByKey.has(key)) requestsByKey.set(key, request);
  }
  const requests = Array.from(requestsByKey.values());
  if (opts.replace) {
    const keepIds = new Set(requests.map((request) => String(request.id)));
    const keepKeys = new Set(requests.map((request) => _wakeRequestSemanticKey(request)));
    for (const existing of Array.from(host.querySelectorAll('.chat-wake-request[data-wake-request-id]'))) {
      const existingId = String(existing.dataset.wakeRequestId || '');
      const existingKey = String(existing.dataset.wakeRequestKey || '');
      if (!keepIds.has(existingId) && !keepKeys.has(existingKey)) existing.remove();
    }
  }
  const seenKeys = new Set();
  for (const existing of Array.from(host.querySelectorAll('.chat-wake-request[data-wake-request-id]'))) {
    const key = String(existing.dataset.wakeRequestKey || '');
    if (!key) continue;
    if (seenKeys.has(key)) existing.remove();
    else seenKeys.add(key);
  }
  for (const request of requests) {
    const key = _wakeRequestSemanticKey(request);
    const selector = `.chat-wake-request[data-wake-request-id="${CSS.escape(String(request.id))}"]`;
    const existing = host.querySelector(selector)
      || host.querySelector(`.chat-wake-request[data-wake-request-key="${CSS.escape(key)}"]`);
    if (existing) {
      _renderWakeRequestCard(existing, request, cid);
      continue;
    }
    const card = document.createElement('div');
    host.appendChild(card);
    _renderWakeRequestCard(card, request, cid);
  }
  _pruneWakeRequestHost(host);
  try { _updateChatInputReserve(); } catch (_) {}
}

async function _wakeRequestStillPending(cid, requestId) {
  // The card is not proof the request exists: `wake_requests` is frozen onto the
  // message record at creation, so a card outlives a request the backend no longer
  // has (another instance rewrote wake-state.json, or the request expired).
  // Unknown answers keep the card — never hide an approval that may still be live.
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/wake-requests`);
    const data = await res.json();
    if (!data?.ok || !Array.isArray(data.requests)) return true;
    return data.requests.some((candidate) => String(candidate?.id || '') === String(requestId)
      && String(candidate?.status || 'pending') === 'pending');
  } catch (err) {
    _convLog.warn('wake request refresh failed', (err && err.message) || String(err));
    return true;
  }
}

async function _resolveWakeRequest(card, request, cid, decision) {
  if (!card || card.dataset.busy === '1') return;
  card.dataset.busy = '1';
  for (const button of card.querySelectorAll('button')) button.disabled = true;
  const observer = decision === 'approve'
    ? _observeConversationRunFromPlanAction(cid, { attachExisting: true, allowWithController: true, source: 'wake_request_approve' })
    : null;
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/wake-requests/${encodeURIComponent(request.id)}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    });
    const data = await res.json();
    if (!data || data.ok === false) throw new Error(data?.error || 'wake decision failed');
    // 需求口径（2026-10-14 需求方）：批准之后这张卡就可以退场——授权已经生效，
    // 「点击生效了」的回执由工人气泡上的运行指示给出（过程徽章常显旋转/计时），
    // 留一张「已启动」的卡反而挡住输入区。拒绝没有别的信号能说明，保留定格回执
    // （已拒绝），否则用户点完就再无痕迹。
    const settled = data.request && typeof data.request === 'object'
      ? data.request
      : { ...request, status: decision === 'approve' ? 'approved' : 'rejected' };
    if (decision === 'approve') {
      card.remove();
      _pruneWakeRequestHost(_wakeRequestHost(cid, { create: false }));
    } else {
      card.dataset.busy = '';
      _renderWakeRequestCard(card, settled, cid);
    }
  } catch (err) {
    observer?.abort?.();
    _convLog.warn('wake decision failed', (err && err.message) || String(err));
    // Say what actually failed. A generic "processing failed" left the tester with
    // no way to tell a stale card from a real backend error (2026-10-21).
    const reason = String((err && err.message) || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!(await _wakeRequestStillPending(cid, request.id))) {
      // There is no such request any more: the card is a stale snapshot. Retire it
      // and let the live pending list re-align, instead of letting the user click a
      // permanently failing approval.
      card.remove();
      _pruneWakeRequestHost(_wakeRequestHost(cid, { create: false }));
      try { await uiAlert(reason ? t('p3394.wake.stale_reason', { reason }) : t('p3394.wake.stale')); } catch (_) {}
      void _hydratePendingWakeRequests(cid);
      return;
    }
    card.dataset.busy = '';
    for (const button of card.querySelectorAll('button')) button.disabled = false;
    try { await uiAlert(reason ? t('p3394.wake.failed_reason', { reason }) : t('p3394.wake.failed')); } catch (_) {}
  }
}

// ── 外接智能体「慢响应/不可用」切换卡 ─────────────────────────────────
// _EXT_SLOW_SWITCH_MS（2 分钟）无首条输出时出现（_armSlowSwitch →
// setTimeout → _showSlowSwitchCard）。复用批准唤醒卡的宿主位置与视觉；
// 按钮逻辑独立，避免与 wake 审批混用。
function _slowSwitchHost(cid, opts = {}) {
  if (!cid || cid !== currentCid) return null;
  const wrap = document.querySelector('#panel-conversation .chat-input-wrapper');
  if (!wrap) return null;
  let host = wrap.querySelector('.chat-slow-switch-host');
  if (host && (host.dataset.cid !== String(cid) || host.dataset.userId !== _slowSwitchUserId())) { host.remove(); host = null; }
  if (!host && opts.create !== false) {
    host = document.createElement('div');
    host.className = 'chat-slow-switch-host';
    host.dataset.cid = String(cid);
    host.dataset.userId = _slowSwitchUserId();
    const anchor = wrap.querySelector('.chat-input-area');
    wrap.insertBefore(host, anchor || wrap.firstChild);
    try { _updateChatInputReserve(); } catch (_) {}
  }
  return host;
}

// UI intent only: persisted failure messages and runtime task state stay owned
// by their existing stores. Retired exact turns cannot be reissued by late
// process/failure/timer callbacks, including same-CID reentry and new submits.
const _slowSwitchOwners = new Map();
const _slowSwitchRetiredTurns = new Set();
const _slowSwitchSources = new Map();
let _slowSwitchLifecycle = 0;
let _slowSwitchToken = 0;
const _slowSwitchStopScopes = new Map();
function _slowSwitchUserId() { return typeof currentUserId === 'string' ? currentUserId : ''; }
// Private UI provenance, captured before an async producer starts. It never
// enters an IPC payload. Producer identity remains the existing registry slot.
function _captureSlowSwitchEventScope(isProducerCurrent) {
  return Object.freeze({ userId: _slowSwitchUserId(), lifecycle: _slowSwitchLifecycle, isProducerCurrent });
}
function _slowSwitchEventScopeCurrent(scope) {
  return !!scope && scope.userId === _slowSwitchUserId() && scope.lifecycle === _slowSwitchLifecycle
    && (!scope.isProducerCurrent || scope.isProducerCurrent());
}
function _slowSwitchKey(cid, actorId, turnId, userId = _slowSwitchUserId()) { return JSON.stringify([userId, cid, actorId, turnId]); }
function _slowSwitchWatchKey(cid, actorId, userId = _slowSwitchUserId()) { return JSON.stringify([userId, cid, actorId]); }
function _slowSwitchOwnerCurrent(owner) {
  return !!owner && !owner.retired && _slowSwitchOwners.get(owner.cid) === owner
    && owner.userId === (typeof currentUserId === 'string' ? currentUserId : '')
    && owner.lifecycle === _slowSwitchLifecycle && owner.cid === currentCid
    && (typeof currentView === 'undefined' || currentView === 'conversation');
}
function _disposeSlowSwitchCard(card) {
  if (!card) return;
  for (const select of card._slowSelects || []) select.destroy();
  card._slowSelects = [];
  card.remove();
}
function _retireSlowSwitchIntent(cid, userId = _slowSwitchUserId()) {
  const owner = _slowSwitchOwners.get(cid);
  if (owner && owner.userId === userId) {
    owner.retired = true;
    _slowSwitchRetiredTurns.add(_slowSwitchKey(cid, owner.actorId, owner.turnId, owner.userId));
    _disposeSlowSwitchCard(owner.card);
    _slowSwitchOwners.delete(cid);
  }
  for (const [key, watch] of _extSlowWatch) {
    if (watch.cid !== cid || watch.userId !== userId) continue;
    _slowSwitchRetiredTurns.add(_slowSwitchKey(cid, watch.actorId, watch.turnId, watch.userId));
    if (watch.timer) clearTimeout(watch.timer);
    _extSlowWatch.delete(key);
  }
  const wrap = document.querySelector('#panel-conversation .chat-input-wrapper');
  const host = wrap?.querySelector('.chat-slow-switch-host');
  if (host?.dataset.cid === String(cid) && host.dataset.userId === userId) { host.remove(); try { _updateChatInputReserve(); } catch (_) {} }
}
function _resetSlowSwitchLifecycle() {
  _slowSwitchLifecycle += 1;
  // Account init may already have changed the current UID. Retire using the
  // identities captured by the old owner/watch, never the ambient new UID.
  for (const subject of [..._slowSwitchOwners.values(), ..._extSlowWatch.values()]) {
    if (subject.cid) _retireSlowSwitchIntent(subject.cid, subject.userId);
  }
  _slowSwitchSources.clear();
  for (const [cid, scope] of _slowSwitchStopScopes) {
    if (_slowSwitchEventScopeCurrent(scope)) continue;
    if (typeof conversationStopRequests !== 'undefined') conversationStopRequests.delete(cid);
    if (typeof unconfirmedConversationStops !== 'undefined') unconfirmedConversationStops.delete(cid);
    _slowSwitchStopScopes.delete(cid);
  }
}
function _observeSlowSwitchTurns(cid, turns, userId = _slowSwitchUserId()) {
  if (!Array.isArray(turns)) return;
  const owner = _slowSwitchOwners.get(cid);
  if (owner && owner.userId === userId) {
    // Snapshots aggregate workers/nested/backend turns. Coexisting turns are
    // not proof of a new user submit; preserve the exact owner while present.
    const exactPresent = turns.some(t => t?.actor === owner.actorId && String(t.turn_id || '') === owner.turnId);
    const sameActorReplacement = turns.some(t => t?.actor === owner.actorId && t?.turn_id && String(t.turn_id) !== owner.turnId);
    if (!exactPresent && sameActorReplacement) _retireSlowSwitchIntent(cid, owner.userId);
  }
  for (const turn of turns) {
    if (!turn?.actor || !turn?.turn_id || !turn?.msg_id) continue;
    _slowSwitchSources.set(_slowSwitchKey(cid, String(turn.actor), String(turn.turn_id), userId), String(turn.msg_id));
  }
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('cogseed:view-changed', event => {
    const target = event?.detail || {};
    // boot broadcasts the target BEFORE assigning currentCid.
    for (const subject of [..._slowSwitchOwners.values(), ..._extSlowWatch.values()]) {
      if (target.view !== 'conversation' || target.cid !== subject.cid) _retireSlowSwitchIntent(subject.cid, subject.userId);
    }
  });
  window.addEventListener('i18n-change', () => {
    for (const owner of _slowSwitchOwners.values()) {
      if (!_slowSwitchOwnerCurrent(owner) || owner.continuing) continue;
      const host = _slowSwitchHost(owner.cid, { create: false });
      if (host) { _disposeSlowSwitchCard(owner.card); _renderSlowSwitchCard(host, owner.cid, owner.actorId, owner.name, { ...owner, owner }); }
    }
  });
}

// Read only the proven original task. An exact runtime/source pointer may end
// early once its failure evidence is verified. Run-only uniqueness requires an
// exhausted bounded history; a cursor cycle/page-budget exhaustion is unknown.
async function _resolveSlowSwitchSource(owner) {
  if (!_slowSwitchOwnerCurrent(owner)) return '';
  let sourceId = owner.sourceMsgId || _slowSwitchSources.get(_slowSwitchKey(owner.cid, owner.actorId, owner.turnId, owner.userId)) || '';
  if (!sourceId && !owner.failureMsgId) {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(owner.cid)}/runtime`);
    if (!_slowSwitchOwnerCurrent(owner)) return '';
    const data = await res.json();
    if (!_slowSwitchOwnerCurrent(owner) || data?.ok === false) return '';
    const matches = (Array.isArray(data?.active_turns) ? data.active_turns : []).filter(t => t?.actor === owner.actorId && t?.turn_id === owner.turnId && t?.msg_id);
    if (matches.length !== 1) return '';
    sourceId = String(matches[0].msg_id);
  }
  const rows = new Map();
  const cursors = new Set();
  let cursor = null;
  for (let page = 0; page < 4; page += 1) {
    if (!_slowSwitchOwnerCurrent(owner)) return '';
    const res = await apiFetch(_historyRequestUrl(owner.cid, cursor, 100));
    if (!_slowSwitchOwnerCurrent(owner)) return '';
    const data = await res.json();
    if (!_slowSwitchOwnerCurrent(owner) || data?.ok !== true || !Array.isArray(data.history)) return '';
    for (const row of data.history) if (row?.id) rows.set(String(row.id), row);
    const failure = owner.failureMsgId ? rows.get(owner.failureMsgId) : null;
    let runId = owner.runId;
    if (failure) {
      if (failure.deleted_at || failure.from !== owner.actorId || String(failure.turn_id || '') !== owner.turnId
          || (runId && failure.run_id !== runId)
          || !(_isP3394GatewayErrorText(failure.text) || failure.terminal_status === 'failed' || failure.failure_kind)) return '';
      runId = String(failure.run_id || runId || '');
    }
    const failureVerified = !owner.failureMsgId || !!failure;
    const validUser = row => row?.from === 'user' && row.dispatch !== true && !row.deleted_at
      && String(row.text || '').trim() && (!runId || row.run_id === runId);
    if (sourceId && failureVerified) {
      const source = rows.get(sourceId);
      if (source) return validUser(source) ? String(source.text).trim() : '';
    }
    if (data.next_cursor === null) {
      if (sourceId || !failureVerified || !failure || !runId) return '';
      const users = [...rows.values()].filter(row => validUser(row) && row.run_id === runId);
      return users.length === 1 ? String(users[0].text).trim() : '';
    }
    if (!Number.isSafeInteger(data.next_cursor) || data.next_cursor < 0 || cursors.has(data.next_cursor)) return '';
    cursors.add(data.next_cursor); cursor = data.next_cursor;
  }
  return '';
}

function _pruneSlowSwitchHost(host) {
  if (!host) return;
  if (!host.querySelector('.chat-slow-switch')) {
    host.remove();
    try { _updateChatInputReserve(); } catch (_) {}
  }
}

function _renderSlowSwitchCard(host, cid, actorId, name, opts = {}) {
  const candidates = _externalSwitchCandidates(actorId);
  const prior = _slowSwitchOwners.get(cid);
  if (prior && !opts.owner) { prior.retired = true; _disposeSlowSwitchCard(prior.card); }
  const owner = opts.owner || {
    cid, actorId: String(actorId || ''), turnId: String(opts.turnId || ''),
    userId: _slowSwitchUserId(), lifecycle: _slowSwitchLifecycle,
    token: ++_slowSwitchToken, name: name || actorId, reason: opts.reason, detail: opts.detail,
    sourceMsgId: String(opts.sourceMsgId || _slowSwitchSources.get(_slowSwitchKey(cid, actorId, String(opts.turnId || ''))) || ''),
    failureMsgId: String(opts.failureMsgId || ''), runId: String(opts.runId || ''),
    selectedTarget: candidates[0]?.agentId || '', retired: false, continuing: false,
  };
  _slowSwitchOwners.set(cid, owner);
  host.innerHTML = '';
  const card = document.createElement('div');
  card.className = 'chat-slow-switch';
  card.dataset.cid = String(cid);
  card._slowSwitchOwner = owner; owner.card = card;
  card.dataset.actorId = String(actorId || '');
  card.dataset.turnId = String(opts.turnId || '');
  card.dataset.reason = opts.reason === 'failed' ? 'failed' : 'slow';
  const displayName = name || _knownGroupActorLabel(cid, actorId) || actorId;
  const reason = opts.reason === 'failed' ? 'failed' : 'slow';
  const detail = String(opts.detail || '').trim();
  const titleKey = reason === 'failed' ? 'p3394.slow.title_failed' : 'p3394.slow.title';
  const bodyKey = reason === 'failed' ? 'p3394.slow.body_failed' : 'p3394.slow.body';
  const selectId = `slow-switch-target-${owner.token}`;
  const optionsHtml = candidates.length ? uiSelect({ id: selectId,
    ariaLabel: t('p3394.slow.dropdown_label'), value: owner.selectedTarget,
    options: candidates.map(c => ({ value: c.agentId, label: c.name })),
  }) : '';
  const detailHtml = (reason === 'failed' && detail)
    ? `<div class="chat-slow-switch-detail">${escapeHtml(detail.length > 160 ? detail.slice(0, 160) + '…' : detail)}</div>`
    : '';
  card.innerHTML = `
    <div class="chat-slow-switch-row">
      <div class="chat-slow-switch-main">
        <div class="chat-slow-switch-title">${escapeHtml(t(titleKey))}</div>
        <div class="chat-slow-switch-body">${escapeHtml(t(bodyKey, { name: displayName }))}</div>
        ${detailHtml}
        ${candidates.length ? `<div class="chat-slow-switch-pick"><span class="chat-slow-switch-pick-label">${escapeHtml(t('p3394.slow.dropdown_label'))}</span>${optionsHtml}</div>` : ''}
      </div>
      <div class="chat-slow-switch-actions">
        ${candidates.length ? uiButton({ label: t('p3394.slow.switch'), role: 'primary', size: 'sm', attrs: { 'data-slow-decision': 'switch' } }) : ''}
        ${uiButton({ label: t('p3394.slow.wait'), size: 'sm', attrs: { 'data-slow-decision': 'wait' } })}
      </div>
    </div>`;
  for (const button of card.querySelectorAll('[data-slow-decision]')) {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const targetAgentId = button.dataset.slowDecision === 'switch' ? owner.selectedTarget : '';
      void _resolveSlowSwitchDecision(card, cid, actorId, button.dataset.slowDecision, targetAgentId);
    });
  }
  host.appendChild(card);
  card._slowSelects = hydrateUiFormSelects(card, { [selectId]: value => {
    if (_slowSwitchOwnerCurrent(owner) && !owner.continuing) owner.selectedTarget = String(value || '');
  } }) || [];
  _pruneSlowSwitchHost(host);
}

async function _showSlowSwitchCard(cid, actorId, turnId, name, opts = {}) {
  if (!_slowSwitchEventScopeCurrent(opts.slowSwitchScope)) return;
  const userId = opts.userId ?? _slowSwitchUserId();
  if (userId !== _slowSwitchUserId() || (opts.lifecycle !== undefined && opts.lifecycle !== _slowSwitchLifecycle)) return;
  if (!cid || cid !== currentCid || _slowSwitchRetiredTurns.has(_slowSwitchKey(cid, actorId, String(turnId || ''), userId))) return;
  const prior = _slowSwitchOwners.get(cid);
  if (prior && prior.userId !== userId) _retireSlowSwitchIntent(cid, prior.userId);
  if (_slowSwitchOwners.get(cid)?.continuing) return;
  const host = _slowSwitchHost(cid);
  if (!host) return;
  const watch = _extSlowWatch.get(_slowSwitchWatchKey(cid, actorId, userId));
  if (watch && (String(watch.turnId || '') !== String(turnId || '')
      || (watch.ended && opts.reason !== 'failed'))) return;
  const existing = host.querySelector(`.chat-slow-switch[data-actor-id="${CSS.escape(String(actorId || ''))}"]`);
  if (existing && existing.dataset.turnId === String(turnId || '') && existing.dataset.reason === (opts.reason || 'slow')) return;
  _renderSlowSwitchCard(host, cid, actorId, name, { ...opts, turnId });
  _convLog.info('external agent slow switch card shown', { cid, actorId, name, reason: opts.reason || 'slow' });
}

/** 切换决策：switch → 中止旧 turn + 用目标外部智能体重建并重发同一任务；
 *  wait → 仅关闭提示卡（保留旧 turn 等待）。 */
async function _resolveSlowSwitchDecision(card, cid, actorId, decision, targetAgentId) {
  const owner = card?._slowSwitchOwner;
  if (!card || card.dataset.busy === '1' || card.isConnected === false
      || !_slowSwitchOwnerCurrent(owner) || owner.cid !== cid || owner.actorId !== actorId) return;
  if (decision === 'wait') { _retireSlowSwitchIntent(cid); return; }
  const targetCurrent = () => _externalSwitchCandidates(actorId).some(c => c.agentId === targetAgentId);
  if (decision !== 'switch' || !targetAgentId || !targetCurrent()) return;
  card.dataset.busy = '1';
  for (const button of card.querySelectorAll('button')) button.disabled = true;
  try {
    const task = await _resolveSlowSwitchSource(owner);
    if (!_slowSwitchOwnerCurrent(owner) || !targetCurrent()) return;
    if (!task) { uiToast(t('p3394.slow.no_task')); return; }
    const targetName = _knownGroupActorLabel(cid, targetAgentId) || targetAgentId;
    const rebuilt = _rebuildSwitchMessage(task, targetName);
    if (!rebuilt) return;
    owner.continuing = true;
    // The abort removes its own DOM. Only this captured owner may survive
    // that cleanup; navigation/account/new-submit still retire it normally.
    const stopped = await abortConvStream(cid, { slowSwitchOwner: owner });
    if (!_slowSwitchOwnerCurrent(owner) || stopped !== true || !targetCurrent()) return;
    const idle = await _waitForConversationIdle(cid, 2500);
    if (!_slowSwitchOwnerCurrent(owner) || !idle || !targetCurrent()) return;
    _dropStaleSwitchRecipient(cid, actorId);
    if (!_slowSwitchOwnerCurrent(owner)) return;
    uiToast(t('p3394.slow.switching', { from: owner.name, to: targetName }));
    await sendInConversation(cid, rebuilt, { recipient_agent_id: targetAgentId, recipient_origin: 'user_selection' },
      { agent_id: targetAgentId, queueIfBusy: false, slowSwitchOwner: owner });
    if (!_slowSwitchOwnerCurrent(owner)) return;
  } catch (err) {
    if (_slowSwitchOwnerCurrent(owner)) _convLog.warn('slow switch resolution failed', err && err.message ? err.message : String(err));
  } finally {
    if (_slowSwitchOwners.get(cid) === owner) _retireSlowSwitchIntent(cid, owner.userId);
  }
}

/** 等待会话发送状态空闲（abort 后的 pendingConvs / busy 清空），
 *  让切换重发能立即走「发送」而非「排队」。返回是否及时空闲。 */
function _waitForConversationIdle(cid, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      try {
        if (!isConvPending(cid) && !(messageQueues.get(cid) || []).length) return resolve(true);
      } catch (_) { /* state helpers may be unmapped in tests */ }
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, 80);
    };
    check();
  });
}

// abort / 刷新时清理慢切换 watch，避免悬空定时器与残留卡。
function _cleanupSlowSwitchForCid(cid, opts = {}) {
  const owner = opts.slowSwitchOwner;
  if (!owner || !_slowSwitchOwnerCurrent(owner)) { _retireSlowSwitchIntent(cid); return; }
  _pruneAllSlowSwitches(cid, owner.userId);
  _disposeSlowSwitchCard(owner.card);
  const host = _slowSwitchHost(cid, { create: false });
  if (host) { host.innerHTML = ''; _pruneSlowSwitchHost(host); }
}


// 9.1 统一框架 · 中间区紧凑结果块（恢复自 e88275e1）：
// 静态版结果块 HTML（用于 appendChatMessage 的字符串组合路径），供 Evidence /
// Receipt 等内联内容使用；动态挂载用 _mountCompactResultBlock。
function _compactResultBlockHtml(opts = {}) {
  const icon = _uiIconHtml(opts.icon || 'box', 'chat-result-block-icon-svg');
  const countHtml = opts.count ? `<span class="chat-result-block-count">${escapeHtml(String(opts.count))}</span>` : '';
  return `<details class="chat-result-block${opts.open ? ' is-open' : ''}"${opts.open ? ' open' : ''}>
    <summary class="chat-result-block-head">
      <span class="chat-result-block-icon">${icon || ''}</span>
      <span class="chat-result-block-label">${escapeHtml(opts.label || '')}</span>
      ${countHtml}
      <span class="chat-result-block-caret" aria-hidden="true">${_uiIconHtml('chevron-right', 'chat-result-block-caret-svg') || ''}</span>
    </summary>
    <div class="chat-result-block-body">${opts.bodyHtml || ''}</div>
  </details>`;
}

function _mountCompactResultBlock(host, opts = {}) {
  if (!host) return null;
  const details = document.createElement('details');
  details.className = 'chat-result-block';
  if (opts.open) {
    details.open = true;
    details.classList.add('is-open');
  }
  const icon = _uiIconHtml(opts.icon || 'box', 'chat-result-block-icon-svg');
  const countHtml = opts.count ? `<span class="chat-result-block-count">${escapeHtml(String(opts.count))}</span>` : '';
  details.innerHTML = `
    <summary class="chat-result-block-head">
      <span class="chat-result-block-icon">${icon || ''}</span>
      <span class="chat-result-block-label">${escapeHtml(opts.label || '')}</span>
      ${countHtml}
      <span class="chat-result-block-caret" aria-hidden="true">${_uiIconHtml('chevron-right', 'chat-result-block-caret-svg') || ''}</span>
    </summary>
    <div class="chat-result-block-body"></div>
  `;
  host.appendChild(details);
  // 图标占位统一由 icons.js 水合机制填充。
  if (typeof window.hydrateUiIcons === 'function') window.hydrateUiIcons(details);
  return details.querySelector('.chat-result-block-body');
}

function _mountMarketplaceInstallRequests(host, msgDiv, message, opts) {
  const cid = opts.cid || currentCid;
  if (!cid || !host || !message) return;
  const msgId = msgDiv.dataset.msgId || message._msg_id || '';
  if (!msgId) return;
  const requests = Array.isArray(message.marketplace_requests) ? message.marketplace_requests : [];
  for (const req of requests) {
    if (!req || !req.request_id) continue;
    const selector = `.chat-marketplace-request[data-marketplace-request-id="${CSS.escape(String(req.request_id))}"]`;
    if (host.querySelector(selector)) continue;
    const card = document.createElement('div');
    host.appendChild(card);
    _renderMarketplaceInstallCard(card, req, cid, msgId);
  }
}

async function _resolveMarketplaceInstallRequest(card, req, cid, msgId, decision) {
  if (!card || card.dataset.busy === '1') return;
  _setMarketplaceCardBusy(card, true);
  const installBtn = card.querySelector('[data-mp-decision="install"]');
  if (decision === 'install' && installBtn) installBtn.textContent = t('marketplace.installing');
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/marketplace-install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgId, requestId: req.request_id, decision }),
    });
    const data = await res.json();
    if (!data || data.ok === false) {
      throw new Error((data && data.error) || 'marketplace install request failed');
    }
    const updated = data.request || { ...req, status: decision === 'install' ? 'installed' : 'skipped' };
    _renderMarketplaceInstallCard(card, updated, cid, msgId);
    if (updated.status === 'failed') {
      _marketplaceTrackInstallFailure(req, data.install_error);
    }
    if (updated.status === 'installed') {
      if (updated.kind === 'agent') { try { loadAgents?.(true); } catch (_) {} }
      else if (typeof loadSkills === 'function') { try { loadSkills(true); } catch (_) {} }
    }
    const submissionText = data.submission && data.submission.text;
    if (submissionText) await sendInCurrentConversation(submissionText);
  } catch (err) {
    _setMarketplaceCardBusy(card, false);
    const reason = (err && err.message) || String(err);
    _convLog.warn('marketplace install request failed', reason);
    try { await uiAlert(_marketplaceInstallFailedText(req.kind, req.name || req.id, reason)); } catch (_) {}
  }
}

// Insert a "process info" block above the assistant bubble content
// using the items we stored at stream time. Collapsed by default so
// old threads stay tidy; the user can click ▶ to expand. Exception:
// when the bubble's text body has no real reply (only the "(stopped)"
// abort placeholder or empty content for a turn that never produced
// final text), the process trail IS the content — auto-open it so
// refreshing doesn't appear to erase what the user already watched
// stream in (tool calls / progress lines).
function _renderPersistedProcess(msgDiv, items, { expanded = false } = {}) {
  const bubble = msgDiv.querySelector('.chat-bubble');
  if (!bubble) return;
  // 2026-09-11 需求变更：过程轨迹不再用 details 折叠卡容器包裹，改普通
  // div 平铺纯文本行（与流式路径同形态）。expanded 参数保留签名兼容但
  // 平铺恒显，无折叠语义。
  void expanded;
  const details = document.createElement('div');
  details.className = 'stream-process';
  details.innerHTML = '<div class="stream-process-body"></div>';
  const body = details.querySelector('.stream-process-body');
  for (const item of items) {
    let text = '';
    const itemEvent = item && item.type === 'event'
      ? item.event
      : (item && item.type === 'progress' ? item.event : null);
    if (item && item.type === 'progress') {
      // 工具调用/思考等结构化事件优先走事件词表（带参数预览/时长/i18n），
      // 网关的降级纯文本仅在无事件时兜底。
      const preferEventText = itemEvent && ['context', 'compaction', 'runtime', 'tool', 'item'].includes(itemEvent.stream);
      text = (preferEventText ? _formatEventLine(itemEvent) : '')
        || item.text
        || (itemEvent ? _formatEventLine(itemEvent) : '')
        || '';
    } else if (item && item.type === 'event') text = _formatEventLine(item.event) || '';
    if (!text) continue;
    const line = document.createElement('div');
    const kind = itemEvent
      ? _eventProcessKind(itemEvent, text)
      : _processKindOf(text);
    line.className = 'stream-process-line' + (kind ? ' kind-' + kind : '');
    _setProcessLineContent(line, text, kind);
    body.appendChild(line);
  }
  if (body.childElementCount === 0) return;  // nothing renderable
  bubble.insertBefore(details, bubble.firstChild);
}

// ─── Quote-reply (per-cid) ───────────────────────────────────────────────
// Clicking quote on assistant bubbles appends their text + chip-tracked
// produced files to a per-cid collection. The collection renders above the
// textarea, supports per-item removal, and is persisted with the destination
// task's draft. On send it travels as structured `references`; the legacy
// markdown serializer remains below only for old queued/tested draft shapes.
// Routing reuses the existing recipient picker — quote does NOT change the
// recipient.
//
// Why dataset-driven: produced[] sits on the message object during render but
// the bubble action row only sees `msgDiv` + a getContent closure. Putting
// produced on `msgDiv.dataset.produced` (set in appendChatMessage and the
// stream-finalize path) lets the quote handler stay zero-arg without
// plumbing message into every _attachBubbleArchiveBtn call site.
//
// `_quotesByCid` itself is declared early (above `_recipientByCid`'s neighbour
// block) so the DOMContentLoaded init can call _renderQuotePreview before
// this section evaluates without hitting a TDZ.

function _quoteIdentity(payload) {
  if (!payload) return '';
  const msgId = String(payload.msgId || '');
  const sourceCid = String(payload.sourceCid || '');
  if (msgId) return `id:${sourceCid}:${msgId}`;
  return `content:${String(payload.fromActor || '')}\n${String(payload.text || '')}\n${JSON.stringify(payload.produced || [])}`;
}

function _conversationTitleForCid(cid) {
  const conv = Array.isArray(conversations)
    ? conversations.find((item) => item && item.conversation_id === cid)
    : null;
  return (conv && conv.title) || t('chat.reference_unknown_task');
}

function _referenceDisplayName(ref) {
  if (!ref) return t('chat.from_agent_unknown');
  const actor = ref.from_actor || ref.fromActor || '';
  if (actor === 'user') return t('chat.from_user');
  if (actor === 'commander') return t('chat.from_commander');
  return ref.from_name || ref.fromName || _groupActorLabel(actor) || t('chat.from_agent_unknown');
}

function _quotePreviewAttribution(quote, targetCid) {
  const fromName = _referenceDisplayName(quote);
  const sourceCid = String(quote?.sourceCid || '');
  if (!sourceCid || sourceCid === String(targetCid || '')) {
    return t('chat.quote_from', { name: fromName });
  }
  const sourceTitle = quote.sourceTitle || _conversationTitleForCid(sourceCid);
  return t('chat.reference_from_task', { title: sourceTitle, name: fromName });
}

/** 发送后即时反馈：把当前会话 task_references 注入刚发送的 user 气泡（轻量「引用」条）。
 *  服务端消息随后经历史重载会显示完整的引用 bundle；此条先保证立即可见。 */
function _injectUserTaskRefFeedback(userMsgEl, cid) {
  if (!userMsgEl || !cid || userMsgEl.dataset.taskRefFeedback === '1') return;
  userMsgEl.dataset.taskRefFeedback = '1';
  try {
    window.cogseed.invoke('conversations.taskRefs.list', { cid }).then((res) => {
      try {
        if (!res || userMsgEl.isConnected === false) return;
        const refs = Array.isArray(res.references) ? res.references : [];
        if (!refs.length) return;
        const bubble = userMsgEl.querySelector('.chat-bubble');
        if (!bubble) return;
        const strip = document.createElement('div');
        strip.className = 'chat-taskref-inline';
        const items = refs.map((r) => t('chat.taskref_inline_item', {
          kind: r.kind === 'asset' ? t('agent_picker.ref_asset', '资产') : t('agent_picker.ref_artifact', '产物'),
          name: r.name || '',
        })).join(t('common.list_separator'));
        strip.textContent = t('chat.taskref_inline_summary', { items });
        bubble.insertBefore(strip, bubble.firstChild);
      } catch (_) {}
    }).catch(() => {});
  } catch (_) {}
}

/** 空间任务引用（@ 资产）可见反馈：一行「引用资产」chips（资产不污染用户可见文本，
 *  但 UI 必须让用户看到引用已随消息发出）。 */
function _renderSpaceAssetRefsHtml(refs) {
  const items = Array.isArray(refs) ? refs.slice(0, 12) : [];
  if (!items.length) return '';
  return `<div class="chat-space-asset-refs"><span class="chat-space-asset-refs-label">${escapeHtml(t('chat.space_asset_refs_label', '引用资产'))}</span>${items.map((r) => {
    const name = (r && r.name) || '';
    if (!name) return '';
    const assetType = String((r && r.asset_type) || '');
    const label = assetType ? t('chat.space_asset_ref_with_type', { name, type: assetType }) : name;
    return `<span class="chat-space-asset-ref-chip" title="${escapeHtml(assetType || t('chat.space_asset_ref_title'))}">${escapeHtml(label)}</span>`;
  }).join('')}</div>`;
}

function _renderMessageReferencesHtml(references) {
  const refs = Array.isArray(references) ? references.slice(0, 20) : [];
  if (!refs.length) return '';
  const sourceTitle = refs[0].source_title || t('chat.reference_unknown_task');
  const title = t('chat.reference_bundle_title', { title: sourceTitle });
  const rows = refs.map((ref) => {
    const name = _referenceDisplayName(ref);
    const text = String(ref.text || '').replace(/\s+/g, ' ').trim();
    return `<div class="chat-reference-message">
      <span class="chat-reference-author">${escapeHtml(name)}</span>
      <span class="chat-reference-text">${escapeHtml(text)}</span>
    </div>`;
  }).join('');
  const attachmentFiles = refs.flatMap((ref) => (Array.isArray(ref.attachments) ? ref.attachments : [])
    .map((attachment) => ({
      name: typeof attachment === 'string' ? attachment : attachment?.name,
      sourceCid: ref.source_cid || '',
    })))
    .filter((item) => item.name && item.sourceCid)
    .slice(0, 20)
    .map((item) => `<button type="button" class="chat-reference-file is-attachment" data-attach-name="${escapeHtml(item.name)}" data-attach-cid="${escapeHtml(item.sourceCid)}" title="${escapeHtml(item.name)}">${_chatFileIconHtml(item.name)}<span>${escapeHtml(item.name)}</span></button>`)
    .join('');
  const producedFiles = refs.flatMap((ref) => Array.isArray(ref.produced) ? ref.produced : [])
    .slice(0, Math.max(0, 20 - refs.reduce((count, ref) => count + (ref.attachments?.length || 0), 0)))
    .map((file) => {
      const base = String(file || '').split(/[\\/]/).pop() || file;
      return `<span class="chat-reference-file">${_chatFileIconHtml(base)}<span>${escapeHtml(base)}</span></span>`;
  }).join('');
  const files = `${attachmentFiles}${producedFiles}`;
  return `<div class="chat-reference-bundle">
    <div class="chat-reference-title">${escapeHtml(title)}</div>
    <div class="chat-reference-list">${rows}</div>
    ${files ? `<div class="chat-reference-files">${files}</div>` : ''}
  </div>`;
}

function _hydrateMessageReferenceFiles(msgDiv) {
  msgDiv.querySelectorAll('.chat-reference-file.is-attachment[data-attach-name][data-attach-cid]').forEach((chip) => {
    if (chip.dataset.bound === '1') return;
    chip.dataset.bound = '1';
    chip.addEventListener('click', async (event) => {
      event.stopPropagation();
      const name = chip.dataset.attachName || '';
      const cid = chip.dataset.attachCid || '';
      if (!name || !cid || typeof openChatFileViewer !== 'function') return;
      try {
        const result = await window.cogseed.invoke('attachments.absPath', { cid, name });
        if (!result?.ok || !result.path) {
          _showFileMissingToast(name);
          return;
        }
        openChatFileViewer(result.path, name, { cid });
      } catch (_) { _showFileMissingToast(name); }
    });
  });
}

function _addQuote(cid, payload) {
  if (!cid || !payload) return false;
  const quotes = _quotesByCid.get(cid) || [];
  const sourceCid = payload.sourceCid || currentCid || '';
  const identity = _quoteIdentity({ ...payload, sourceCid });
  if (quotes.some((quote) => _quoteIdentity(quote) === identity)) return false;
  _quotesByCid.set(cid, quotes.concat({
    ...payload,
    sourceCid,
    sourceTitle: payload.sourceTitle || (
      typeof _conversationTitleForCid === 'function'
        ? _conversationTitleForCid(payload.sourceCid || currentCid || '')
        : ''
    ),
    attachments: Array.isArray(payload.attachments) ? payload.attachments.slice() : [],
    references: Array.isArray(payload.references) ? payload.references.slice(0, 20) : [],
    referenceCount: Math.max(0, Number(payload.referenceCount) || payload.references?.length || 0),
    produced: Array.isArray(payload.produced) ? payload.produced.slice() : [],
  }));
  if (typeof _markA2AComposerChanged === 'function') {
    _markA2AComposerChanged(cid === DRAFT_CID ? 'new-chat' : 'conversation', cid);
  }
  if (typeof _persistQuoteDraft === 'function') _persistQuoteDraft(cid);
  _renderQuotePreview(cid);
  return true;
}

function _removeQuoteAt(cid, index) {
  if (!cid) return;
  const quotes = _quotesByCid.get(cid) || [];
  if (!Number.isInteger(index) || index < 0 || index >= quotes.length) return;
  const next = quotes.filter((_, quoteIndex) => quoteIndex !== index);
  if (next.length) _quotesByCid.set(cid, next);
  else _quotesByCid.delete(cid);
  if (typeof _markA2AComposerChanged === 'function') {
    _markA2AComposerChanged(cid === DRAFT_CID ? 'new-chat' : 'conversation', cid);
  }
  if (typeof _persistQuoteDraft === 'function') _persistQuoteDraft(cid);
  _renderQuotePreview(cid);
}
function _getQuotes(cid) { return cid ? _quotesByCid.get(cid) || [] : []; }
function _clearQuotes(cid) {
  if (!cid) return;
  _quotesByCid.delete(cid);
  if (typeof _markA2AComposerChanged === 'function') {
    _markA2AComposerChanged(cid === DRAFT_CID ? 'new-chat' : 'conversation', cid);
  }
  if (typeof _persistQuoteDraft === 'function') _persistQuoteDraft(cid);
  _renderQuotePreview(cid);
}

function _quotePreviewTarget(cid = currentCid) {
  if (cid === DRAFT_CID) return { cid, id: 'new-chat-quote-preview' };
  if (String(cid || '').startsWith('projchat-')) return { cid, id: 'project-chat-quote-preview' };
  if (!cid || cid !== currentCid) return null;
  return { cid, id: 'chat-quote-preview' };
}

// Render (or hide) the matching conversation, commander-draft, or project-
// draft preview. Idempotent — safe on view changes and quote mutations.
function _renderQuotePreview(cid = currentCid) {
  const target = _quotePreviewTarget(cid);
  if (!target) return;
  const wrap = document.getElementById(target.id);
  if (!wrap) return;
  const quotes = _getQuotes(target.cid);
  if (!quotes.length) {
    wrap.style.display = 'none';
    wrap.innerHTML = '';
    if (target.id === 'chat-quote-preview') _updateChatInputReserve();
    return;
  }
  wrap.innerHTML = quotes.map((q, index) => {
    // Resolve attribution at render time so agent renames flow through;
    // retain the click-time snapshot if the actor was deleted after capture.
    const attribution = _quotePreviewAttribution(q, target.cid);
    const fileChips = (q.produced || []).map((p) => {
      const base = String(p || '').split(/[\\/]/).pop() || p;
      return `<span class="chat-quote-file" title="${escapeHtml(p)}">${_chatFileIconHtml(base)}<span class="chat-quote-file-label">${escapeHtml(base)}</span></span>`;
    }).concat((q.attachments || []).map((attachment) => {
      const name = typeof attachment === 'string' ? attachment : attachment?.name;
      return name ? `<span class="chat-quote-file" title="${escapeHtml(name)}">${_chatFileIconHtml(name)}<span class="chat-quote-file-label">${escapeHtml(name)}</span></span>` : '';
    })).join('');
    return `<div class="chat-quote-item">
      <div class="chat-quote-header">
        <span class="chat-quote-from">${escapeHtml(attribution)}</span>
        ${uiIconButton({ label: t('chat.quote_remove_title'), icon: 'x', className: 'chat-quote-close', attrs: { 'data-quote-index': index } })}
      </div>
      <div class="chat-quote-body">${escapeHtml(String(q.text || ''))}</div>
      ${q.referenceCount ? `<div class="chat-quote-nested">${escapeHtml(t('chat.quote_includes_references', { count: q.referenceCount }))}</div>` : ''}
      ${fileChips ? `<div class="chat-quote-files">${fileChips}</div>` : ''}
    </div>`;
  }).join('');
  wrap.style.display = '';
  if (target.id === 'chat-quote-preview') _updateChatInputReserve();
  wrap.querySelectorAll('.chat-quote-close').forEach((closeBtn) => {
    closeBtn.addEventListener('click', () => {
      _removeQuoteAt(target.cid, Number(closeBtn.dataset.quoteIndex));
    });
  });
}

// Prepend active quotes as markdown blockquotes so the receiving agent sees
// them in the inbound message body (no special parsing needed). File paths
// land as absolute paths — same shape `produced[]` already stores; the agent
// can `read_file('<abs>')` directly without any cwd assumptions.
//
// **No `Quoted from @<sender>` attribution line in the persisted text.**
// Earlier versions prefixed the block with `> **Quoted from @<name>:**` for
// context, but `bus.ts::resolveRecipients` scans the message body for
// `@<token>` mentions (including aliases `@指挥官` / `@user`) and
// union-routes to every match — so the attribution `@<sender>` was being
// parsed as a second recipient, re-triggering the original agent / commander
// on every quote-forward. The sender's name is still shown in the input-area
// preview (renderer-only, never serialised), which is enough context for the
// user pressing send.
function applyQuotePrefix(raw, target) {
  if (target !== 'conversation') return raw;
  const quotes = _getQuotes(currentCid);
  if (!quotes.length) return raw;
  const blocks = quotes.map((q) => {
    const bodyLines = String(q.text || '').split('\n').map((l) => `> ${l}`).join('\n');
    if (!Array.isArray(q.produced) || !q.produced.length) return bodyLines;
    const filesHead = t('chat.quote_files_label');
    const fileLines = q.produced.map((p) => `> - \`${p}\``).join('\n');
    return `${bodyLines}\n>\n> ${filesHead}\n${fileLines}`;
  });
  const block = blocks.join('\n\n');
  return raw ? `${block}\n\n${raw}` : block;
}

function _referenceSnapshotsForQuotes(quotes) {
  const out = [];
  const seen = new Set();
  const push = (ref) => {
    if (!ref?.source_cid || !ref?.source_msg_id || out.length >= 20) return;
    const identity = `${ref.source_cid}:${ref.source_msg_id}`;
    if (seen.has(identity)) return;
    seen.add(identity);
    out.push(ref);
  };
  for (const quote of Array.isArray(quotes) ? quotes : []) {
    push({
      source_cid: quote.sourceCid || '',
      source_title: quote.sourceTitle || _conversationTitleForCid(quote.sourceCid || ''),
      source_msg_id: quote.msgId || '',
      from_actor: quote.fromActor || '',
      ...(quote.fromName ? { from_name: quote.fromName } : {}),
      source_ts: quote.ts || '',
      text: quote.text || '',
      ...(quote.attachments?.length ? { attachments: quote.attachments.slice() } : {}),
      ...(quote.produced?.length ? { produced: quote.produced.slice() } : {}),
    });
    for (const nested of quote.references || []) push(nested);
  }
  return out;
}

function _messageTextForActions(msgDiv, fallback = '') {
  const text = String(fallback || '');
  if (text && !text.startsWith('<')) return text;
  const bubble = msgDiv && msgDiv.querySelector ? msgDiv.querySelector('.chat-bubble') : null;
  return (bubble && bubble.textContent ? bubble.textContent : text).trim();
}

function _textFromBubbleWithout(msgDiv, selectors) {
  const bubble = msgDiv && msgDiv.querySelector ? msgDiv.querySelector('.chat-bubble') : null;
  if (!bubble) return '';
  const clone = bubble.cloneNode(true);
  clone.querySelectorAll(selectors).forEach((el) => el.remove());
  return _normalizeFeedbackFieldText(clone.textContent || '');
}

function _failedAssistantErrorText(msgDiv) {
  const bubble = msgDiv && msgDiv.querySelector ? msgDiv.querySelector('.chat-bubble') : null;
  if (!bubble) return '';
  const errorLines = Array.from(bubble.querySelectorAll('.msg-error'))
    .map((el) => _normalizeFeedbackFieldText(el.textContent || ''))
    .filter(Boolean);
  if (errorLines.length) return errorLines.join('\n');

  const explicitFailureLines = Array.from(bubble.querySelectorAll('[style*="var(--danger)"]'))
    .map((el) => _normalizeFeedbackFieldText(el.textContent || ''))
    .filter(Boolean);
  if (explicitFailureLines.length) return explicitFailureLines.join('\n');

  const bubbleText = _normalizeFeedbackFieldText(bubble.textContent || '');
  const modelMatch = bubbleText.match(/(?:模型调用失败|model\s+(?:call|invocation)\s+failed)[:：]?\s*[^\n]*/i);
  if (modelMatch) return modelMatch[0].trim();
  const sendMatch = bubbleText.match(/(?:发送失败|send failed)[:：]?\s*[^\n]*/i);
  if (sendMatch) return sendMatch[0].trim();
  // Do not fall back to the entire bubble: it can include tool process output,
  // local paths, and the otherwise successful reply. Keep a stable failure
  // class when no explicit error node is available.
  return bubbleText ? 'Assistant response failed' : '';
}

let _bubbleActionMenuListenersBound = false;
let _openBubbleActionMenu = null;
let _activeUserMessageEdit = null;

function _closeBubbleActionMenus() {
  const menu = _openBubbleActionMenu;
  if (!menu) return;
  menu.hidden = true;
  const owner = menu.closest('.chat-bubble-actions');
  const trigger = owner?.querySelector('.bubble-more-btn');
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
  _openBubbleActionMenu = null;
}

function _bindBubbleActionMenuDismiss() {
  if (_bubbleActionMenuListenersBound) return;
  _bubbleActionMenuListenersBound = true;
  document.addEventListener('mousedown', (event) => {
    if (event.target?.closest?.('.chat-bubble-actions')) return;
    _closeBubbleActionMenus();
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') _closeBubbleActionMenus();
  });
  window.addEventListener('resize', () => _closeBubbleActionMenus());
  window.addEventListener('scroll', () => _closeBubbleActionMenus(), true);
}

function _wireBubbleActionMenu(actions) {
  const trigger = actions?.querySelector('.bubble-more-btn');
  const menu = actions?.querySelector('.chat-bubble-more-menu');
  if (!trigger || !menu) return;
  _bindBubbleActionMenuDismiss();
  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    if (_openBubbleActionMenu === menu) {
      _closeBubbleActionMenus();
      return;
    }
    _closeBubbleActionMenus();
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    _openBubbleActionMenu = menu;
  });
  menu.addEventListener('click', () => _closeBubbleActionMenus());
}

function _attachBubbleRetryBtn(actions, msgDiv) {
  if (!actions || actions.querySelector('.bubble-retry-btn')) return;
  const retryBtn = document.createElement('button');
  retryBtn.className = 'bubble-action-btn bubble-retry-btn';
  retryBtn.title = t('chat.retry_btn_title');
  retryBtn.setAttribute('aria-label', t('chat.retry_btn_title'));
  retryBtn.innerHTML = _uiIconHtml('refresh', 'ui-icon');
  retryBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    await _retryFailedAssistantMessage(msgDiv, retryBtn);
  });
  actions.appendChild(retryBtn);
}

function _messageEditDatasetArray(msgDiv, key) {
  try {
    const parsed = JSON.parse(msgDiv?.dataset?.[key] || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function _cancelActiveUserMessageEdit(opts = {}) {
  const state = _activeUserMessageEdit;
  if (!state) return false;
  _activeUserMessageEdit = null;
  state.msgDiv.classList.remove('is-message-editing');
  state.hiddenChildren.forEach(({ element, hidden }) => {
    if (element?.isConnected) element.hidden = hidden;
  });
  state.composer.remove();
  state.editButton.disabled = false;
  if (opts.focus !== false && state.editButton.isConnected) state.editButton.focus();
  return true;
}

function _removeRenderedHistoryFrom(msgDiv) {
  const container = msgDiv?.parentElement;
  if (!container) return;
  let node = msgDiv;
  while (node) {
    const next = node.nextElementSibling;
    node.remove();
    node = next;
  }
  for (const key of Array.from(_groupPlaceholders.keys())) {
    if (key.startsWith(`${currentCid}:`)) _groupPlaceholders.delete(key);
  }
  _forgetChatStreamAnchors(currentCid);
}

async function _confirmUserMessageEdit() {
  const message = t('chat.message_edit_confirm');
  if (typeof uiConfirm === 'function') {
    return uiConfirm({
      message,
      okLabel: t('chat.message_edit_submit'),
      cancelLabel: t('common.cancel'),
    });
  }
  return typeof window.confirm === 'function' ? window.confirm(message) : false;
}

async function _submitUserMessageEdit(state) {
  if (!state || state.submitting || _activeUserMessageEdit !== state) return;
  const text = String(state.textarea.value || '').trim();
  if (!text) {
    await uiAlert(t('chat.message_edit_empty'));
    state.textarea.focus();
    return;
  }
  if (isConvPending(state.cid)) {
    await uiAlert(t('chat.message_edit_running'));
    return;
  }
  if (!(await _confirmUserMessageEdit())) return;

  state.submitting = true;
  state.textarea.disabled = true;
  state.submitButton.disabled = true;
  const attachments = _messageEditDatasetArray(state.msgDiv, 'attachments');
  const references = _messageEditDatasetArray(state.msgDiv, 'references');
  const extra = {
    edit_message_id: state.messageId,
    ...(attachments.length ? { attachments } : {}),
    ...(references.length ? { references } : {}),
  };
  _activeUserMessageEdit = null;
  _removeRenderedHistoryFrom(state.msgDiv);

  let failed = false;
  try {
    const result = await sendInConversation(state.cid, text, extra);
    failed = !!result?.errored || result?.started === false;
  } catch (error) {
    failed = true;
    _convLog.error('user message edit send failed', { cid: state.cid, error });
  }

  if (state.cid === currentCid) {
    await loadConversationHistory(state.cid, { preserveScroll: true });
    if (failed) await uiAlert(t('chat.message_edit_failed'));
  }
}

function _beginUserMessageEdit(msgDiv, editButton) {
  const cid = currentCid;
  const messageId = String(msgDiv?.dataset?.msgId || '').trim();
  if (!cid || !messageId || !msgDiv?.isConnected) return;
  if (isConvPending(cid)) {
    void uiAlert(t('chat.message_edit_running'));
    return;
  }
  if (_activeUserMessageEdit?.msgDiv === msgDiv) {
    _activeUserMessageEdit.textarea.focus();
    return;
  }
  _cancelActiveUserMessageEdit({ focus: false });

  const bubble = msgDiv.querySelector('.chat-bubble');
  if (!bubble) return;
  const originalText = String(msgDiv.dataset.messageEditContent || msgDiv.dataset.retryContent || '');
  const hiddenChildren = Array.from(bubble.children).map((element) => ({
    element,
    hidden: element.hidden,
  }));
  hiddenChildren.forEach(({ element }) => { element.hidden = true; });

  const composer = document.createElement('form');
  composer.className = 'chat-message-edit-composer';
  composer.innerHTML = `
    ${uiTextarea({ id: 'chat-message-edit-input', className: 'chat-message-edit-input', attrs: { 'aria-label': t('chat.message_edit_title') } })}
    <div class="chat-message-edit-actions">
      ${uiButton({ label: t('common.cancel'), size: 'sm', className: 'chat-message-edit-cancel' })}
      <button type="submit" class="btn btn-primary btn-sm chat-message-edit-submit">${escapeHtml(t('chat.message_edit_submit'))}</button>
    </div>
  `;
  const textarea = composer.querySelector('.chat-message-edit-input');
  const cancelButton = composer.querySelector('.chat-message-edit-cancel');
  const submitButton = composer.querySelector('.chat-message-edit-submit');
  textarea.value = originalText;
  bubble.appendChild(composer);
  msgDiv.classList.add('is-message-editing');
  editButton.disabled = true;

  const state = {
    cid,
    messageId,
    msgDiv,
    editButton,
    composer,
    textarea,
    submitButton,
    hiddenChildren,
    submitting: false,
  };
  _activeUserMessageEdit = state;
  cancelButton.addEventListener('click', () => _cancelActiveUserMessageEdit());
  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    void _submitUserMessageEdit(state);
  });
  textarea.addEventListener('input', () => autoGrow(textarea, 260));
  textarea.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      _cancelActiveUserMessageEdit();
      return;
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      composer.requestSubmit();
    }
  });
  autoGrow(textarea, 260);
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
}

function _attachUserMessageEditAction(msgDiv) {
  const header = msgDiv?.querySelector('.chat-msg-header-user');
  if (!header || header.querySelector('.chat-message-edit-btn')) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'chat-message-edit-btn';
  button.title = t('chat.message_edit_title');
  button.setAttribute('aria-label', t('chat.message_edit_title'));
  button.innerHTML = _uiIconHtml('edit-pencil', 'ui-icon');
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    _beginUserMessageEdit(msgDiv, button);
  });
  header.appendChild(button);
}

function _attachFailedAssistantActions(msgDiv, getContent) {
  if (!msgDiv) return;
  msgDiv.dataset.failed = '1';
  _attachBubbleActions(msgDiv, getContent, {
    archive: false,
    retry: true,
  });
}

function _attachAssistantActions(msgDiv, getContent, opts = {}) {
  _attachBubbleActions(msgDiv, getContent, {
    archive: opts.archive !== false,
  });
}

let _messageSelectionState = null; // { cid, selected:Set<string> }

function _selectedMessageElements() {
  if (!_messageSelectionState || _messageSelectionState.cid !== currentCid) return [];
  return Array.from(document.querySelectorAll('#chat-history .chat-message[data-msg-id]'))
    .filter((msg) => _messageSelectionState.selected.has(msg.dataset.msgId || ''));
}

function _messageReferencePayload(msgDiv) {
  if (!msgDiv) return null;
  const msgId = msgDiv.dataset.msgId || '';
  const text = _textFromBubbleWithout(
    msgDiv,
    '.chat-reference-bundle, .chat-msg-produced, .chat-msg-attachments, .stream-process, .chat-input-form, .chat-artifacts, iframe',
  );
  if (!msgId || !text) return null;
  const fromActor = msgDiv.dataset.fromActor || msgDiv.dataset.from || (msgDiv.classList.contains('user') ? 'user' : '');
  let produced = [];
  let attachments = [];
  let references = [];
  try {
    const parsed = JSON.parse(msgDiv.dataset.produced || '[]');
    if (Array.isArray(parsed)) produced = parsed;
  } catch (_) {}
  try {
    const parsed = JSON.parse(msgDiv.dataset.attachments || '[]');
    if (Array.isArray(parsed)) attachments = parsed.map((item) => (
      typeof item === 'string' ? { name: item } : item
    )).filter((item) => item?.name);
  } catch (_) {}
  try {
    const parsed = JSON.parse(msgDiv.dataset.references || '[]');
    if (Array.isArray(parsed)) references = parsed.slice(0, 20);
  } catch (_) {}
  return {
    sourceCid: currentCid,
    sourceTitle: _conversationTitleForCid(currentCid),
    msgId,
    fromActor,
    fromName: _referenceDisplayName({ fromActor }),
    ts: msgDiv.dataset.ts || '',
    text,
    attachments,
    references,
    referenceCount: references.length,
    produced,
  };
}

function _closeReferenceTargetPicker() {
  const overlay = document.getElementById('chat-reference-target-overlay');
  if (!overlay) return;
  const controller = overlay._uiModalController;
  if (controller && controller.isOpen()) controller.close('action');
  else overlay.remove();
}

async function _transferSelectedReferences(targetCid, payloads, opts = {}) {
  if (!targetCid || !payloads.length) return;
  for (const payload of payloads) _addQuote(targetCid, payload);
  _closeReferenceTargetPicker();
  _exitMessageSelection();
  if (opts.conversation) {
    _markConversationListLocallyChanged();
    conversations = (Array.isArray(conversations) ? conversations : []).filter((c) => c.conversation_id !== targetCid);
    conversations.unshift(opts.conversation);
    renderConversationList();
  }
  setView('conversation', targetCid, opts.fresh ? { skipLoad: true } : undefined);
  _renderQuotePreview();
  document.getElementById('chat-input')?.focus();
}

function _referenceTargetProject(projectId) {
  if (!projectId || !Array.isArray(_projectsCache)) return null;
  return _projectsCache.find((project) => project && project.project_id === projectId) || null;
}

function _referenceTargetAreaLabel(conversation) {
  const projectId = conversation?.project_id || '';
  if (!projectId) return t('chat.reference_area_commander');
  return _referenceTargetProject(projectId)?.name || t('chat.reference_area_project');
}

function _referenceTargetActivity(conversation) {
  return String(conversation?.last_active_at || conversation?.updated_at || conversation?.created_at || '');
}

function _referenceNewTaskDraftCid(projectId = '') {
  return DRAFT_CID;
}

function _stageReferencesForNewTask(payloads) {
  if (!Array.isArray(payloads) || !payloads.length) return;
  const binding = typeof currentCid === 'string' ? window.getPersonalBotConversationBinding?.(currentCid) : null;
  if (binding?.agentId && window.prepareTaskConversation?.(binding.agentId, binding.spaceId || null) !== true) {
    if (typeof uiToast === 'function') uiToast(t('personal_bot.binding_unavailable'), { variant: 'warning' });
    return;
  }
  const draftCid = _referenceNewTaskDraftCid();
  for (const payload of payloads) _addQuote(draftCid, payload);
  _closeReferenceTargetPicker();
  _exitMessageSelection();
  if (!binding?.agentId) setView('new-chat');
  _renderQuotePreview(DRAFT_CID);
  document.getElementById('new-chat-input')?.focus();
}

async function _loadReferenceTargetConversations() {
  try {
    const res = await apiFetch('/api/conversations/list');
    const data = await res.json();
    if (!data?.ok || !Array.isArray(data.conversations)) {
      throw new Error(data?.error || t('chat.load_failed', { msg: t('chat.unknown_error') }));
    }
    return data.conversations;
  } catch (err) {
    _convLog.warn('reference target full list failed', { error: err?.message || String(err) });
    return Array.isArray(conversations) ? conversations.slice() : [];
  }
}

async function _openReferenceTargetPicker(payloads) {
  if (!Array.isArray(payloads) || !payloads.length) return;
  const loads = [_loadReferenceTargetConversations()];
  const [targetConversations] = await Promise.all(loads);
  _closeReferenceTargetPicker();
  const overlay = document.createElement('div');
  overlay.id = 'chat-reference-target-overlay';
  overlay.className = 'ui-modal-overlay chat-reference-target-overlay';
  overlay.innerHTML = `<section class="ui-modal ui-modal--sm chat-reference-target-modal" role="dialog" aria-modal="true" aria-labelledby="chat-reference-target-title">
    <header class="ui-modal__header chat-reference-target-header">
      <div class="ui-modal__heading">
        <h2 class="ui-modal__title" id="chat-reference-target-title">${escapeHtml(t('chat.reference_target_title', { count: payloads.length }))}</h2>
      </div>
      ${uiIconButton({ label: t('common.close'), icon: 'x', className: 'chat-reference-target-close' })}
    </header>
    <div class="ui-modal__body chat-reference-target-body">
      <button type="button" class="chat-reference-new-task" data-new-task="1">
        <span class="chat-reference-leading-plus" aria-hidden="true">+</span>
        <span class="chat-reference-new-task-label">${escapeHtml(t('chat.reference_new_task'))}</span>
        <span class="chat-reference-row-arrow" aria-hidden="true">›</span>
      </button>
      <section class="chat-reference-existing" aria-labelledby="chat-reference-existing-title">
        <div class="chat-reference-existing-head">
          <h3 id="chat-reference-existing-title">${escapeHtml(t('chat.reference_existing_tasks'))}</h3>
          <span data-reference-list-hint>${escapeHtml(t('chat.reference_recent_tasks_hint'))}</span>
        </div>
        <label class="chat-reference-target-search-wrap">
          ${uiInput({ id: 'chat-reference-target-search', type: 'search', className: 'chat-reference-target-search', placeholder: t('chat.reference_target_search') })}
        </label>
        <div class="chat-reference-target-list"></div>
      </section>
    </div>
  </section>`;
  document.body.appendChild(overlay);
  const dialog = overlay.querySelector('[role="dialog"]');
  const controller = typeof uiModalController === 'function'
    ? uiModalController({
        overlay,
        dialog,
        initialFocus: '#chat-reference-target-search',
        onClose: () => overlay.remove(),
      })
    : null;
  overlay._uiModalController = controller;
  const list = overlay.querySelector('.chat-reference-target-list');
  const search = overlay.querySelector('.chat-reference-target-search');
  const hint = overlay.querySelector('[data-reference-list-hint]');
  const render = () => {
    const needle = String(search.value || '').trim().toLowerCase();
    const matches = (Array.isArray(targetConversations) ? targetConversations : [])
      .filter((conv) => conv && conv.conversation_id !== currentCid)
      .filter((conv) => {
        if (!needle) return true;
        return String(conv.title || '').toLowerCase().includes(needle);
      })
      .sort((a, b) => _referenceTargetActivity(b).localeCompare(_referenceTargetActivity(a)));
    const tasks = needle ? matches.slice(0, 80) : matches.slice(0, 5);
    if (hint) hint.textContent = needle
      ? t('chat.reference_search_results_count', { count: matches.length })
      : t('chat.reference_recent_tasks_hint');
    list.innerHTML = `${tasks.map((conv) => `<button type="button" class="chat-reference-target-item" data-target-cid="${escapeHtml(conv.conversation_id)}">
        <span class="chat-reference-target-main">
          <strong>${escapeHtml(conv.title || t('chat.untitled'))}</strong>
          <small>${escapeHtml(_referenceTargetAreaLabel(conv))}</small>
        </span>
        <span class="chat-reference-row-arrow" aria-hidden="true">›</span>
      </button>`).join('')}
      ${tasks.length ? '' : `<div class="chat-reference-target-empty">${escapeHtml(t('chat.reference_no_tasks'))}</div>`}`;
    list.querySelectorAll('[data-target-cid]').forEach((item) => {
      item.addEventListener('click', () => _transferSelectedReferences(item.dataset.targetCid, payloads));
    });
  };
  overlay.querySelector('[data-new-task]')?.addEventListener('click', () => {
    _stageReferencesForNewTask(payloads);
  });
  overlay.querySelector('.chat-reference-target-close')?.addEventListener('click', _closeReferenceTargetPicker);
  search.addEventListener('input', render);
  render();
  if (controller) controller.open();
  else search.focus();
}

function _updateMessageSelectionToolbar() {
  const bar = document.getElementById('chat-message-selection-bar');
  if (!bar || !_messageSelectionState) return;
  const count = _messageSelectionState.selected.size;
  const countEl = bar.querySelector('[data-selection-count]');
  if (countEl) countEl.textContent = t('chat.message_selected_count', { count });
  bar.querySelectorAll('[data-requires-selection]').forEach((btn) => { btn.disabled = count === 0; });
}

function _toggleMessageSelection(msg) {
  const id = msg?.dataset?.msgId || '';
  if (!id || !_messageSelectionState || _messageSelectionState.cid !== currentCid) return;
  if (_messageSelectionState.selected.has(id)) _messageSelectionState.selected.delete(id);
  else _messageSelectionState.selected.add(id);
  _syncMessageSelectionUi();
}

function _messageBubbleSelectionClick(event, msg) {
  if (!_messageSelectionState || !msg?.classList?.contains('is-message-selectable')) return;
  if (event.target?.closest?.('a, button, input, textarea, select, label, summary, iframe, video, audio, [role="button"], [contenteditable="true"]')) return;
  const selection = typeof window.getSelection === 'function' ? window.getSelection() : null;
  if (selection && !selection.isCollapsed) return;
  _toggleMessageSelection(msg);
}

function _syncMessageSelectionUi() {
  const active = !!_messageSelectionState && _messageSelectionState.cid === currentCid;
  const pane = document.querySelector('#panel-conversation .chat-main-pane');
  pane?.classList.toggle('is-message-selecting', active);
  const messages = document.querySelectorAll('#chat-history .chat-message[data-msg-id]');
  messages.forEach((msg) => {
    msg.classList.toggle('is-message-selectable', active);
    const bubble = msg.querySelector(':scope > .chat-bubble');
    if (bubble && bubble.dataset.selectionClickBound !== '1') {
      bubble.dataset.selectionClickBound = '1';
      bubble.addEventListener('click', (event) => _messageBubbleSelectionClick(event, msg));
    }
    let check = msg.querySelector(':scope > .chat-message-select-check');
    if (active && !check) {
      check = document.createElement('button');
      check.type = 'button';
      check.className = 'chat-message-select-check';
      check.innerHTML = '<span>✓</span>';
      check.addEventListener('click', (event) => {
        event.stopPropagation();
        _toggleMessageSelection(msg);
      });
      msg.prepend(check);
    }
    if (!active && check) check.remove();
    const selected = active && _messageSelectionState.selected.has(msg.dataset.msgId || '');
    msg.classList.toggle('is-message-selected', selected);
    if (check) check.setAttribute('aria-pressed', selected ? 'true' : 'false');
  });

  let bar = document.getElementById('chat-message-selection-bar');
  if (!active) {
    bar?.remove();
    return;
  }
  if (!bar && pane) {
    bar = document.createElement('div');
    bar.id = 'chat-message-selection-bar';
    bar.className = 'chat-message-selection-bar';
    bar.innerHTML = `${uiButton({ label: t('common.cancel'), size: 'sm', attrs: { 'data-selection-cancel': '' } })}
      <span class="chat-message-selection-count" data-selection-count></span>
      <span class="chat-message-selection-spacer"></span>
      ${uiButton({ label: t('chat.reference_to'), size: 'sm', attrs: { 'data-selection-reference': '', 'data-requires-selection': '' } })}`;
    pane.insertBefore(bar, pane.querySelector('.chat-input-wrapper'));
    bar.querySelector('[data-selection-cancel]').addEventListener('click', _exitMessageSelection);
    bar.querySelector('[data-selection-reference]').addEventListener('click', () => {
      const payloads = _selectedMessageElements().map(_messageReferencePayload).filter(Boolean);
      _openReferenceTargetPicker(payloads);
    });
  }
  _updateMessageSelectionToolbar();
}

function _enterMessageSelection(msgDiv) {
  const msgId = msgDiv?.dataset?.msgId || '';
  if (!currentCid || !msgId) return;
  _messageSelectionState = { cid: currentCid, selected: new Set([msgId]) };
  _syncMessageSelectionUi();
}

function _exitMessageSelection() {
  _messageSelectionState = null;
  _syncMessageSelectionUi();
}

// Copy works immediately for optimistic user bubbles. Quote/select require a
// persisted message id because cross-task references and deletion are
// resolved server-side from that stable locator. The bus echo stamps the id
// moments later and `_syncRenderedGroupMessageIdentity` enables both buttons.
function _syncBubbleReferenceActionState(msgDiv) {
  if (!msgDiv?.querySelector) return;
  const hasPersistedId = !!msgDiv.dataset.msgId;
  msgDiv.querySelectorAll('.bubble-quote-btn, .bubble-select-btn').forEach((button) => {
    button.disabled = !hasPersistedId;
  });
}

// Attach small action buttons below the bubble. Kept outside the bubble so
// they never overlap content. `getContent` is a callback so it can return the
// latest text after streaming completes.
async function _openCognitionCaptureFromBubble(msgDiv, getContent, cognitionBtn) {
  const text = typeof getContent === 'function' ? String(getContent() || '') : '';
  const messageId = String(msgDiv?.dataset?.msgId || '').trim();
  if (!cognitionBtn || !text.trim() || !messageId || cognitionBtn.disabled) return false;

  // The feature can load after the user has navigated elsewhere. Preserve the
  // source task at click time so the evidence is never attributed to that
  // later task.
  const sourceCid = currentCid;
  const loader = typeof loadRendererFeature === 'function'
    ? loadRendererFeature
    : window.loadRendererFeature;
  if (typeof window.openCognitionCapture !== 'function' && typeof loader === 'function') {
    cognitionBtn.disabled = true;
    try {
      await loader('personal-ontology');
    } catch (error) {
      _convLog.warn('cognition capture feature load failed', { error: error?.message || String(error) });
    } finally {
      cognitionBtn.disabled = false;
    }
  }
  if (typeof window.openCognitionCapture !== 'function') return false;
  try {
    return window.openCognitionCapture({
      conversationId: sourceCid,
      messageId,
    }) !== false;
  } catch (error) {
    _convLog.warn('cognition capture open failed', { error: error?.message || String(error) });
    return false;
  }
}

function _attachBubbleActions(msgDiv, getContent, opts = {}) {
  const includeArchive = opts.archive !== false;
  const includeRetry = opts.retry === true;
  const mode = includeRetry ? 'failed' : (includeArchive ? 'assistant' : 'user');
  // Archive button lives in the `.chat-msg-actions` row below the bubble
  // (alongside produced-file chips). Lazily create the row if a caller
  // (e.g. streaming placeholders that didn't allocate one) needs it.
  let actionsRow = msgDiv.querySelector('[data-role="msg-actions"]');
  if (!actionsRow) {
    actionsRow = document.createElement('div');
    actionsRow.className = 'chat-msg-actions';
    actionsRow.dataset.role = 'msg-actions';
    msgDiv.appendChild(actionsRow);
  }
  const existingActions = actionsRow.querySelector('.chat-bubble-actions');
  if (existingActions) {
    if (existingActions.dataset.mode === mode) {
      _syncBubbleReferenceActionState(msgDiv);
      return;
    }
    existingActions.remove();
  }
  const actions = document.createElement('span');
  actions.className = 'chat-bubble-actions';
  actions.dataset.mode = mode;
  const quoteLabel = t('chat.quote_btn_title');
  const copyLabel = t('chat.copy_btn_title');
  const asideLabel = t('aside.ask_btn_title');
  const quoteButton = uiIconButton({ label: quoteLabel, icon: 'at-sign', className: 'bubble-action-btn bubble-quote-btn' });
  const copyButton = uiIconButton({ label: copyLabel, icon: 'copy', className: 'bubble-action-btn bubble-copy-btn' });
  const asideButton = uiIconButton({ label: asideLabel, icon: 'message-square', className: 'bubble-action-btn bubble-aside-btn' });
  const overflowItems = `${uiButton({ label: t('chat.message_select'), role: 'ghost', size: 'sm', icon: 'list', className: 'chat-bubble-menu-item bubble-select-btn', attrs: { role: 'menuitem', title: t('chat.message_select_title') } })}
    ${includeArchive && !includeRetry ? uiButton({ label: t('cognition.capture.menu'), role: 'ghost', size: 'sm', icon: 'brain-circuit', className: 'chat-bubble-menu-item bubble-cognition-btn', attrs: { role: 'menuitem', title: t('cognition.capture.menu_title') } }) : ''}
    ${includeArchive ? uiButton({ label: t('chat.archive_btn'), role: 'ghost', size: 'sm', icon: 'book-open', className: 'chat-bubble-menu-item bubble-archive-btn', attrs: { role: 'menuitem', title: t('chat.archive_btn_title') } }) : ''}`;
  actions.innerHTML = `
    <span class="chat-bubble-direct-actions">${copyButton}${quoteButton}${asideButton}</span>
    <span class="chat-bubble-more-wrap">
      ${uiIconButton({ label: t('chat.more_actions'), icon: 'more-horizontal', className: 'bubble-more-btn', attrs: { 'aria-haspopup': 'menu', 'aria-expanded': 'false' } })}
      <span class="chat-bubble-more-menu" role="menu" hidden>${overflowItems}</span>
    </span>
  `;
  const directActions = actions.querySelector('.chat-bubble-direct-actions');
  const btn = actions.querySelector('.bubble-archive-btn');
  const copyBtn = actions.querySelector('.bubble-copy-btn');
  const quoteBtn = actions.querySelector('.bubble-quote-btn');
  const selectBtn = actions.querySelector('.bubble-select-btn');
  const cognitionBtn = actions.querySelector('.bubble-cognition-btn');
  const asideBtn = actions.querySelector('.bubble-aside-btn');
  if (includeRetry) _attachBubbleRetryBtn(directActions, msgDiv);
  _wireBubbleActionMenu(actions);
  if (asideBtn) {
    asideBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      // Anchor the aside thread to this message. The drawer only reads — it
      // cannot alter this conversation.
      // msgId is always stamped on a rendered bubble; msgIndex only exists when
      // the history was read anchored (e.g. jumping from search). Pass both and
      // let the backend prefer the id.
      const msgId = msgDiv.dataset.msgId || '';
      const index = Number(msgDiv.dataset.msgIndex);
      const text = typeof getContent === 'function' ? (getContent() || '') : '';
      if (typeof openChatAside !== 'function') return;
      if (!msgId && !Number.isSafeInteger(index)) {
        // Not yet persisted (optimistic bubble) — nothing stable to anchor to.
        if (typeof uiAlert === 'function') uiAlert(t('aside.anchor_missing'));
        return;
      }
      if (typeof loadChatAside === 'function' && typeof currentCid === 'string' && currentCid) {
        loadChatAside(currentCid, _projectIdForConversation(currentCid) || null);
      }
      openChatAside({
        ...(msgId ? { msgId } : {}),
        ...(Number.isSafeInteger(index) && index >= 0 ? { index } : {}),
        excerpt: String(text).replace(/\s+/g, ' ').trim().slice(0, 200),
      });
    });
  }
  quoteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (quoteBtn.disabled) return;
    const text = typeof getContent === 'function' ? (getContent() || '') : '';
    if (!text.trim()) return;
    const fromActor = msgDiv.dataset.fromActor || (msgDiv.classList.contains('user') ? 'user' : '');
    const msgId = msgDiv.dataset.msgId || '';
    let produced = [];
    let attachments = [];
    let references = [];
    try {
      const raw = msgDiv.dataset.produced || '';
      if (raw) produced = JSON.parse(raw);
      if (!Array.isArray(produced)) produced = [];
    } catch (_) { produced = []; }
    try {
      const parsed = JSON.parse(msgDiv.dataset.attachments || '[]');
      if (Array.isArray(parsed)) attachments = parsed.map((item) => (
        typeof item === 'string' ? { name: item } : item
      )).filter((item) => item?.name);
    } catch (_) { attachments = []; }
    try {
      const parsed = JSON.parse(msgDiv.dataset.references || '[]');
      if (Array.isArray(parsed)) references = parsed.slice(0, 20);
    } catch (_) { references = []; }
    const fromName = _referenceDisplayName({ fromActor });
    const added = _addQuote(currentCid, {
      sourceCid: currentCid,
      sourceTitle: _conversationTitleForCid(currentCid),
      fromActor,
      fromName,
      msgId,
      ts: msgDiv.dataset.ts || '',
      text,
      attachments,
      references,
      referenceCount: references.length,
      produced,
    });
    const input = document.getElementById('chat-input');
    if (input) { input.focus(); }
    void added;
  });
  selectBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (selectBtn.disabled) return;
    _enterMessageSelection(msgDiv);
  });
  cognitionBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    void _openCognitionCaptureFromBubble(msgDiv, getContent, cognitionBtn);
  });
  copyBtn?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const text = typeof getContent === 'function' ? (getContent() || '') : '';
    if (!text.trim() || copyBtn.disabled) return;
    copyBtn.disabled = true;
    const orig = copyBtn.innerHTML;
    const origTitle = copyBtn.title;
    try {
      await navigator.clipboard.writeText(text);
      copyBtn.innerHTML = _uiIconHtml('check', 'ui-icon');
      copyBtn.title = t('chat.copy_done');
      copyBtn.setAttribute('aria-label', t('chat.copy_done'));
    } catch (err) {
      copyBtn.innerHTML = _uiIconHtml('x-circle', 'ui-icon');
      copyBtn.title = t('chat.copy_failed');
      copyBtn.setAttribute('aria-label', t('chat.copy_failed'));
    }
    setTimeout(() => {
      copyBtn.innerHTML = orig;
      copyBtn.title = origTitle;
      copyBtn.setAttribute('aria-label', origTitle);
      copyBtn.disabled = false;
    }, 1500);
  });
  if (!btn) {
    actionsRow.appendChild(actions);
    _syncBubbleReferenceActionState(msgDiv);
    return;
  }
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const text = typeof getContent === 'function' ? (getContent() || '') : '';
    if (!text.trim() || btn.disabled) return;
    // Open the KB picker with a default filename derived from the first
    // ~20 visible chars; user confirms directory + filename before any
    // network call happens.
    if (typeof pickKbLocation !== 'function' || typeof deriveKbArchiveName !== 'function') {
      const loader = typeof loadRendererFeature === 'function'
        ? loadRendererFeature
        : window.loadRendererFeature;
      if (typeof loader !== 'function') return;
      try {
        await loader('kb-picker');
      } catch (err) {
        _convLog.warn('KB picker load failed', { error: err?.message || String(err) });
        return;
      }
    }
    const projectId = _projectIdForConversation(currentCid);
    const targetScope = projectId ? { type: 'project', projectId } : { type: 'global' };
    const pick = await pickKbLocation({
      defaultName: deriveKbArchiveName(text),
      titleKey: 'chat.archive_picker_title',
      scope: targetScope,
    });
    if (!pick) return;
    btn.disabled = true;
    const orig = btn.innerHTML;
    try {
      const data = await window.cogseed.invoke('library.writeText', {
        cid: currentCid,
        targetScope,
        targetPath: pick.path,
        content: text,
      });
      if (data.ok) {
        btn.textContent = t('chat.archive_done');
        if (typeof uiToast === 'function') uiToast(t('chat.archive_done'), { variant: 'success' });
        if (data.scope === 'global' && currentView === 'contexts' && typeof loadContexts === 'function') {
          loadContexts();
        }
        if (data.scope === 'project' && data.projectId && currentView === 'project' && typeof loadProjectDetail === 'function') {
          loadProjectDetail(data.projectId).catch(() => {});
        }
      } else {
        btn.textContent = t('chat.archive_failed');
        const message = t('chat.archive_failed_with_reason', { reason: data.error || t('chat.unknown_error') });
        if (typeof uiToast === 'function') uiToast(message, { variant: 'error' });
        else await uiAlert(message);
      }
    } catch (err) {
      btn.textContent = t('chat.archive_failed');
      const message = t('chat.archive_failed_with_reason', { reason: err.message || err });
      if (typeof uiToast === 'function') uiToast(message, { variant: 'error' });
      else await uiAlert(message);
    }
    setTimeout(() => { btn.innerHTML = orig; btn.disabled = false; }, 2000);
  });
  actionsRow.appendChild(actions);
  _syncBubbleReferenceActionState(msgDiv);
}

function _attachBubbleArchiveBtn(msgDiv, getContent) {
  _attachAssistantActions(msgDiv, getContent, { archive: true });
}

function _findUserMessageForRetry(msgDiv) {
  let cur = msgDiv ? msgDiv.previousElementSibling : null;
  while (cur) {
    if (cur.classList && cur.classList.contains('chat-message') && cur.classList.contains('user')) {
      return cur;
    }
    cur = cur.previousElementSibling;
  }
  return null;
}

function _retryPayloadFromUserMessage(userMsgEl) {
  if (!userMsgEl) return null;
  const content = String(userMsgEl.dataset.retryContent || '').trim()
    || String(userMsgEl.querySelector('.markdown-body')?.textContent || '').trim();
  if (!content) return null;
  let attachments = [];
  try {
    const raw = userMsgEl.dataset.retryAttachments || '';
    if (raw) attachments = JSON.parse(raw);
    if (!Array.isArray(attachments)) attachments = [];
  } catch (_) { attachments = []; }
  return {
    content,
    extra: attachments.length ? { attachments } : undefined,
  };
}

async function _retryFailedAssistantMessage(msgDiv, btn) {
  const slowSwitchScope = _captureSlowSwitchEventScope();
  const cid = currentCid;
  if (!msgDiv || !currentCid) return;
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  const orig = btn ? btn.innerHTML : '';
  try {
    const runtime = await _readConversationRuntime(cid);
    if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
    if (_conversationRuntimeIsActive(runtime) || (!runtime && isConvPending(currentCid))) {
      _observeConversationRunFromPlanAction(cid, {
        slowSwitchScope, attachExisting: true,
        allowWithController: true,
      });
      await uiAlert(t('chat.retry_task_running'));
      return;
    }
    const failedMessageId = String(msgDiv.dataset.msgId || '').trim();
    if(msgDiv._composerMessageBinding?.run_id)window.composerDraftState?.bindMessage('conversation',msgDiv._composerMessageBinding);
    let payload;
    if (failedMessageId) {
      payload = {
        content: t('chat.retry_user_message'),
        extra: {
          retry_message_id: failedMessageId,
          retry_request_id: `req-chat-retry-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        },
      };
    } else {
      // Compatibility for an unpersisted/legacy live failure with no stable
      // message id. There is no authoritative recovery target, so retain the
      // old restart behavior using the preceding rendered user message.
      const userMsgEl = _findUserMessageForRetry(msgDiv);
      payload = _retryPayloadFromUserMessage(userMsgEl);
      if (!payload) {
        await uiAlert(t('chat.retry_no_source'));
        return;
      }
    }
    if (btn) btn.innerHTML = `<span class="bubble-action-spinner" aria-hidden="true"></span><span>${escapeHtml(t('chat.retry_running'))}</span>`;
    const result = await sendInConversation(currentCid, payload.content, payload.extra);
    if (result?.reason === 'busy') await uiAlert(t('chat.retry_task_running'));
  } finally {
    if (btn) {
      btn.innerHTML = orig || escapeHtml(t('chat.retry_btn'));
      btn.disabled = false;
    }
  }
}

// ─── Send flows ───

function _trackChatSendResult(result, data = {}) {
  void result;
  void data;
}

/** 「新任务」：像市面主流 AI 助手一样，直接进入一个空的会话界面。
 *  后端创建一个 normal 会话，前端立即进入该会话（无需先输入）。 */
/** 去掉结构化点名标记与标点后是否还剩任务文字（FR-015 / EC-06；验收报告 MA-08）。
 *
 *  仅 @ 成员、仅标点或空白都不构成任务：首页原先只看「正文非空」，于是只 @ 两个
 *  成员也会创建会话、启动模型，模型只能回一句「你只 @ 了我，但没说要做什么」。
 *  引用与附件是任务载体，调用方在它们存在时按原有规则放行。 */
function _hasTaskIntent(text, target) {
  let body = String(text || '');
  const cm = (typeof window !== 'undefined') ? window.composerMembers : null;
  if (cm && typeof cm.mentionTokensForTarget === 'function') {
    try {
      const tokens = cm.mentionTokensForTarget(target, body) || [];
      for (const token of [...tokens].sort((a, b) => b.start - a.start)) {
        body = body.slice(0, token.start) + body.slice(token.end);
      }
    } catch (_) { /* 解析失败按原文判定 */ }
  }
  // 空白 / 标点 / 符号（含 emoji）清掉后仍要有内容。
  return body.replace(/[\s\p{P}\p{S}]+/gu, '').length > 0;
}

/** 首页本地提交在途标志：A2A 候选发送由自身状态合并，不占用该锁。 */
let _newChatSubmitInFlight = false;
const _personalThreadSends = new Set();
const _personalThreadIntents = new Map();

async function handleNewChatSubmit() {
  const input = document.getElementById('new-chat-input');
  const raw = (input.value || '').trim();
  const quotes = _getQuotes(DRAFT_CID).slice();
  const threadOwner = window.personalBotThread?.capture();
  if (threadOwner && (!threadOwner.canSubmit || _personalThreadSends.has(threadOwner.key))) return;
  if (!raw && !quotes.length) return;
  if (typeof unresolvedOssTemplatePlaceholder === 'function'
    && unresolvedOssTemplatePlaceholder(input)) {
    await uiAlert(t('oss.task_required'));
    return;
  }
  // 仅 @ 成员 / 仅标点 / 空白不启动（MA-08）：先在输入框旁提示补充任务，不要
  // 创建会话并调用模型。引用与有效附件按原有规则放行。
  const intentAttachments = (typeof _chatAttachList === 'function' ? _chatAttachList(DRAFT_CID) : [])
    .filter((item) => item.status !== 'error');
  if (!quotes.length && !intentAttachments.length && !_hasTaskIntent(input.value, 'new-chat')) {
    await uiAlert(t('run_center.create_task_required'));
    return;
  }
  // 首页提交保护（FR-016 / SC-004；验收报告 MA-04）：连按 Enter 或双击发送时，
  // 只有首个调用能进入模型检查与会话创建——两次调用会各自创建一个会话、拿到不同
  // cid，后端幂等无法补救。A2A 发送必须先进入自己的状态机（见下），所以普通首页
  // 锁在 A2A 路由之后才取；失败在 finally 里恢复，改完草稿可以立即重试。
  let ownsLocalSubmitLock = false;
  if (threadOwner) {
    _personalThreadSends.add(threadOwner.key);
    window.personalBotThread?.setSubmitting(threadOwner, true);
  }
  try {
    // A2A 自身按精确发送意图合并。先进入它的状态机，才能让恢复了相同文本的
    // 新调用更新完成上下文；非 A2A 消息仍由下面的普通首页锁串行化。
    const a2aSend = typeof _tryA2AContactSend === 'function'
      ? await _tryA2AContactSend('new-chat', DRAFT_CID, raw)
      : null;
    if (a2aSend && a2aSend.handled) return;
    if (threadOwner) {
      if (threadOwner.isCurrent()) await _submitNewChatIntent(input, raw, quotes, threadOwner);
      return;
    }
    // 首页本地提交保护：连按 Enter 或双击发送时，只有首个调用能进入
    // 模型检查与会话创建。失败在 finally 里恢复，改完草稿可以立即重试。
    if (_newChatSubmitInFlight) return;
    _newChatSubmitInFlight = true;
    ownsLocalSubmitLock = true;
    await _submitNewChatIntent(input, raw, quotes);
  } catch (err) {
    // 主体内部的**可预期**失败（模型检查、会话创建、附件）已经 uiAlert 后 return；
    // 走到这里的是未预期异常。调用点是 fire-and-forget（键盘 Enter / 发送键点击），
    // 不接住就会变成未处理的 rejection。
    _convLog.warn('new-chat submit failed unexpectedly', err);
    try {
      if ((!threadOwner || threadOwner.isCurrent()) && typeof uiAlert === 'function') {
        await uiAlert(t('chat.create_conv_failed_with_reason', { reason: (err && err.message) || String(err) }));
      }
    } catch (_) { /* 提示失败不再改变提交锁语义 */ }
  } finally {
    if (ownsLocalSubmitLock) _newChatSubmitInFlight = false;
    if (threadOwner) {
      _personalThreadSends.delete(threadOwner.key);
      window.personalBotThread?.setSubmitting(threadOwner, false);
    }
  }
}

// Inline main-thread continuation for native text-resumable waiting/recoverable
// tasks. Routes strictly through personal_bot.thread_continue with original task
// scope (never current header space) and idempotent receipt recovery on retry.
async function _submitPersonalBotThreadContinuation(owner, continuation, content) {
  const text = String(content || '').trim();
  if (!text) return;
  const fence = window.composerDraftState?.capture('new-chat');
  const key = JSON.stringify(_submitCanonical([owner.key, 'continue', continuation.taskId, continuation.runId || '', text]));
  const pending = _personalThreadIntents.get(key);
  const requestId = pending || _mintSubmitRequestId();
  const payload = {
    requestId,
    taskId: continuation.taskId,
    ...(continuation.runId ? { runId: continuation.runId } : {}),
    cid: continuation.cid,
    assistantId: owner.assistantId,
    spaceId: continuation.spaceId,
    projectId: continuation.projectId ?? null,
    content: text,
  };
  const finishAccepted = () => {
    if (owner.isCurrent() && window.composerDraftState?.owns('new-chat', fence)) {
      const input = document.getElementById('new-chat-input');
      if (input) {
        input.value = '';
        syncChatRichComposerFromTextarea(input, { force: true });
        autoGrow(input, 260);
      }
      _personalThreadIntents.delete(key);
    }
    window.personalBotThread?.clearInlineContinuation?.(owner);
    window.personalBotThread?.refresh?.(owner);
  };
  if (pending) {
    const status = await window.cogseed.invoke('personal_bot.thread_continuation_status', payload);
    if (!owner.isAccountCurrent()) return;
    if (status?.accepted === true) { finishAccepted(); return; }
    if (status?.action === 'unavailable' && status.reason !== 'receipt_unavailable') {
      _personalThreadIntents.delete(key);
      throw new Error(t('personal_bot.thread_continue_unavailable', { reason: status.reason }));
    }
    throw new Error(t('personal_bot.thread_submit_unconfirmed'));
  }
  _personalThreadIntents.set(key, requestId);
  const result = await window.cogseed.invoke('personal_bot.thread_continue', payload);
  if (!owner.isAccountCurrent()) return;
  if (result?.accepted === true) { finishAccepted(); return; }
  if (result?.action === 'unavailable') {
    if (result.reason !== 'receipt_unavailable') _personalThreadIntents.delete(key);
    throw new Error(t('personal_bot.thread_continue_unavailable', { reason: result.reason || 'unavailable' }));
  }
  throw new Error(t('personal_bot.thread_submit_unconfirmed'));
}

// Pin the existing composer snapshot before transport. Two assistants may have
// independent sends in progress. A retry only reads the original receipt.
async function _submitPersonalBotThread(owner, content, draftItems, fields) {
  content = String(content || '').trim();
  const selected = draftItems.filter(item => item.status !== 'error')
    .map(({ name, attachmentId, revision }) => ({ name, attachmentId, revision }));
  if (selected.some(item => !item.attachmentId || !item.revision)) {
    throw new Error(t('personal_bot.thread_unsupported_attachment'));
  }
  const fence = window.composerDraftState?.capture('new-chat');
  const draftAttachments = selected.length
    ? { ...await window.personalBotThread.draftFor(owner), selected } : undefined;
  if (!owner.isCurrent() || !window.composerDraftState?.owns('new-chat', fence)) return;
  const {
    use_selections, references, recipient_agent_id, recipient_origin,
    member_agent_ids, mention_agent_ids, execution_config, execution_configs,
  } = fields;
  const intent = {
    target: { kind: 'new-work', assistantId: owner.assistantId, spaceId: owner.spaceId },
    content, references, draftAttachments, useSelections: use_selections,
    recipientAgentId: recipient_agent_id, recipientOrigin: recipient_origin,
    memberAgentIds: member_agent_ids, mentionAgentIds: mention_agent_ids,
    executionConfig: execution_config, executionConfigs: execution_configs,
  };
  const key = JSON.stringify(_submitCanonical([owner.key, intent]));
  const pending = _personalThreadIntents.get(key);
  const requestId = pending || _mintSubmitRequestId();
  const accepted = () => {
    if (owner.isCurrent() && window.composerDraftState?.owns('new-chat', fence)) {
      const input = document.getElementById('new-chat-input');
      if (input) {
        input.value = '';
        syncChatRichComposerFromTextarea(input, { force: true });
        autoGrow(input, 260);
      }
      window.composerMembers?.setMentionSidecar?.('new-chat', []);
      _chatAttachClear(DRAFT_CID);
      _clearQuotes(DRAFT_CID);
      window.clearChatTaskRefChips?.();
      _personalThreadIntents.delete(key);
    }
    window.personalBotThread?.refresh(owner);
  };
  if (pending) {
    const status = await window.cogseed.invoke('personal_bot.thread_status', { requestId });
    if (!owner.isAccountCurrent()) return;
    if (status?.requestId === requestId && status.claim
      && status.claim.state === 'accepted') accepted();
    else throw new Error(t('personal_bot.thread_submit_unconfirmed'));
    return;
  }

  _personalThreadIntents.set(key, requestId);
  const receipt = await window.cogseed.invoke('personal_bot.thread_pin', { ...intent, requestId });
  if (!owner.isAccountCurrent()) return;
  if (receipt?.requestId !== requestId || !receipt.cid || !Array.isArray(receipt.attachments)) {
    throw new Error(receipt?.error || t('personal_bot.thread_submit_unconfirmed'));
  }
  if (receipt.claim?.state === 'accepted') { accepted(); return; }
  const cid = receipt.cid;
  if (owner.isCurrent() && typeof window.commitNewChatTaskRefs === 'function') await window.commitNewChatTaskRefs(cid);
  if (!owner.isAccountCurrent()) return;

  try {
    const result = await sendInConversation(cid, content, {
      ...fields, ...(receipt.attachments.length ? { attachments: receipt.attachments } : {}),
      submit_request_id: requestId, personal_bot_thread_request_id: requestId,
    }, {
      agent_id: owner.assistantId,
      source_view: 'new_chat',
      backgroundProjection: true,
      onStarted() { window.personalBotThread?.setRun(owner, cid); },
      onAccepted(result) {
        if (_isExplicitSubmitAcceptance(result, cid, requestId)) accepted();
      },
    });
    if (result?.errored && owner.isCurrent() && _personalThreadIntents.get(key) === requestId) {
      throw new Error(result.error || t('personal_bot.thread_submit_unconfirmed'));
    }
  } finally {
    window.personalBotThread?.setRun(owner, null);
    window.personalBotThread?.refresh(owner);
  }
}

async function _createNewTaskConversation(assistantId, spaceId) {
  if (assistantId) {
    const result = await window.cogseed.invoke('personal_bot.open', { agentId: assistantId, mode: 'new', spaceId: spaceId || null });
    if (!result?.ok || !result.conversation_id) throw new Error(result?.error || t('personal_bot.open_failed'));
    return { ok: true, conversation: { conversation_id: result.conversation_id, personal_bot_agent_id: assistantId,
      ...(spaceId ? { space_id: spaceId } : {}) } };
  }
  const response = await apiFetch('/api/conversations/create', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'normal', ...(spaceId ? { spaceId } : {}) }),
  });
  return response.json();
}

/** 首页提交主体（模型检查 → 会话创建 → 首条消息派发）。
 *  只由 handleNewChatSubmit 在提交保护内调用；锁语义见那里。 */
async function _submitNewChatIntent(input, raw, quotes, threadOwner) {
  const draftText = String(input.value || '');
  const taskAssistant = window.getNewTaskAssistant?.();
  const taskSpaceId = window.getNewChatSpaceId?.() || '';
  if (!(await _ensureModelOrCliFallback(DRAFT_CID, 'new-chat', draftText))) return;
  if (threadOwner && !threadOwner.isCurrent()) return;
  if ((window.getNewTaskAssistant?.()?.agent_id || '') !== (taskAssistant?.agent_id || '')) return;

  // Resolve identity against the full draft before text transforms or clearing
  // can invalidate whitespace-bearing atoms. Outgoing body still uses raw.
  const newChatMemberPayload = _composerMemberPayload('new-chat', draftText);
  const newChatMentionSnapshot = window.composerMembers
    && typeof window.composerMembers.mentionSidecarSnapshot === 'function'
    ? window.composerMembers.mentionSidecarSnapshot('new-chat')
    : [];

  const references = _referenceSnapshotsForQuotes(quotes);
  // 无模型降级到 fallback CLI agent 时，若消息以旧 @ 前缀开头，换成
  // fallback agent 的名字（避免后端按旧 @ 解析失败回退 commander）。
  // 仅当 @令牌 解析不到已注册智能体（确实是旧 @ 前缀）时才改写；有效的
  // 显式提及必须原样保留，否则会被当前接收者覆盖。
  let effectiveRaw = raw;
  const fbRecipient = _activeRecipient('new-chat');
  const fallbackAgentId = (fbRecipient && fbRecipient.kind === 'agent' && fbRecipient.id) ? fbRecipient.id : '';
  if (fallbackAgentId && _LEADING_MENTION_RE.test(effectiveRaw) && !_leadingMentionResolvesAgent(effectiveRaw)) {
    const fbName = _recipientPrefixName({ kind: 'agent', id: fallbackAgentId });
    if (fbName) {
      effectiveRaw = '@' + fbName + ' ' + effectiveRaw.replace(/^@[A-Za-z0-9_一-鿿-]+\s?/u, '');
      _convLog.info('[cli-fallback] rewrote mention prefix to fallback agent', { cid: DRAFT_CID, fb: fbName });
    }
  }
  const requestText = effectiveRaw || t('chat.reference_default_prompt');
  const useSelections = (typeof consumeChatUseSelections === 'function')
    ? consumeChatUseSelections('new-chat')
    : [];
  // Snapshot the new-chat recipient *now* so a stray view-change between
  // here and conv-create doesn't reset it before we can transfer.
  const recipientSnapshot = _recipientSnapshotForSend('new-chat');
  if (!threadOwner) _pendingNewChatRecipient = _normaliseRecipientSnapshot(recipientSnapshot) || { ..._COMMANDER };
  // Async: an ontology_group token in requestText needs an IPC round-trip to
  // fetch the group's actual content before it can be inlined (see chat-use.js
  // transformWithChatUseAsync). handleNewChatSubmit is already async.
  const transformed = (typeof transformWithChatUseAsync === 'function')
    ? await transformWithChatUseAsync(requestText)
    : transformWithChatUse(requestText);
  if (threadOwner && !threadOwner.isCurrent()) return;
  const content = applyRecipientPrefix(transformed, 'new-chat', {
    recipientSnapshot,
  });
  const draftItems = _chatAttachList(DRAFT_CID);
  if (draftItems.some((a) => a.status === 'uploading')) {
    await uiAlert(t('chat.attach_still_uploading'));
    return;
  }
  if (threadOwner) {
    const continuation = window.personalBotThread?.inlineContinuation?.();
    if (continuation) {
      await _submitPersonalBotThreadContinuation(threadOwner, continuation, raw);
      return;
    }
    const hasStructuredRecipient = newChatMemberPayload.member_agent_ids?.length || newChatMemberPayload.mention_agent_ids?.length;
    const execution = _executionConfigForSend('new-chat', recipientSnapshot);
    await _submitPersonalBotThread(threadOwner, content, draftItems, {
      ...(useSelections.length ? { use_selections: useSelections } : {}),
      ...(references.length ? { references } : {}),
      ...(hasStructuredRecipient ? {} : _recipientRoutingFields(recipientSnapshot)),
      ...(execution && !newChatMemberPayload.execution_config && !newChatMemberPayload.execution_configs
        ? { execution_config: execution } : {}),
      ...newChatMemberPayload,
    });
    return;
  }
  const draftNames = draftItems.filter((a) => a.status !== 'error').map((a) => a.name);
  const sendAttemptStartedAt = performance.now();
  _convLog.info('new chat submit', {
    content_length: content.length,
    use: useSelections.map((sel) => sel.kind),
    attachments: draftNames.length,
  });
  if (window.Monitor) (() => {})('chat_send', {
    source_view: 'new_chat',
    content_length: content.length,
    has_skill: useSelections.some((sel) => sel.kind === 'skill'),
    has_connector: useSelections.some((sel) => sel.kind === 'connector'),
    attachment_count: draftNames.length,
  });

  const newBtn = document.getElementById('new-chat-send-btn');
  if (newBtn) newBtn.disabled = true;
  let convId;
  try {
    // 工作空间 chip 选中的空间（无 = 默认工作区，普通会话）
    const newChatSpaceId = taskSpaceId;
    const data = await _createNewTaskConversation(taskAssistant?.agent_id, newChatSpaceId);
    if (!data.ok) throw new Error(data.error || t('chat.create_conv_failed'));
    const conv = data.conversation;
    convId = conv.conversation_id;
    // Backend `createConversation` returns `created_at`/`updated_at` but
    // NOT the derived `last_active_at` (that lives only in `listConversations`'
    // output). Set it explicitly so `timeBucket` puts the brand-new row in
    // the 'today' bucket instead of falling through to 'older'.
    conv.last_active_at = new Date().toISOString();
    _markConversationListLocallyChanged();
    conversations.unshift(conv);
    renderConversationList();
  } catch (e) {
    _trackChatSendResult('failure', {
      conversation_id: '',
      source_view: 'new_chat',
      content_length: content.length,
      attachment_count: draftNames.length,
      duration_ms: performance.now() - sendAttemptStartedAt,
      failure_stage: 'conversation_create',
    });
    await uiAlert(t('chat.create_conv_failed_with_reason', { reason: e.message || e }));
    if (newBtn) newBtn.disabled = false;
    return;
  }

  // Adopt local `main_chat/` draft files into `<convId>/` on disk.
  // Preprocessing caches (`.<name>.extracted.NNN.md`) move with their source
  // when present — nothing to re-run.
  let attachments = [];
  if (draftNames.length) {
    try {
      const res = await apiFetch('/api/conversations/attachments/adopt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from_cid: DRAFT_CID, to_cid: convId }),
      });
      const data = await res.json();
      if (data.ok) {
        attachments = draftNames;
      } else {
        _convLog.warn('adopt draft attachments failed', data.error);
        await uiAlert(t('chat.attach_adopt_failed', { reason: data.error || t('chat.unknown_error') }));
        if (newBtn) newBtn.disabled = false;
        return;
      }
    } catch (err) {
      _convLog.warn('adopt draft attachments threw', err);
      await uiAlert(t('chat.attach_adopt_failed', { reason: err.message || err }));
      if (newBtn) newBtn.disabled = false;
      return;
    }
  }
  // Adoption success is the commit point for the reusable draft attachment
  // state. Before it, bytes and chips remain owned by the draft for retry.
  _chatAttachClear(DRAFT_CID);
  _chatAttachClear(convId);
  _clearQuotes(DRAFT_CID);

  input.value = '';
  autoGrow(input, 260);
  // Also clear the conversation-view input. setView with skipLoad:true
  // bypasses _restoreDraft, so without this the new conv would inherit
  // whatever draft text the previously-active conversation left behind in
  // #chat-input — and the next keystroke would save that stale text under
  // the new cid's draft key.
  const chatInput = document.getElementById('chat-input');
  if (chatInput) {
    chatInput.value = '';
    autoGrow(chatInput, 200);
  }
  setView('conversation', convId, { skipLoad: true });
  // Carry the new-chat recipient pick into the new conv's per-cid state so
  // the chip keeps the chosen agent instead of snapping back to commander.
  _transferNewChatRecipientTo(convId);
  // 多 Agent：落地页选的会话成员与按来源配置跟随这条消息进入新会话
  // （FR-016：接受后成员与模型保留，用户无需重新选择）。
  if (window.composerMembers && typeof window.composerMembers.transferTarget === 'function') {
    window.composerMembers.transferTarget('new-chat', convId);
  }
  _renderRecipientChip('conversation');
  if (newBtn) newBtn.disabled = false;
  // Consume the selected space after adopting the landing draft.
  if (taskSpaceId && window.getNewChatSpaceId?.()===taskSpaceId) window.clearNewChatSpaceId?.();
  // @ 选的产物/资产引用（new-chat pending）→ 提交进新会话 task_references，
  // 发送时后端自动并入 AI 可读（groupChat.send 合并 task_references）。
  if (typeof window !== 'undefined' && typeof window.commitNewChatTaskRefs === 'function') {
    await window.commitNewChatTaskRefs(convId);
  }
  // Unified execution entry: the landing pick (API model recipient and/or
  // execution-config override) follows the message. Recipient + override were
  // already transferred to convId above, so resolve against the new cid.
  const newChatExecConfig = _executionConfigForSend('conversation', recipientSnapshot);
  // 幂等键同样覆盖落地页首条消息（EC-07）：失败重发复用同一 id。
  let newChatSubmitRequestId;
  // 首页与会话路径使用相同的成员、点名和按来源配置载荷（复盘 2026-09-20：
  // 之前只有会话路径接了这个，首页手打 @ 的提交把结构化逻辑全绕过了）。
  // 载荷取自转移前的 new-chat 快照（成员/按来源配置随后随首条消息转入 convId），
  // 这也是会话路径 `_composerMemberPayload('conversation', draftText)` 的同一口径。
  const newChatHasMembers = Array.isArray(newChatMemberPayload.member_agent_ids)
    && newChatMemberPayload.member_agent_ids.length > 0;
  const newChatHasMentions = Array.isArray(newChatMemberPayload.mention_agent_ids)
    && newChatMemberPayload.mention_agent_ids.length > 0;
  const newChatMemberConfigSent = !!(newChatMemberPayload.execution_config
    || newChatMemberPayload.execution_configs);
  const extra = {
    ...(attachments.length ? { attachments } : {}),
    ...(useSelections.length ? { use_selections: useSelections } : {}),
    ...(references.length ? { references } : {}),
    // 有成员/点名时不再叠加单接收者路由（避免主进程"mention conflicts with recipient"）。
    ...((newChatHasMembers || newChatHasMentions) ? {} : _recipientRoutingFields(recipientSnapshot)),
    ...(!newChatMemberConfigSent && newChatExecConfig ? { execution_config: newChatExecConfig } : {}),
    ...newChatMemberPayload,
  };
  const transport=_freezeSubmitTransport(convId,content,extra,{
    text: draftText,
    mentions: newChatMentionSnapshot,
    quotes,
    attachments: draftItems,
    composer: window.composerMembers
      && typeof window.composerMembers.draftSelectionSnapshot === 'function'
      ? window.composerMembers.draftSelectionSnapshot('conversation')
      : null,
  });
  newChatSubmitRequestId=transport.id;
  const {content:frozenContent,...frozenExtra}=transport.envelope;
  frozenExtra.submit_request_id=transport.id;
  // 发送即清 composer 引用条（视觉反馈：引用已随消息发出）
  if (typeof window !== 'undefined' && typeof window.clearChatTaskRefChips === 'function') window.clearChatTaskRefChips();
  _armPendingSubmitDraft(convId, newChatSubmitRequestId);
  let sendResult = null;
  try {
    sendResult = await sendInCurrentConversation(frozenContent,frozenExtra);
  } catch (err) {
    _settlePendingSubmitDraft(convId, newChatSubmitRequestId, null);
    _convLog.warn('new chat submit acceptance unknown', err);
    return;
  }
  const accepted = _settlePendingSubmitDraft(convId, newChatSubmitRequestId, sendResult);
  if (accepted) _clearSubmitIntent(convId, newChatSubmitRequestId);
}


/** 纯交接短句：整句就是一个「继续/进度/交接」意图，没有附加任务内容。
 *  只有这种消息才允许走模板交接回复；任何带任务内容的句子（例如
 *  「继续这项工作，把这段工作内容整理成可汇报版本」）都必须进入真实模型
 *  回合，否则用户当前请求会被模板回复吞掉。 */
function _isPureHandoffIntent(text) {
  const compact = String(text || '')
    .replace(/[\s。！？!?~～、，,.…:：;；"'“”‘’（）()\-]/g, '');
  if (!compact) return false;
  return new Set([
    '继续', '继续工作', '继续这项工作', '继续执行', '接着做', '继续做', '接着',
    '交接', '工作交接', '进度', '进度如何', '进度怎么样了', '汇报进度',
    '现在做到哪里', '现在做到哪里了', '做到哪里了',
    '下一步准备怎么做', '哪些约束不能丢',
  ]).has(compact);
}

/** 模板交接回复：导入会话 + 纯交接短句 → 用真实数据直出三部分模板回复。
 *  命中并成功返回 true（已处理，发送流程跳过）。后端还会校验 imported，
 *  普通会话返回 not_imported，此时照常进入真实发送。 */
async function _tryTemplateHandoffReply(cid, raw) {
  if (!window.cogseed || typeof window.cogseed.invoke !== 'function') return false;
  const text = String(raw || '').trim();
  if (!_isPureHandoffIntent(text)) return false;
  try {
    const res = await window.cogseed.invoke('chats.handoffWelcomeReply', { conversationId: cid, text });
    if (!res || !res.ok) return false;
    _convLog.info('template handoff reply used', { cid, chars: String(res.text || '').length });
    // The backend appended the user message + commander reply to the transcript.
    await loadConversationHistory(cid, { preserveScroll: true });
    return true;
  } catch (err) {
    _convLog.warn('template handoff reply failed', { cid, error: err });
    return false;
  }
}

// ─── 多 Agent 提交载荷（FR-016/017） ──────────────────────────────────────
// 一次提交记录：正文（含点名标记）、点名身份、会话成员快照、本条分工（点名∩成员）
// 与按来源的模型配置。成员为空时完全沿用旧单接收者载荷。

// 提交幂等键（EC-07）：一次「提交意图」一个 id；未被接受时保留，重发复用同一个
// id，让主进程确认原提交而不是新建一次运行。草稿文字变了＝新的意图，换新 id。
const _submitIntentByCid = new Map();   // cid → { id, text }
const _pendingSubmitDraftByCid = new Map(); // cid → { id, draft }; kept until explicit acceptance
const _pendingSubmitDraftById = new Map(); // `${cid}::${id}` → { id, draft }
const _deferredComposerRosterByCid = new Map(); // UI-only canonical refresh, never an execution grant
function _armedPendingComposerSubmission(cid) {
  const key = _submitDraftKey(cid);
  const id = _submitIntentByCid.get(key)?.id;
  const pending = id && _pendingSubmitDraftById.get(`${key}::${id}`);
  return pending?.armed ? pending : null;
}
function _deferComposerRosterUntilAcceptance(actors, options) {
  if (!currentCid) return false;
  const key = _submitDraftKey(currentCid);
  const id = _submitIntentByCid.get(key)?.id;
  const pending = id && _pendingSubmitDraftById.get(`${key}::${id}`);
  if (!pending?.armed) return false;
  _deferredComposerRosterByCid.set(key, { actors: actors.map(actor => ({ ...actor })), options });
  return true;
}
function _flushAcceptedComposerRoster(cid, ownsSubmittedDraft) {
  const key = _submitDraftKey(cid), refresh = _deferredComposerRosterByCid.get(key);
  if (!refresh) return;
  _deferredComposerRosterByCid.delete(key);
  // A new user draft is authoritative over the old run's pending UI refresh.
  // Backend roster/cache state was already updated and is never discarded.
  if (ownsSubmittedDraft && currentCid === cid) _seedComposerFromBackendActors(refresh.actors, refresh.options);
}


// Read the current composer atoms to fence delayed submission receipts.
window.composerDraftSnapshot = function (target) {
  const cid = target === 'new-chat' ? (typeof DRAFT_CID === 'string' ? DRAFT_CID : 'main_chat') : currentCid;
  const selection = window.composerMembers?.draftSelectionSnapshot?.(target);
  // Display-label refreshes must not invalidate the submitted draft fence.
  // Identity/order, mentions and source config remain full ownership inputs.
  const composer = selection && { ...selection, members: selection.members?.map(member => {
    const { name: _displayName, ...identity } = member; return identity;
  }) };
  return JSON.stringify(_submitCanonical({
    text: document.getElementById(target === 'new-chat' ? 'new-chat-input' : 'chat-input')?.value || '',
    attachments: typeof _chatAttachList === 'function' ? _chatAttachList(cid) : [],
    quotes: typeof _getQuotes === 'function' ? _getQuotes(cid) : [],
    composer,
    recipient: typeof getChatRecipient === 'function' ? getChatRecipient(target) : null,
    config: typeof getExecOverride === 'function' ? getExecOverride(target) : null,
    uses: typeof getChatUseSelections === 'function' ? getChatUseSelections(target) : [],
  }));
};
function _capturePendingDraftFences(pending) {
  pending.composerFence = window.composerDraftState?.capture('conversation', pending.id);
  pending.recipientPick = _recipientDraftPick(currentCid);
}
function _armPendingSubmitDraft(cid, id) {
  const pending = _pendingSubmitDraftById.get(`${_submitDraftKey(cid)}::${String(id || '')}`);
  if (!pending || pending.armed) return;
  // Rebase once after this submission's synchronous composer clears. A later
  // retry must never claim edits made while the original receipt was pending.
  _capturePendingDraftFences(pending);
  pending.armed = true;
}

let _submitDraftAccount = null;
function _submitDraftKey(cid) {
  const uid=typeof currentUserId==='string'?currentUserId:'';
  if(_submitDraftAccount!==uid){_submitIntentByCid.clear();_pendingSubmitDraftByCid.clear();_pendingSubmitDraftById.clear();_deferredComposerRosterByCid.clear();_submitDraftAccount=uid;}
  return JSON.stringify([uid,String(cid||'')]);
}
function _submitCanonical(value) {
  if(Array.isArray(value))return value.map(_submitCanonical);
  if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().filter(k=>value[k]!==undefined && k!=='submit_request_id').map(k=>[k,_submitCanonical(value[k])]));
  return value;
}
function _submitPayloadFingerprint(cid,envelope) {
  const value=envelope&&typeof envelope==='object'?envelope:{content:String(envelope||'')};
  return JSON.stringify(_submitCanonical({account:typeof currentUserId==='string'?currentUserId:'',cid:String(cid||''),...value}));
}
function _freezeSubmitTransport(cid,content,extra,draft) {
  const envelope=JSON.parse(JSON.stringify({content,...extra}));
  const pending=_pendingSubmitDraftByCid.get(_submitDraftKey(cid));
  const atoms=_clonePendingSubmitDraft({...draft,envelope:null});
  if(pending?.draft.envelope && JSON.stringify(_submitCanonical({...pending.draft,envelope:null}))===JSON.stringify(_submitCanonical(atoms))) {
    if (window.composerDraftState?.owns('conversation', pending.composerFence)) pending.armed = false;
    return {id:pending.id,envelope:JSON.parse(JSON.stringify(pending.draft.envelope))};
  }
  const id=_submitRequestIdFor(cid,envelope);
  _holdPendingSubmitDraft(cid,id,{...draft,envelope},envelope);
  return {id,envelope};
}

function _clonePendingSubmitDraft(input) {
  const value = input && typeof input === 'object' ? input : {};
  const clone = (item) => {
    try { return JSON.parse(JSON.stringify(item)); } catch (_) { return item; }
  };
  return {
    text: String(value.text || ''),
    envelope:clone(value.envelope&&typeof value.envelope==='object'?value.envelope:null),
    mentions: clone(Array.isArray(value.mentions) ? value.mentions : []),
    quotes: clone(Array.isArray(value.quotes) ? value.quotes : []),
    attachments: clone(Array.isArray(value.attachments) ? value.attachments : []),
    composer: clone(value.composer && typeof value.composer === 'object' ? value.composer : null),
  };
}

function _holdPendingSubmitDraft(cid, id, draft, intentText = draft?.text) {
  const key = _submitDraftKey(cid);
  const idKey = `${key}::${String(id || '')}`;
  const existing = _pendingSubmitDraftById.get(idKey);
  if (existing && existing.id === id) return existing.draft;
  const frozen = _clonePendingSubmitDraft(draft);
  const pending = { id, text: String(draft?.text || ''), fingerprint:_submitPayloadFingerprint(cid,intentText), draft: frozen };
  _capturePendingDraftFences(pending);
  _pendingSubmitDraftById.set(idKey, pending);
  return frozen;
}

function _isExplicitSubmitAcceptance(result, cid, submitRequestId) {
  return !!result
    && result.accepted === true
    && String(result.cid || '') === String(cid || '')
    && String(result.submit_request_id || '') === String(submitRequestId || '');
}

function _restorePendingSubmitDraft(cid, draft) {
  if (String(currentCid || '') !== String(cid || '')) return;
  const input = document.getElementById('chat-input');
  if (input) {
    input.value = String(draft && draft.text || '');
    autoGrow(input, 200);
  }
  if (window.composerMembers) {
    if (typeof window.composerMembers.restoreDraftSnapshot === 'function' && draft?.composer) {
      window.composerMembers.restoreDraftSnapshot('conversation', draft.composer);
    }
    if (typeof window.composerMembers.setMentionSidecar === 'function') {
      window.composerMembers.setMentionSidecar('conversation', draft?.mentions || []);
    }
    if (typeof window.composerMembers.seedDraftTracking === 'function') {
      window.composerMembers.seedDraftTracking('conversation', draft?.text || '');
    }
  }
  const quotes = Array.isArray(draft?.quotes) ? draft.quotes : [];
  if (quotes.length) _quotesByCid.set(cid, quotes);
  else _quotesByCid.delete(cid);
  _renderQuotePreview(cid);
  _chatAttachSet(cid, Array.isArray(draft?.attachments) ? draft.attachments : []);
  if (typeof window !== 'undefined' && typeof window.renderChatTaskRefChips === 'function') {
    window.renderChatTaskRefChips();
  }
  try { syncChatRichComposerFromTextarea('chat-input'); } catch (_) {}
}

function _settlePendingSubmitDraft(cid, id, result) {
  const key = _submitDraftKey(cid);
  const idKey = `${key}::${String(id || '')}`;
  const pending = _pendingSubmitDraftById.get(idKey);
  if (!pending || pending.id !== id) return false;
  if (_isExplicitSubmitAcceptance(result, cid, id)) {
    const ownsSubmittedDraft = window.composerDraftState?.owns('conversation', pending.composerFence) === true;
    _pendingSubmitDraftById.delete(idKey);
    if (_pendingSubmitDraftByCid.get(key)?.id === id) _pendingSubmitDraftByCid.delete(key);
    _flushAcceptedComposerRoster(cid, ownsSubmittedDraft);
    if (ownsSubmittedDraft && pending.recipientPick && _recipientDraftPick(cid) === pending.recipientPick) {
      pending.recipientPick.accepted = true;
    }
    // Apply server-owned UI updates only to the submitted draft;
    // a newer user draft must not receive the old task's delayed floor.
    if (ownsSubmittedDraft) void _evaluateAutoRecipient(cid);
    return true;
  }
  _pendingSubmitDraftByCid.set(key, pending);
  if (window.composerDraftState?.owns('conversation', pending.composerFence)) {
    _restorePendingSubmitDraft(cid, pending.draft);
    _capturePendingDraftFences(pending);
  }
  return false;
}

function _submitRequestIdFor(cid, text) {
  const key = _submitDraftKey(cid);
  const pending = _pendingSubmitDraftByCid.get(key);
  if (pending && pending.fingerprint === _submitPayloadFingerprint(cid,text)) return pending.id;
  const current = _submitIntentByCid.get(key);
  if (current && current.fingerprint === _submitPayloadFingerprint(cid,text)) return current.id;
  return _newSubmitRequestId(cid, text);
}

function _mintSubmitRequestId() {
  return `req_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function _newSubmitRequestId(cid, text) {
  const key = _submitDraftKey(cid);
  const id = `req_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  _submitIntentByCid.set(key, { id, fingerprint:_submitPayloadFingerprint(cid,text) });
  return id;
}

function _clearSubmitIntent(cid, id) {
  const key = _submitDraftKey(cid);
  const current = _submitIntentByCid.get(key);
  if (current && (!id || current.id === id)) _submitIntentByCid.delete(key);
}

/** 去掉点名标记后的「任务意图」文本：只剩成员/空白/标点＝没有明确意图（EC-06）。 */
function _composerIntentText(text, target = 'conversation') {
  let out = String(text || '');
  const cm = window.composerMembers;
  if (cm && typeof cm.mentionTokensForTarget === 'function') {
    for (const token of cm.mentionTokensForTarget(target, out).slice().reverse()) {
      out = out.slice(0, token.start) + out.slice(token.end);
    }
  }
  // 只看空白与标点；emoji 等符号（\p{S}）本身可以是有效意图（例如单独的点赞表情）。
  return out.replace(/[\s\p{P}]/gu, '');
}

function _composerMentionIdsIn(target, text) {
  const cm = window.composerMembers;
  if (!cm) return [];
  return typeof cm.mentionIdsForTarget === 'function'
    ? cm.mentionIdsForTarget(target, text)
    : [];
}

/** 成员 + 点名 + 按来源配置的载荷片段；没有显式成员时返回 {}。 */
function _composerMemberPayload(target, text) {
  const cm = window.composerMembers;
  if (!cm) return {};
  const members = cm.getMembers(target);
  const mentions = _composerMentionIdsIn(target, text || '');
  // 没有显式成员、正文里也没有点名 → 完全走旧路径，不发成员载荷。
  if (!members.length && !mentions.length) return {};
  const out = {};
  // 手打 @ 也算本条点名：只留痕（审计 / 顺序协作判定），不因此自动增员（FR-004）。
  if (mentions.length) out.mention_agent_ids = mentions;
  if (!members.length) return out;
  // 协调者（CogSeed）不是 agent 成员：把它塞进 member_agent_ids 会让主进程按
  // agent 校验失败并整条拒绝提交，所以这里只发真正的执行者 id（FR-003）。
  const agentIds = cm.agentMemberIds ? cm.agentMemberIds(members) : [];
  if (agentIds.length) out.member_agent_ids = agentIds;
  const groups = cm.configGroups(target);
  const configs = cm.sourceConfigSnapshot(target);
  if (groups.length === 1 && configs && configs[groups[0].id]) {
    // 单一来源：沿用既有单套 execution_config 语义（内部共享或唯一外接）。
    out.execution_config = configs[groups[0].id];
  } else if (groups.length > 1 && configs) {
    // 多来源：按来源下发，绝不把内部连接/模型串到外接实例（FR-007/SC-002）。
    out.execution_configs = configs;
  }
  return out;
}

/**
 * A2A 发送侧（AC-04）：这条消息是不是「只点名了联系人」。
 *
 * 返回 null＝不是发给联系人的消息，走原来的本地流程；返回 { handled } 时调用方
 * 直接结束提交（已经发出去了，或者被守卫拦下了并给了提示）。
 *
 * 判断只看结构化信息：点名 id 是否命中联系人列表、有没有附件、有没有同时点名本
 * 方 Agent——不做名字正则匹配，避免把普通文字当成收件人。
 */
/** Find an unresolved address, retaining all longest-name identities. Existing
 * atoms are authoritative; plain local names keep their existing local route. */
function _contactMentionFromText(raw, contacts, target, structuredTokens = []) {
  const cm = window.composerMembers;
  const localRows = cm && typeof cm.memberRows === 'function'
    ? cm.memberRows(target, 'mentions').filter((row) => row.kind !== 'contact' && !row.unavailable)
    : [];
  const localTable = cm && typeof cm.mentionTableFrom === 'function'
    ? cm.mentionTableFrom(localRows.filter((row) => row.kind === 'agent')
      .map((row) => ({ agent_id: row.key, name: row.name })))
    : [];
  const entries = localTable.concat((contacts || [])
    .filter((row) => row && row.user_id && row.name)
    .map((row) => ({ id: String(row.user_id), name: String(row.name), kind: 'contact', unavailable: row.online === false })));
  const text = String(raw || '');
  const word = /[A-Za-z0-9_\u4e00-\u9fff-]/;
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '@' || (start > 0 && word.test(text[start - 1]))) continue;
    if (structuredTokens.some((token) => start >= token.start && start < token.end)) continue;
    let longest = 0;
    let candidates = [];
    for (const entry of entries) {
      for (const name of [entry.name].concat(entry.aliases || [])) {
        if (!name || name.length < longest) continue;
        if (text.slice(start + 1, start + 1 + name.length).toLowerCase() !== name.toLowerCase()) continue;
        const end = start + 1 + name.length;
        if (text[end] && word.test(text[end])) continue;
        if (structuredTokens.some((token) => token.start < end && token.end > start)) continue;
        if (name.length > longest) { longest = name.length; candidates = []; }
        const kind = entry.kind || 'commander';
        const key = `${kind}:${entry.id}`;
        if (!candidates.some((candidate) => candidate.key === key)) candidates.push({ ...entry, kind, key });
      }
    }
    if (candidates.some((candidate) => candidate.kind === 'contact')) {
      return { start, end: start + 1 + longest, name: text.slice(start + 1, start + 1 + longest), candidates };
    }
    start += longest;
  }
  return null;
}

let _a2aQuestionSendState = null;
let _a2aComposerFreshnessState = null;
let _a2aRecipientConfirmation = null;

async function _confirmA2ARecipient(target, cid, mention) {
  if (_a2aRecipientConfirmation) return { handled: true };
  const cm = window.composerMembers;
  if (!cm || typeof cm.setMentionSidecar !== 'function' || typeof uiFormModal !== 'function') {
    uiToast(t('composer.a2a.confirm_recipient'), { variant: 'warning' });
    return { handled: true };
  }
  const inputId = target === 'new-chat' ? 'new-chat-input' : 'chat-input';
  const input = document.getElementById(inputId);
  if (!input) return { handled: true };
  const value = String(input.value || '');
  const view = String(currentView || '');
  const activeCid = String(currentCid || '');
  const freshness = _captureA2AComposerFreshness(target, cid);
  const sidecar = JSON.stringify(cm.mentionSidecarSnapshot(target));
  const fresh = () => _isA2AComposerFresh(freshness)
    && document.getElementById(inputId) === input
    && String(input.value || '') === value
    && String(currentView || '') === view
    && String(currentCid || '') === activeCid
    && JSON.stringify(cm.mentionSidecarSnapshot(target)) === sidecar;
  let selected = '';
  const labels = () => ({
    title: t('composer.a2a.recipient_title'),
    closeLabel: t('common.cancel'),
    cancelLabel: t('composer.a2a.recipient_edit'),
    submitLabel: t('composer.a2a.recipient_confirm'),
    busyLabel: t('composer.a2a.recipient_confirm'),
    bodyHtml: uiForm({
      ariaLabel: t('composer.a2a.recipient_title'),
      fields: [{ html: uiField({
        id: 'a2a-recipient-choice', label: t('composer.a2a.recipient_target'),
        hint: t('composer.a2a.recipient_hint'), required: true,
        control: {
          kind: 'select', value: selected, placeholder: t('composer.a2a.recipient_placeholder'),
          options: mention.candidates.map((candidate) => ({
            value: candidate.key,
            label: `${candidate.name} · ${t(candidate.kind === 'contact' ? 'composer.a2a.recipient_external' : 'composer.a2a.recipient_local')}`,
            hint: candidate.id + (candidate.unavailable ? ` · ${t('composer.members.contact_offline')}` : ''),
          })),
        },
      }) }],
    }),
  });
  const modal = uiFormModal({
    ...labels(), initialFocus: '[data-ui-modal-close]',
    onSubmit: () => {
      if (!fresh()) { modal.close(null, 'stale'); return; }
      const candidate = mention.candidates.find((item) => item.key === selected && !item.unavailable);
      if (!candidate) { modal.setFeedback(t('composer.a2a.recipient_required')); return; }
      modal.close(candidate.key, 'confirmed');
    },
  });
  _a2aRecipientConfirmation = modal;
  let selects = [];
  const releaseSelects = () => { selects.forEach((select) => select.destroy()); selects = []; };
  const hydrate = () => {
    selects = hydrateUiFormSelects(modal.dialog, {
      'a2a-recipient-choice': (next) => { selected = next; modal.setFeedback(''); },
    }) || [];
  };
  const relocalize = () => { releaseSelects(); modal.update(labels()); hydrate(); };
  window.addEventListener('i18n-change', relocalize);
  try {
    hydrate();
    const result = await modal;
    if (!result.value || !fresh()) return { handled: true };
    const latest = _contactMentionFromText(value, window.getComposerContactCandidates() || [], target,
      cm.mentionTokensForTarget(target, value));
    const candidate = latest && latest.start === mention.start && latest.end === mention.end
      && latest.candidates.find((item) => item.key === result.value && !item.unavailable);
    if (!candidate) return { handled: true };
    const end = mention.end + (/^\s*/.exec(value.slice(mention.end)) || [''])[0].length;
    cm.setMentionSidecar(target, cm.mentionSidecarSnapshot(target).concat({
      id: candidate.id, kind: candidate.kind, name: mention.name, start: mention.start, end,
      text: value.slice(mention.start, end),
    }));
    cm.seedDraftTracking(target, value);
    // Confirmation changes the atom identity without changing its visible text.
    if (typeof syncChatRichComposerFromTextarea === 'function') syncChatRichComposerFromTextarea(inputId, { force: true });
    input.dispatchEvent(new Event('input', { bubbles: true }));
    uiToast(t('composer.a2a.recipient_ready'), { i18nKey: 'composer.a2a.recipient_ready' });
    return { handled: true };
  } finally {
    window.removeEventListener('i18n-change', relocalize);
    releaseSelects();
    modal.close(null, 'cleanup');
    if (_a2aRecipientConfirmation === modal) _a2aRecipientConfirmation = null;
    _releaseA2AComposerFreshness(freshness);
  }
}

function _getA2AQuestionSendState() {
  if (_a2aQuestionSendState) return _a2aQuestionSendState;
  const guards = typeof window !== 'undefined' ? window.a2aComposeGuards : null;
  if (!guards || typeof guards.createQuestionSendState !== 'function') return null;
  _a2aQuestionSendState = guards.createQuestionSendState({
    maxPreparedPerComposer: 16,
    maxPreparedRecords: 64,
  });
  return _a2aQuestionSendState;
}

function _getA2AComposerFreshnessState() {
  if (_a2aComposerFreshnessState) return _a2aComposerFreshnessState;
  const guards = typeof window !== 'undefined' ? window.a2aComposeGuards : null;
  if (!guards || typeof guards.createComposerFreshnessState !== 'function') return null;
  _a2aComposerFreshnessState = guards.createComposerFreshnessState({
    maxRevisionIdentities: 64,
  });
  return _a2aComposerFreshnessState;
}

function _markA2AComposerChanged(target, cid) {
  return _a2aComposerFreshnessState
    ? _a2aComposerFreshnessState.bumpComposer(target, cid)
    : 0;
}

function _markA2ASurfaceChanged() {
  return _a2aComposerFreshnessState ? _a2aComposerFreshnessState.bumpSurface() : 0;
}

function _captureA2AComposerFreshness(target, cid) {
  const state = _getA2AComposerFreshnessState();
  return state ? state.capture(target, cid) : null;
}

function _isA2AComposerFresh(token) {
  return !!(_a2aComposerFreshnessState && _a2aComposerFreshnessState.matches(token));
}

function _releaseA2AComposerFreshness(token) {
  return !!(_a2aComposerFreshnessState && _a2aComposerFreshnessState.release(token));
}

async function _a2aPreparedRequest(target, cid, contactUserId, text) {
  const state = _getA2AQuestionSendState();
  if (!state) return null;
  return state.prepare(
    { target, cid, contactUserId, text },
    () => window.cogseed.invoke('a2a.conversation.prepare', { contactUserId }),
    () => { _convLog.warn('a2a conversation prepare failed'); },
  );
}

function _clearA2APreparedRequest(target, cid, contactUserId, text, record) {
  const state = _getA2AQuestionSendState();
  return state ? state.clearPrepared({ target, cid, contactUserId, text }, record) : false;
}

async function _tryA2AContactSend(target, cid, raw) {
  const threadConversation = target === 'conversation' && cid ? _conversationById(cid) : null;
  const threadMarker = threadConversation && threadConversation.a2a;
  const cm = window.composerMembers;
  const contacts = typeof window.getComposerContactCandidates === 'function'
    ? (window.getComposerContactCandidates() || [])
    : [];
  const input = document.getElementById(target === 'new-chat' ? 'new-chat-input' : 'chat-input');
  const draftText = input && String(input.value || '').trim() === String(raw || '').trim()
    ? String(input.value || '') : String(raw || '');
  const mentionIds = cm && typeof cm.mentionIdsForTarget === 'function'
    ? (cm.mentionIdsForTarget(target, draftText) || [])
    : [];
  const contactIds = contacts.map((row) => String((row && row.user_id) || '')).filter(Boolean);
  const structuredTokens = cm && typeof cm.mentionTokensForTarget === 'function'
    ? cm.mentionTokensForTarget(target, draftText) : [];
  const tokenKinds = new Map(structuredTokens.map((token) => [String(token.id), token.kind]));
  // D1: outbound is authorised only by a structured token in the *current* draft.
  // The session marker, a previous message, the leftover recipient chip and a
  // typed "@DisplayName" all used to authorise a send here; each of them sends a
  // message the user never addressed to anyone.
  // Candidate availability cannot change an already-bound external identity.
  // The peer marker identifies legacy atoms only; it never authorizes a send.
  const structuredContacts = mentionIds.map(String).filter((id) => tokenKinds.get(id) === 'contact'
    || (!tokenKinds.get(id) && (contactIds.includes(id) || id === String(threadMarker?.peer_user_id || ''))));
  const localMentions = mentionIds.filter((id) => !structuredContacts.includes(String(id)));
  const typedContact = _contactMentionFromText(draftText, contacts, target, structuredTokens);
  if (typedContact) return _confirmA2ARecipient(target, cid, typedContact);

  if (threadMarker && threadMarker.state === 'ended' && structuredContacts.length) {
    // A finished exchange forbids further outbound asks only. Ordinary local
    // discussion still follows the normal conversation-validity rules.
    const key = 'composer.a2a.send_failed_not_contact';
    let message = typeof t === 'function' ? t(key) : key;
    if (!message || message === key) message = '已不是联系人，无法继续发送';
    if (typeof uiAlert === 'function') await uiAlert(message);
    return { handled: true };
  }

  const toastBlocked = (key, fallback) => {
    const text = typeof t === 'function' ? t(key) : key;
    if (typeof uiToast === 'function') uiToast(text && text !== key ? text : fallback, { variant: 'warning' });
    return { handled: true };
  };
  const localIds = new Set(['commander']);
  if (typeof window.getComposerAgentList === 'function') {
    for (const agent of window.getComposerAgentList() || []) {
      if (agent && agent.agent_id) localIds.add(String(agent.agent_id));
    }
  }
  if (cm && typeof cm.getMembers === 'function') {
    for (const member of cm.getMembers(target)) {
      if (member.kind === 'agent') localIds.add(String(member.id));
    }
  }
  const unresolvedIdentity = structuredTokens.some((token) => token.id && !token.kind
    && !structuredContacts.includes(String(token.id)) && !localIds.has(String(token.id)));
  if (unresolvedIdentity || structuredContacts.some((id) => !contactIds.includes(id))) {
    return toastBlocked('composer.a2a.recipient_unavailable', '接收目标当前不可用，请重新选择后发送');
  }
  if (!structuredContacts.length) return null;
  const attachments = (typeof _chatAttachList === 'function' ? _chatAttachList(target === 'new-chat' ? DRAFT_CID : cid) : [])
    .filter((item) => item.status !== 'error');
  if (attachments.length) return toastBlocked('composer.a2a.blocked_attachments', 'A2A 对话暂不支持附件');
  if (localMentions.length) {
    return toastBlocked('composer.a2a.blocked_mixed_recipients', '发给对方的消息不能同时发给本方 Agent');
  }
  if (structuredContacts.length > 1) {
    return toastBlocked('composer.a2a.blocked_many_contacts', '一次只能问一个联系人，请只保留一个收件人');
  }

  // Strip the mention tokens: the peer should read the question, not our @address.
  let text = draftText;
  if (typeof cm.mentionTokensForTarget === 'function') {
    for (const token of cm.mentionTokensForTarget(target, text).slice().reverse()) {
      text = text.slice(0, token.start) + text.slice(token.end);
    }
  }
  text = text.trim().replace(/[ \t]{2,}/g, ' ');
  if (!text) return toastBlocked('composer.a2a.question_required', '请填写要问对方的问题；仅点名或引用不会发送');

  const contactId = String(structuredContacts[0]);
  const guards = window.a2aComposeGuards;
  const sendState = _getA2AQuestionSendState();
  const freshnessState = _getA2AComposerFreshnessState();
  if (!guards || typeof guards.questionRoute !== 'function' || !sendState || !freshnessState) {
    _convLog.error('a2a compose guards unavailable');
    const message = typeof t === 'function'
      ? t('composer.a2a.send_failed', '没能发给对方，请稍后重试')
      : '没能发给对方，请稍后重试';
    if (typeof uiAlert === 'function') await uiAlert(message);
    return { handled: true };
  }
  const sendIdentity = { target, cid, contactUserId: contactId, text };
  const inputId = target === 'new-chat' ? 'new-chat-input' : 'chat-input';
  const completionContext = {
    inputId,
    submittedInput: document.getElementById(inputId),
    submittedView: typeof currentView === 'undefined' ? '' : String(currentView || ''),
    submittedCid: typeof currentCid === 'undefined' ? '' : String(currentCid || ''),
    submittedFreshness: _captureA2AComposerFreshness(target, cid),
    clearedFreshness: null,
    composerMembers: cm,
  };
  completionContext.submittedValue = completionContext.submittedInput
    ? String(completionContext.submittedInput.value || '')
    : null;
  const releaseCompletionContext = (context) => {
    if (!context) return;
    _releaseA2AComposerFreshness(context.submittedFreshness);
    _releaseA2AComposerFreshness(context.clearedFreshness);
    context.submittedFreshness = null;
    context.clearedFreshness = null;
  };
  const isThreadPeer = !!threadMarker && String(threadMarker.peer_user_id || '') === contactId;
  return sendState.runSend(sendIdentity, async (claimLatestContext) => {
    const preparedRecord = await _a2aPreparedRequest(target, cid, contactId, text);
    if (!preparedRecord) {
      const message = typeof t === 'function'
        ? t('composer.a2a.send_failed', '没能发给对方，请稍后重试')
        : '没能发给对方，请稍后重试';
      if (typeof uiAlert === 'function') await uiAlert(message);
      return { handled: true };
    }
    const route = guards.questionRoute({
      contactUserId: contactId,
      // "Continue" is chosen by the structured token matching this thread's peer,
      // never by the thread merely existing.
      threadConversationId: isThreadPeer ? cid : '',
      requestId: preparedRecord.requestId,
    });
    let result = null;
    try {
      result = await window.cogseed.invoke('a2a.question.send', { ...route, text });
    } catch (err) {
      _convLog.warn('a2a question send failed', err);
    }
    if (!result || !result.sent) {
      const reason = (result && result.error) || 'delivery_failed';
      const key = `composer.a2a.send_failed_${reason}`;
      let message = typeof t === 'function' ? t(key) : key;
      if (!message || message === key) message = t('composer.a2a.send_failed', '没能发给对方，请稍后重试');
      if (typeof uiAlert === 'function') await uiAlert(message);
      return { handled: true };
    }

    _clearA2APreparedRequest(target, cid, contactId, text, preparedRecord);
    const context = typeof claimLatestContext === 'function' ? claimLatestContext() : null;
    if (!context) return { handled: true };
    const expectedView = target === 'new-chat' ? 'new-chat' : 'conversation';
    const submittedSurfaceMatches = (expectedValue, freshness = context.submittedFreshness) => {
      const activeInput = document.getElementById(context.inputId);
      if (activeInput !== context.submittedInput || context.submittedView !== expectedView) return false;
      if (String(currentView || '') !== context.submittedView) return false;
      if (target === 'conversation'
        && (context.submittedCid !== String(cid || '') || String(currentCid || '') !== context.submittedCid)) return false;
      if (!_isA2AComposerFresh(freshness)) return false;
      return !activeInput || String(activeInput.value || '') === expectedValue;
    };
    if (!submittedSurfaceMatches(context.submittedValue)) return { handled: true };
    if (context.submittedInput) {
      context.submittedInput.value = '';
      if (typeof syncChatRichComposerFromTextarea === 'function') syncChatRichComposerFromTextarea(context.inputId);
      autoGrow(context.submittedInput, target === 'new-chat' ? 260 : 200);
    }
    if (typeof _clearDraft === 'function') _clearDraft(cid || DRAFT_CID);
    _clearQuotes(cid || DRAFT_CID);
    if (context.composerMembers && typeof context.composerMembers.resetDraftTracking === 'function') {
      context.composerMembers.resetDraftTracking(target);
    }
    context.clearedFreshness = _captureA2AComposerFreshness(target, cid);
    _releaseA2AComposerFreshness(context.submittedFreshness);
    context.submittedFreshness = null;
    if (typeof loadConversations === 'function') {
      try { await loadConversations({ startup: false }); } catch (_) { /* Sidebar refresh is best-effort. */ }
    }
    if (!submittedSurfaceMatches('', context.clearedFreshness)) return { handled: true };
    if (result.conversationId && typeof setView === 'function') {
      setView('conversation', result.conversationId);
    }
    const toastKey = result.error === 'not_contact'
      ? 'composer.a2a.sent_contact_ended'
      : 'composer.a2a.sent';
    const sentToast = typeof t === 'function' ? t(toastKey) : '';
    if (sentToast && sentToast !== toastKey && typeof uiToast === 'function') {
      uiToast(sentToast, { variant: result.error === 'not_contact' ? 'warning' : 'info' });
    }
    return { handled: true };
  }, completionContext, releaseCompletionContext);
}

async function handleChatSubmit() {
  _convLog.info('[cli-fallback] handleChatSubmit entered', { currentCid });
  const input = document.getElementById('chat-input');
  const draftText = String(input.value || '');
  const raw = draftText.trim();
  if (!currentCid) return;
  if (window.getPersonalBotConversationBinding?.(currentCid)?.availability?.canSend === false) {
    await uiAlert(t('personal_bot.binding_unavailable'));
    return;
  }
  // A bare quote with no extra text is a legitimate "look at this" forward;
  // only reject when both the textarea AND the quote are empty.
  if (!raw && !_getQuotes(currentCid).length) return;
  // 首页与会话用同一条意图检查（MA-08）：仅 @、仅标点或空白不启动模型。
  const convIntentAttachments = (typeof _chatAttachList === 'function' ? _chatAttachList(currentCid) : [])
    .filter((item) => item.status !== 'error');
  if (!_getQuotes(currentCid).length && !convIntentAttachments.length && !_hasTaskIntent(input.value, 'conversation')) {
    await uiAlert(t('run_center.create_task_required'));
    return;
  }
  _retireSlowSwitchIntent(currentCid);
  // A2A 发送侧（AC-04）：点名联系人 ＝ 问对方的助理，不走本地运行，也不需要本方模型。
  const a2aSend = await _tryA2AContactSend('conversation', currentCid, raw);
  if (a2aSend && a2aSend.handled) return;
  // Template handoff reply: when the user sends a handoff/continue prompt on an
  // imported conversation, answer instantly from real CogSeed data (three-part
  // template) instead of running a slow CLI/LLM turn. Only when this
  // conversation has a welcome template (i.e. is an imported conversation).
  const handoffHandled = await _tryTemplateHandoffReply(currentCid, raw);
  if (handoffHandled) {
    input.value = '';
    autoGrow(input, 200);
    _clearDraft(currentCid);
    return;
  }
  if (!(await _ensureModelOrCliFallback(currentCid, 'conversation', draftText))) return;

  const cid = currentCid;
  const quotes = _getQuotes(cid).slice();
  const references = _referenceSnapshotsForQuotes(quotes);
  // 无模型降级到 fallback CLI agent 时，若消息以旧 @ 前缀开头（用户 @ 的
  // 智能体当前没有 agent 记录），必须把前缀换成 fallback agent 的名字——
  // 否则后端 router 按旧 @ 解析失败回退 commander → 弹「未配置模型」。
  // 注意：仅当 @令牌 在已注册智能体目录里解析不到（确实是旧 @ 前缀）时才改写。
  // 若 @令牌 是有效的显式提及（如「切换并继续」重建的 @新目标），必须原样
  // 保留——否则显式切换的目标会被当前接收者（失败的那个）覆盖，「选哪个都
  // 仍路由回失败的那个」。
  let effectiveRaw = raw;
  const fbRecipient = _activeRecipient('conversation');
  const fallbackAgentId = (fbRecipient && fbRecipient.kind === 'agent' && fbRecipient.id) ? fbRecipient.id : '';
  if (fallbackAgentId && _LEADING_MENTION_RE.test(effectiveRaw) && !_leadingMentionResolvesAgent(effectiveRaw)) {
    const fbName = _recipientPrefixName({ kind: 'agent', id: fallbackAgentId });
    if (fbName) {
      effectiveRaw = '@' + fbName + ' ' + effectiveRaw.replace(/^@[A-Za-z0-9_一-鿿-]+\s?/u, '');
      _convLog.info('[cli-fallback] rewrote mention prefix to fallback agent', { cid, fb: fbName });
    }
  }
  const requestText = effectiveRaw || t('chat.reference_default_prompt');
  const useSelections = (typeof getChatUseSelections === 'function')
    ? getChatUseSelections('conversation')
    : [];
  const attachList = _chatAttachList(cid);
  if (attachList.some((a) => a.status === 'uploading')) {
    await uiAlert(t('chat.attach_still_uploading'));
    return;
  }
  const attachments = attachList.filter((a) => a.status !== 'error').map((a) => a.name);
  // EC-06：正文只剩成员标记 / 空白 / 标点时没有明确任务意图，不启动运行；
  // 附件或引用仍在时沿用既有规则（引用本身就是「看这个」的有效意图）。
  if (!_composerIntentText(draftText) && !attachments.length && !quotes.length) {
    uiToast(t('composer.members.need_task'), { variant: 'warning' });
    try { focusChatRichComposer(input); } catch (_) {}
    return;
  }
  _convLog.info('chat submit', { cid, length: raw.length, use: useSelections.map((sel) => sel.kind), attachments: attachments.length });
  if (window.Monitor) (() => {})('chat_send', {
    source_view: 'conversation',
    content_length: raw.length,
    has_skill: useSelections.some((sel) => sel.kind === 'skill'),
    has_connector: useSelections.some((sel) => sel.kind === 'connector'),
    attachment_count: attachments.length,
  });

  // If this conversation is already streaming OR has queued items waiting,
  // enqueue the new message instead of sending it now. Keep the raw text so
  // inline skill / connector tokens are expanded fresh when it is sent.
  // References are captured into the queue sidecar at enqueue time. This
  // keeps each queued message tied to the selection visible when Send was
  // pressed, even if the composer draft is changed before queue drain.
  const recipientSnapshot = _takeRecipientSnapshotForSend('conversation');
  // Freeze routing and recovery identity before body transforms or autoGrow
  // clear the draft sidecar. Never reparse trimmed text for stable identities.
  const memberPayload = _composerMemberPayload('conversation', draftText);
  const mentionSnapshot = window.composerMembers
    && typeof window.composerMembers.mentionSidecarSnapshot === 'function'
    ? window.composerMembers.mentionSidecarSnapshot('conversation')
    : [];
  if (isConvPending(cid) || (messageQueues.get(cid) || []).length) {
    if (attachments.length) {
      await uiAlert(t('chat.attach_queue_blocked'));
      return;
    }
    const queuedExecConfig = _executionConfigForSend('conversation', recipientSnapshot);
    // 排队消息同样要冻结本次成员 / 点名 / 按来源配置（FR-016）：排到队列末尾才真正
    // 发送，若只带 legacy 单套配置，多成员快照就会丢。
    const queuedMemberPayload = memberPayload;
    const queuedHasMemberConfig = !!(queuedMemberPayload.execution_config
      || queuedMemberPayload.execution_configs);
    const queuedBody=(typeof transformWithChatUseAsync==='function')?await transformWithChatUseAsync(requestText):transformWithChatUse(requestText);
    const queuedContent=applyRecipientPrefix(queuedBody,'conversation',{recipientSnapshot});
    const queuedExtra={...(useSelections.length?{use_selections:useSelections}:{}),
      ...(references.length?{references}:{}),..._recipientRoutingFields(recipientSnapshot),
      ...(!queuedHasMemberConfig&&queuedExecConfig?{execution_config:queuedExecConfig}:{}),...queuedMemberPayload};
    if(queuedMemberPayload.member_agent_ids?.length||queuedMemberPayload.mention_agent_ids?.length){delete queuedExtra.recipient_agent_id;delete queuedExtra.recipient_origin;}
    const queuedTransport=_freezeSubmitTransport(cid,queuedContent,queuedExtra,{text:draftText,mentions:mentionSnapshot,quotes,attachments:attachList,
      composer:window.composerMembers?.draftSelectionSnapshot?.('conversation')||null});
    const {content:queuedFrozenContent,...queuedFrozenExtra}=queuedTransport.envelope;

    _clearQuotes(cid);
    input.value = '';
    autoGrow(input, 200);
    if (window.composerMembers && typeof window.composerMembers.resetDraftTracking === 'function') {
      window.composerMembers.resetDraftTracking('conversation');
    }
    _clearDraft(cid);
    _armPendingSubmitDraft(cid, queuedTransport.id);
    enqueueMessage(cid,queuedFrozenContent,null,{direct:true,extra:{...queuedFrozenExtra,submit_request_id:queuedTransport.id}});
    return;
  }

  const transformedText = (typeof transformWithChatUseAsync === 'function')
    ? await transformWithChatUseAsync(requestText)
    : transformWithChatUse(requestText);
  const content = applyRecipientPrefix(
    transformedText,
    'conversation',
    { recipientSnapshot },
  );
  // 多 Agent：成员名单存在时由成员载荷接管配置与路由（单成员等价于原
  // recipient 语义；多成员交给 commander 按分工编排。点名身份只来自
  // chooser 边车；手打/粘贴的 @display-name 保留可见文本但不参与路由。
  const hasMembers = Array.isArray(memberPayload.member_agent_ids)
    && memberPayload.member_agent_ids.length > 0;
  const hasMentions = Array.isArray(memberPayload.mention_agent_ids)
    && memberPayload.mention_agent_ids.length > 0;
  // Unified execution entry: per-task model / effort picks (API-connection
  // model recipient or execution-config chip override). Like the structured
  // route above, an explicit @mention overrides the chip target — the task
  // config must not leak onto a differently-routed turn.
  const executionConfig = (hasMentions || hasMembers)
    ? undefined
    : _executionConfigForSend('conversation', recipientSnapshot);
  const extra = {
    ...(attachments.length ? { attachments } : {}),
    ...(useSelections.length ? { use_selections: useSelections } : {}),
    ...(references.length ? { references } : {}),
    ...((hasMentions || hasMembers) ? {} : _recipientRoutingFields(recipientSnapshot)),
    ...(executionConfig ? { execution_config: executionConfig } : {}),
    ...((hasMembers || hasMentions) ? memberPayload : {}),
  };
  const transport=_freezeSubmitTransport(cid,content,extra,{
    text: draftText,
    mentions: mentionSnapshot,
    quotes,
    attachments: attachList,
    composer: window.composerMembers
      && typeof window.composerMembers.draftSelectionSnapshot === 'function'
      ? window.composerMembers.draftSelectionSnapshot('conversation')
      : null,
  });
  const submitRequestId=transport.id;
  const {content:frozenContent,...frozenExtra}=transport.envelope;
  frozenExtra.submit_request_id=submitRequestId;
  _clearQuotes(cid);
  input.value = '';
  autoGrow(input, 200);
  _clearDraft(cid);
  // Clear chip area immediately — the server will return with the final
  // attachment state tied to the user message record. If the send fails or
  // is aborted, the files remain on disk but the user can re-attach via the
  // "+" button (listAttachments shows what's still there).
  if (attachments.length) _chatAttachClear(cid);
  // 发送即清 composer 引用条（视觉反馈：引用已随消息发出）
  if (typeof window !== 'undefined' && typeof window.clearChatTaskRefChips === 'function') window.clearChatTaskRefChips();
  // 「发送后自动清空」不是手动删除标记：重置标记基线，会话成员与模型配置保留
  // （FR-002/FR-016）。
  if (window.composerMembers) window.composerMembers.resetDraftTracking('conversation');
  _armPendingSubmitDraft(cid, submitRequestId);
  let sendResult = null;
  try {
    sendResult = await sendInCurrentConversation(frozenContent,frozenExtra);
  } catch (err) {
    _settlePendingSubmitDraft(cid, submitRequestId, null);
    _convLog.warn('chat submit acceptance unknown', err);
    return;
  }
  const accepted = _settlePendingSubmitDraft(cid, submitRequestId, sendResult);
  if (accepted) _clearSubmitIntent(cid, submitRequestId);
}

// One transient controller per conversation send. Multi-cid support comes
// from keying this map on cid — user can send in A, navigate to B, and
// trigger a second send in B; each send owns its own controller with its
// own AbortController. Entries are dropped on done via the hooks below.
const _convChatCtrls = new Map();  // cid → controller

function _observerShouldDeferCleanup(cid, allowWithController) {
  return !!allowWithController && _convChatCtrls.has(cid);
}

const _taskTurnRuns = new Map();
const _TASK_TURN_PROCESS_MAX_ITEMS = 120;
const _TASK_TURN_PROCESS_MAX_CHARS = 500;

function _taskTurnRunId() {
  try {
    if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (_) { /* ignore */ }
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function _taskTurnStart(cid, content, extra, startedAt) {
  if (!cid) return;
  const attachments = Array.isArray(extra && extra.attachments) ? extra.attachments.map(String) : [];
  const ts = Math.round(startedAt || Date.now());
  _taskTurnRuns.set(cid, {
    cid,
    runId: _taskTurnRunId(),
    userText: String(content || ''),
    startedAtMs: ts,
    messages: [{
      role: 'user',
      actor: 'user',
      text: String(content || ''),
      created_at_ms: ts,
      attachment_count: attachments.length,
      attachment_names: attachments,
      initial: true,
    }],
    messageKeys: new Set(['initial_user']),
    initialUserEventMatched: false,
    assistantMessages: [],
    agentIds: [],
    agentNameById: {},
    skillIds: [],
    skillNameById: {},
    toolNames: [],
    toolCallCount: 0,
    processEvents: [],
    processKeys: new Set(),
    attachmentNames: attachments,
    attachmentCount: attachments.length,
    errorMessage: '',
    errorType: '',
    errorStage: '',
    partial: false,
  });
}

function _taskTurnRun(cid) {
  return _taskTurnRuns.get(cid) || null;
}

function _taskTurnAgentName(actorId, cid) {
  const id = String(actorId || '').trim();
  if (!id || id === 'user') return '';
  if (id === 'commander') {
    return (typeof t === 'function') ? t('chat.from_commander') : 'Commander';
  }
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const found = _agentsCache.find((a) => a && a.agent_id === id);
    if (found && found.name) return String(found.name);
  }
  const cached = _groupMembersCache.get(cid || currentCid);
  if (cached) {
    const found = cached.find((a) => a && a.id === id);
    if (found && found.name) return String(found.name);
  }
  return '';
}

function _taskTurnSkillName(skillId) {
  const id = String(skillId || '').trim();
  if (!id) return '';
  const skills = _skillsForDisplayNameRewrite();
  const found = skills.find((s) => s && s.id === id);
  return found && found.name ? String(found.name) : '';
}

function _taskTurnAddAgent(run, actorId) {
  const id = String(actorId || '').trim();
  if (!id || id === 'user') return;
  if (!run.agentIds.includes(id)) run.agentIds.push(id);
  const name = _taskTurnAgentName(id, run.cid);
  if (name) run.agentNameById[id] = name;
}

function _taskTurnAddSkill(run, skillId, skillName) {
  const id = String(skillId || '').trim();
  if (!id) return;
  if (!run.skillIds.includes(id)) run.skillIds.push(id);
  const name = String(skillName || _taskTurnSkillName(id) || '').trim();
  if (name) run.skillNameById[id] = name;
}

function _taskTurnAddTool(run, name) {
  const n = String(name || '').trim().slice(0, 128);
  if (!n) return;
  if (!run.toolNames.includes(n)) run.toolNames.push(n);
}

function _taskTurnAddProcessLine(run, evData, lineText, evt) {
  if (!run || !lineText || run.processEvents.length >= _TASK_TURN_PROCESS_MAX_ITEMS) return;
  const text = _processLineText(lineText).replace(/\s+/g, ' ').trim();
  if (!text) return;
  const key = _groupEventDedupeKey(evData) || [
    evData && evData.actor || '',
    evt && evt.stream || '',
    text.slice(0, 180),
  ].join(':');
  if (key && run.processKeys.has(key)) return;
  if (key) run.processKeys.add(key);
  const actor = String(evData && evData.actor || '').slice(0, 128);
  run.processEvents.push({
    index: run.processEvents.length,
    actor: actor,
    actor_name: _taskTurnAgentName(actor, run.cid),
    kind: _eventProcessKind(evt, lineText) || _processKindOf(lineText) || '',
    text: text.length > _TASK_TURN_PROCESS_MAX_CHARS ? text.slice(0, _TASK_TURN_PROCESS_MAX_CHARS - 1) + '…' : text,
    created_at_ms: Date.now(),
  });
}

function _taskTurnMessageKey(role, gm, fallbackText) {
  if (gm && gm.id) return `${role}:id:${gm.id}`;
  return `${role}:${gm && gm.from ? gm.from : ''}:${gm && gm.ts ? gm.ts : ''}:${String(fallbackText || '').slice(0, 120)}`;
}

function _taskTurnAddMessage(run, msg) {
  if (!run || !msg) return;
  const role = msg.role === 'user' ? 'user' : 'assistant';
  const text = String(msg.text || '');
  if (!text.trim()) return;
  const key = msg.key || `${role}:${msg.actor || ''}:${msg.created_at_ms || ''}:${text.slice(0, 120)}`;
  if (run.messageKeys.has(key)) return;
  run.messageKeys.add(key);
  const actor = String(msg.actor || (role === 'user' ? 'user' : ''));
  const actorName = role === 'assistant'
    ? String(msg.actor_name || _taskTurnAgentName(actor, run.cid) || '').trim()
    : '';
  run.messages.push({
    role,
    actor,
    ...(actorName ? { actor_name: actorName } : {}),
    text,
    created_at_ms: Math.max(0, Math.round(Number(msg.created_at_ms) || Date.now())),
    ...(msg.message_id ? { message_id: String(msg.message_id).slice(0, 64) } : {}),
    ...(msg.partial ? { partial: true } : {}),
    ...(msg.attachment_count ? { attachment_count: msg.attachment_count } : {}),
    ...(Array.isArray(msg.attachment_names) && msg.attachment_names.length ? { attachment_names: msg.attachment_names.map(String) } : {}),
  });
}

function _taskTurnRecordProcess(run, evData) {
  const processData = evData && evData.data ? evData.data : {};
  let processLine = '';
  let processEvt = null;
  try {
    if (processData.type === 'progress' && processData.text) {
      processLine = String(processData.text || '');
    } else if (processData.type === 'event' && processData.event) {
      processEvt = processData.event;
      processLine = processEvt.stream === 'command_output' ? '' : (_formatEventLine(processEvt) || '');
    }
  } catch (_) {
    processLine = '';
  }
  if (processLine) _taskTurnAddProcessLine(run, evData, processLine, processEvt);
  const payload = processData && processData.event && typeof processData.event === 'object'
    ? processData.event
    : processData;
  const stream = String(payload.stream || '');
  const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
  const cliType = stream === 'cli' ? String(data.type || '').toLowerCase() : '';
  const phase = String(data.phase || data.status || '').toLowerCase();
  const isTool = stream === 'tool' || cliType === 'tool-event';
  if (!isTool) return;
  _taskTurnAddSkill(run, data.skill_id || data.skillId, data.skill_name || data.skillName);
  if (phase && !/^(start|running|request|call|begin)$/.test(phase)) return;
  run.toolCallCount += 1;
  _taskTurnAddTool(run, data.name || data.tool || data.tool_name || data.command || payload.name);
}

function _taskTurnRecordStreamEvent(cid, ev) {
  const run = _taskTurnRun(cid);
  if (!run || !ev) return;
  // 右栏「本次携带」执行记录实时刷新（原型运行态 rail）：process/status 事件
  // 到达即触发；refreshExecutions 内部有 2s 节流 + carried tab 激活检查。
  if (typeof window !== 'undefined' && typeof window.ConversationInfo?.refreshExecutions === 'function') {
    try { window.ConversationInfo.refreshExecutions(cid); } catch (_) {}
  }
  if (ev.type === 'final' && ev.text) {
    const text = String(ev.text || '');
    run.assistantMessages.push({ actor: '', text });
    _taskTurnAddMessage(run, {
      role: 'assistant',
      actor: '',
      text,
      created_at_ms: Date.now(),
      key: `assistant:final:${text.slice(0, 120)}`,
    });
    return;
  }
  if (ev.type === 'error') {
    run.errorMessage = String(ev.text || '');
    run.errorType = ev.aborted ? 'abort' : 'model_output';
    run.errorStage = 'stream_event';
    return;
  }
  const inner = ev.event || {};
  const evData = inner.stream === 'group' ? inner.data : null;
  if (!evData || typeof evData !== 'object') return;
  if (evData.type === 'message' && evData.msg && !evData.msg.dispatch) {
    const gm = evData.msg;
    const text = String(gm.text || '');
    const role = gm.from === 'user' ? 'user' : 'assistant';
    const actor = String(gm.from || evData.actor || (role === 'user' ? 'user' : ''));
    if (role === 'user') {
      if (!run.initialUserEventMatched && text === run.userText) {
        run.initialUserEventMatched = true;
        const first = run.messages.find((m) => m.initial);
        if (first) {
          first.created_at_ms = Math.max(0, Math.round(Number(gm.ts ? Date.parse(gm.ts) : 0) || first.created_at_ms || run.startedAtMs));
          if (gm.id) first.message_id = String(gm.id).slice(0, 64);
        }
        return;
      }
      _taskTurnAddMessage(run, {
        role: 'user',
        actor: 'user',
        text,
        created_at_ms: gm.ts ? Date.parse(gm.ts) : Date.now(),
        message_id: gm.id || '',
        key: _taskTurnMessageKey('user', gm, text),
        attachment_count: Array.isArray(gm.attachments) ? gm.attachments.length : 0,
        attachment_names: Array.isArray(gm.attachments) ? gm.attachments : [],
      });
    } else if (text.trim()) {
      _taskTurnAddAgent(run, actor);
      run.assistantMessages.push({ actor, text });
      _taskTurnAddMessage(run, {
        role: 'assistant',
        actor,
        text,
        created_at_ms: gm.ts ? Date.parse(gm.ts) : Date.now(),
        message_id: gm.id || '',
        key: _taskTurnMessageKey('assistant', gm, text),
        partial: !!evData.partial,
      });
    }
    return;
  }
  if (evData.type === 'process') {
    _taskTurnAddAgent(run, evData.actor);
    _taskTurnRecordProcess(run, evData);
    return;
  }
  if (evData.type === 'artifact_created') {
    _taskTurnAddAgent(run, evData.actor);
  }
}

function _taskTurnVisibleModelFailure(text) {
  const s = String(text || '');
  if (!s) return false;
  return /模型调用失败|Model (?:exceeded|failed|errored)|GenerateContentRequest|INVALID_ARGUMENT|Bad Request|ProviderError/i.test(s);
}

function _taskTurnFinish(cid, opts = {}) {
  const run = _taskTurnRun(cid);
  if (!run) return;
  _taskTurnRuns.delete(cid);
  _pruneAllSlowSwitches(cid);
  void opts;
}

function _notifyAgentRunFinished(agentId, payload = {}) {
  const id = String(agentId || '');
  if (!id || typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent('cogseed-agent-run-finished', {
      detail: { agent_id: id, ...payload },
    }));
  } catch (_) {}
}

function _makeConvChatController(cid, options = {}) {
  // Captured into the hooks below so we can compare identity before deleting
  // — see onDone for why.
  let self = null;
  let activePairId = '';
  const slowSwitchScope = _captureSlowSwitchEventScope(() => _convChatCtrls.get(cid) === self);
  const ctrl = createChatController({
    slowSwitchScope,
    historyEl: options.backgroundProjection ? document.createElement('div') : 'chat-history',
    inputEl: 'chat-input',
    sendBtnEl: 'chat-send-btn',
    // Identity for endpoints/queue; NOT the currently viewed conversation.
    getCurrentId: () => cid,
    // The shared #chat-history DOM must only receive the conversation that is
    // actually on screen. `getCurrentId` is a captured id and must never be
    // used as the "am I still visible?" test (see createChatController).
    isViewActive: (id) => !options.backgroundProjection && id === currentCid && _slowSwitchEventScopeCurrent(slowSwitchScope),
    historyEndpoint: (id) => _historyRequestUrl(id),
    streamEndpoint: (id) => `/api/conversations/${id}/send/stream`,
    features: {
      archive: true,
      scrollPin: true,
      bindInput: false,   // main chat owns its input wiring (queue-aware)
      actorIdentity: true,
    },
    hooks: {
      onAccepted(receipt) {
        // This is the exact host receipt, independent of stream completion or
        // whether its original conversation is still the visible one.
        if (typeof options.onAccepted === 'function') options.onAccepted(receipt);
      },
      onUserAppended(userMsgEl, _content, _id) {
        if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
        // Remember the pair so server timestamp reconciliation can keep the
        // user bubble above its own live placeholder even if the persisted
        // user timestamp lands a few milliseconds later than the placeholder.
        activePairId = `send-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        userMsgEl.dataset.convPair = activePairId;
        // 空间任务引用（@ 产物/资产）即时反馈：user 气泡里注入「引用」条
        // （不等历史 reconcile——controller 发送路径不会自动重载气泡）。
        _injectUserTaskRefFeedback(userMsgEl, cid);
      },
      onAssistantStart(msgEl, id) {
        if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
        // New send → drop any stale per-actor placeholders left over from a
        // previous turn in this same conv. Their DOM is finalized (or
        // detached on conv switch); leaving them in `_groupPlaceholders`
        // would cause `_ensureActorPlaceholder` to return a finalized
        // bubble and write fresh deltas into the wrong row.
        for (const k of Array.from(_groupPlaceholders.keys())) {
          if (k.startsWith(`${id}:`)) _groupPlaceholders.delete(k);
        }
        _forgetChatStreamAnchors(id);
        // Bridge the controller's abort into the existing pendingConvs
        // state shape so legacy code (abortConvStream, sidebar badge,
        // polling recovery) keeps working untouched.
        if (msgEl) msgEl.dataset.cid = id;
        // 任务耗时本地计时：把 sendInConversation 捕获的「用户点击发送」
        // 渲染进程墙钟挂到占位消息——chat-stream 面板 ticker 与终态定格
        // 优先读它（本地发送→本地收尾，全程不依赖模型侧时间数据）。
        if (msgEl && Number.isFinite(options.sendWallMs)) {
          msgEl.dataset.localSendMs = String(options.sendWallMs);
        }
        // 发送即起计（交互设计 2026-09-09）：面板与计时器在发送这一刻创建
        // 并开始走秒，不等模型首事件（首 token 前的数秒空窗里用户就有
        // 「已发出、正在跑」的反馈）。预热失败不阻塞发送链路。
        if (msgEl && typeof window.chatStreamPrewarm === 'function') {
          try {
            window.chatStreamPrewarm(
              id,
              msgEl,
              Number.isFinite(options.sendWallMs) ? options.sendWallMs : Date.now(),
            );
          } catch (_) { /* prewarm best-effort */ }
        }
        pendingConvs.set(id, {
          loadingEl: msgEl,
          needsIndicator: false,
          startedAtMs: Date.now(),
          // Keep the controller that owns this exact send. Looking it up by
          // cid at abort time can target a newer queued send after the map is
          // replaced by its controller.
          controller: self,
          slowSwitchScope,
          aborted: false,
        });
        _checkConversationStopOwner(id);
        if (typeof options.onStarted === 'function') {
          try { options.onStarted(); } catch (_) {}
        }
        if (activePairId) msgEl.dataset.convPair = activePairId;
        _lastGroupWorkEventAt.set(id, Date.now());
        _groupEventDedupe.delete(id);
        _updateConvSendUI(id);
        _updateConvSidebarBadge(id, true);
        startPolling(id);
        _startRuntimeActorRecovery(id);
      },
      onAbort(msgEl, id) {
        if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
        const state = pendingConvs.get(id);
        if (state) state.aborted = true;
        // `onDone` is the single owner of task settlement and queue drain.
        // Finishing here used to start the next queued send before the old
        // controller's finally/onDone ran, allowing that stale callback to
        // clear and settle the new send.
      },
      onStreamEvent(ev, _msgEl, id) {
        if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
        _taskTurnRecordStreamEvent(id, ev);
      },
      onError(text, _msgEl, id) {
        if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
        const run = _taskTurnRun(id);
        if (run) {
          run.errorMessage = String(text || '');
          run.errorType = 'model_output';
          run.errorStage = 'stream';
        }
      },
      onDone(msgEl, id, result = {}) {
        if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
        // Final cleanup is owned by the controller that still represents this
        // conversation's active send.
        // `_finishStreamingMsg` synchronously drains the next queued
        // message (via `_dispatchNextQueued` → new `ctrl.send`), which
        // appends the user bubble + RE-ARMS the scroll-pin spacer for the
        // new turn. We must NOT call `_setChatScrollOffset(false)` here —
        // the controller finally block already removed the OLD spacer
        // before invoking us, so a second removal would strip the spacer
        // the new turn just added and the queued user message would render
        // off-screen until later layout shifts pushed it into view.
        // A stale controller must never settle or clear a newer send for the
        // same conversation. Reuse the existing controller identity instead
        // of introducing another run token.
        if (_convChatCtrls.get(id) === self) {
          _taskTurnFinish(id, { msgEl, aborted: !!result.aborted, errored: !!result.errored });
          _finishStreamingMsg(id);
          _scheduleHistoryReconcileAfterStream(id);
          // `_finishStreamingMsg` can synchronously start the next queued
          // controller. Delete only if the map still belongs to this send.
          if (_convChatCtrls.get(id) === self) {
            _releaseConversationStopResource(id, 'controller', self);
            _convChatCtrls.delete(id);
          }
        } else {
          // Stale-guard fallback: a newer controller owns the slot, so this
          // send must not settle it — but if nothing is actually live
          // anymore (map cleaned up without finalization), heal the busy
          // flag so the pending queue drains instead of stalling.
          _healStaleGroupBusy(id);
        }
        if (typeof options.onDone === 'function') {
          try { options.onDone(result); } catch (_) {}
        }
      },
    },
  });
  self = ctrl;
  ctrl.slowSwitchScope = slowSwitchScope;
  return ctrl;
}

// ── Commander CLI fallback ────────────────────────────────────────────────
// No API-key model configured → the commander can't answer by itself. Route
// the conversation to the user's signed-in CLI agent (Claude Code / Codex /
// OpenCode / WorkBuddy), which runs on their official account — the only
// local execution backend. Preferred CLI comes from settings
// (prefs.setCliFallback; the onboarding connect step writes the first
// connected CLI here); when unset, the first signed-in CLI is picked.
// Honest, idempotent, never fabricates a model.
let _cliFallbackApplied = null; // cid → cli (per conversation, once)

/** 判断前导 @令牌 能否解析到当前已注册的智能体（按 display name / agent_id，
 *  大小写与空白不敏感，与后端 router 的 name-key 归一化一致）。能解析 → 是
 *  有效的显式提及（如「切换并继续」重建的 @新目标），不得被 fallback 改写
 *  覆盖；解析不到 → 旧 @ 前缀（目标智能体已删除），允许改写为 fallback 接收者。
 *  纯函数，测试可直接验证。 */
function _leadingMentionResolvesAgent(text) {
  const m = _LEADING_MENTION_RE.exec(String(text || '').trim());
  if (!m) return false;
  const key = String(m[1] || '').toLowerCase().replace(/\s+/g, '');
  if (!key) return false;
  const list = (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache))
    ? _agentsCache
    : [];
  // enabled===false 的智能体不进后端 agentNameToId（bus.ts 构建时同样跳过），
  // 这里保持同一判定，避免「能解析却路由不到」导致后端回退 commander。
  return list.some((a) => a && a.agent_id && a.enabled !== false && (
    String(a.name || '').toLowerCase().replace(/\s+/g, '') === key
    || String(a.agent_id).toLowerCase() === key
  ));
}

/** 重建切换消息：把（可能带旧 @ 前缀的）原任务文本换成 `@新名 任务`。
 *  纯函数——统一剥掉旧 @ 前缀再以目标名重建，避免「提示已切换、实际
 *  仍是 @旧名」。任务为空时原样返回空。测试可直接验证。 */
function _rebuildSwitchMessage(task, targetName) {
  const bare = String(task || '').replace(/^@[A-Za-z0-9_一-鿿-]+\s?/u, '').trim();
  if (!bare) return '';
  return `@${targetName} ${bare}`;
}

// ── 外接智能体「慢响应/不可用」切换 ────────────────────────────────────
// 用户 @ 一个外接智能体（CLI / P3394 网关）后，如果长时间没有首条输出
// （该 agent 自身 API / 服务 / 登录等原因无法正常工作），2 分钟后给出提示卡
// （复用批准唤醒卡的视觉），并提供「切换其他智能体继续」的自动路由下拉。
// 只作用于外接智能体：有本地 CLI 可执行，不依赖 CogSeed 模型。
// 阈值定 2 分钟：Codex 等真实后端单个 turn 可能耗时数十秒（模型推理 +
// 插件 / MCP 初始化），不能把「慢但能完成」误判成「不可用」。快速失败
// （[p3394_gateway_error] 等）仍即时提示，绝不等待这个阈值。
const _EXT_SLOW_SWITCH_MS = 120_000;
// JSON [userId,cid,actorId] → current attempt with captured UID/lifecycle.
const _extSlowWatch = new Map();

/** True when the text is a gateway error reply (`[p3394_gateway_error] …`),
 *  common when the external CLI's own API/account/service is unavailable.
 *  Pure predicate — shared by the message branch and tests. */
function _isP3394GatewayErrorText(text) {
  return /^\[p3394_gateway_error\]/i.test(String(text || '').trim());
}

/** 从已加载的 agent 目录挑出所有外接智能体（CLI / P3394 网关），按
 *  FALLBACK_CLIS 路由优先序排序；`excludeActorId` 排除当前卡住的那个。
 *  返回 [{ agentId, name, cli }]（纯函数，测试可抽取）。 */
function _externalSwitchCandidates(excludeActorId) {
  const FALLBACK_CLIS = ['claude', 'codex', 'opencode', 'workbuddy', 'openclaw', 'hermes'];
  const order = new Map(FALLBACK_CLIS.map((cli, i) => [cli, i]));
  const list = (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache))
    ? _agentsCache
    : [];
  const out = [];
  for (const agent of list) {
    if (!agent || !agent.agent_id || agent.enabled === false) continue;
    if (excludeActorId && agent.agent_id === excludeActorId) continue;
    const rt = agent.runtime;
    if (!rt) continue;
    if (rt.kind !== 'cli' && rt.kind !== 'p3394-gateway') continue;
    const cli = String(rt.cli || '');
    out.push({ agentId: String(agent.agent_id), name: String(agent.name || cli), cli });
  }
  out.sort((a, b) => {
    const ao = order.has(a.cli) ? order.get(a.cli) : 99;
    const bo = order.has(b.cli) ? order.get(b.cli) : 99;
    if (ao !== bo) return ao - bo;
    return a.name.localeCompare(b.name);
  });
  return out;
}

/** 判断 actor 是否外接智能体（runtime kli / p3394-gateway）。 */
function _isExternalGroupActor(actorId) {
  if (!actorId || actorId === 'commander') return false;
  const list = (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache))
    ? _agentsCache
    : [];
  const agent = list.find((a) => a && a.agent_id === actorId);
  const rt = agent && agent.runtime;
  return !!rt && (rt.kind === 'cli' || rt.kind === 'p3394-gateway');
}

/** 外接智能体首个 process 事件出现时启动慢检测（阈值 _EXT_SLOW_SWITCH_MS，幂等）。 */
function _armSlowSwitch(cid, actorId, turnId, name, slowSwitchScope = _captureSlowSwitchEventScope()) {
  if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
  if (!cid || !actorId || !_isExternalGroupActor(actorId)) return;
  const userId = _slowSwitchUserId();
  const key = _slowSwitchWatchKey(cid, actorId, userId);
  const existing = _extSlowWatch.get(key);
  const tid = String(turnId || '');
  if (_slowSwitchRetiredTurns.has(_slowSwitchKey(cid, actorId, tid, userId))) return;
  if (typeof _hasRenderedTerminalTurn === 'function' && _hasRenderedTerminalTurn(cid, tid)) return;
  if (existing && String(existing.turnId || '') === tid && (existing.timer || existing.ended)) return;
  // A new attempt owns both its timer and any visible card.
  _clearSlowSwitch(cid, actorId, undefined, { slowSwitchScope });
  const watch = { timer: null, cid, userId, slowSwitchScope, lifecycle: _slowSwitchLifecycle, actorId, turnId: tid, name: name || actorId };
  const timer = setTimeout(() => {
    if (!_slowSwitchEventScopeCurrent(watch.slowSwitchScope) || watch.userId !== _slowSwitchUserId() || watch.lifecycle !== _slowSwitchLifecycle
        || _extSlowWatch.get(key) !== watch || watch.ended
        || (typeof _hasRenderedTerminalTurn === 'function' && _hasRenderedTerminalTurn(cid, tid))) return;
    // Retain the issued handle until explicit clearance: process activity
    // alone must not withdraw a hint that is already visible.
    try {
      void _showSlowSwitchCard(cid, actorId, tid, watch.name, { userId: watch.userId, lifecycle: watch.lifecycle, slowSwitchScope: watch.slowSwitchScope });
    } catch (err) {
      _convLog.warn('slow switch card render failed', err && err.message ? err.message : String(err));
    }
  }, _EXT_SLOW_SWITCH_MS);
  watch.timer = timer;
  if (typeof timer.unref === 'function') timer.unref();
  _extSlowWatch.set(key, watch);
}

/** Clearing a hint retains its attempt owner. A fresh watch object invalidates
 * dequeued callbacks; nonterminal attempts may re-arm on subsequent process,
 * while terminal evidence prevents the same attempt from reappearing. */
function _clearSlowSwitch(cid, actorId, turnId, opts = {}) {
  if (!_slowSwitchEventScopeCurrent(opts.slowSwitchScope)) return false;
  const userId = _slowSwitchUserId();
  const key = _slowSwitchWatchKey(cid, actorId, userId);
  const existing = _extSlowWatch.get(key);
  if (turnId !== undefined && existing && String(existing.turnId || '') !== String(turnId || '')) return false;
  if (turnId !== undefined && existing?.ended) return false;
  if (existing?.timer) clearTimeout(existing.timer);
  if (existing || (opts.terminal && turnId)) {
    _extSlowWatch.set(key, { ...existing, cid, userId, lifecycle: existing?.lifecycle ?? _slowSwitchLifecycle, actorId, turnId: String(turnId ?? existing?.turnId ?? ''),
      timer: null, ended: !!(opts.terminal || existing?.ended) });
  } else {
    _extSlowWatch.delete(key);
  }
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    const host = _slowSwitchHost(cid, { create: false });
    const card = host?.querySelector(`.chat-slow-switch[data-actor-id="${CSS.escape(String(actorId || ''))}"]`);
    if (card && (turnId === undefined || card.dataset.turnId === String(turnId || ''))
        && (card.dataset.reason !== 'failed' || turnId === undefined)) {
      const owner = card._slowSwitchOwner;
      if (owner && !owner.continuing && _slowSwitchOwners.get(cid) === owner) {
        owner.retired = true; _slowSwitchOwners.delete(cid);
      }
      _disposeSlowSwitchCard(card);
    }
    _pruneSlowSwitchHost(host);
  }
  return true;
}

function _pruneAllSlowSwitches(cid, userId = _slowSwitchUserId()) {
  for (const [key, watch] of _extSlowWatch) {
    if (watch.cid === cid && watch.userId === userId) {
      if (watch.timer) clearTimeout(watch.timer);
      _extSlowWatch.delete(key);
    }
  }
}

/** 切换重发前清除该会话的旧接收者上下文：仅当当前接收者就是失败/卡住的
 *  那个智能体（staleActorId）时，清掉 _recipientByCid / _autoRecipientByCid
 *  镜像与降级标记，让显式 @新目标 成为唯一路由依据——否则 handleChatSubmit
 *  会把 @新目标 改写成旧接收者名字，且结构化 recipient_agent_id 仍指向旧
 *  接收者（后端优先按结构化字段路由）→「无论选哪个智能体，切换后仍路由回
 *  失败的那个」。用户其它手动选定的接收者不受影响。 */
function _dropStaleSwitchRecipient(cid, staleActorId) {
  if (!cid || !staleActorId) return;
  let dropped = false;
  if (typeof _recipientByCid !== 'undefined' && _recipientByCid[cid]
      && _recipientByCid[cid].id === staleActorId) {
    delete _recipientByCid[cid];
    dropped = true;
  }
  if (typeof _autoRecipientByCid !== 'undefined') {
    const auto = _autoRecipientByCid.get(cid);
    if (auto && auto.id === staleActorId) {
      _autoRecipientByCid.delete(cid);
      dropped = true;
    }
  }
  if (!dropped) return;
  if (_cliFallbackApplied === cid) _cliFallbackApplied = null;
  if (typeof _saveRecipientMap === 'function') {
    try { _saveRecipientMap(); } catch (_) {}
  }
  if (cid === currentCid) {
    try { _renderRecipientChip('conversation'); } catch (_) {}
  }
}

async function _maybeApplyCliFallback(cid, opts = {}) {
  // `force` skips the `model.hasConfigured` gate: used when the configured API
  // exists but just FAILED at call time (bad key / network / quota) — we still
  // want to fall back to the local CLI instead of showing a bare error.
  // `exclude` — CLI types to skip (e.g. a CLI that just failed at runtime);
  //   used by the auto-switch path so a dead backend is replaced, not retried.
  const force = !!(opts && opts.force);
  const exclude = (opts && opts.exclude) || null;
  const excluded = (type) => !!exclude && exclude.has(type);
  if (_cliFallbackApplied === cid) {
    // Already fell back for this conversation: a CLI agent is in place (or the
    // user picked one manually). Treat that as success, not as "no fallback".
    const existing = _activeRecipient('conversation');
    if (existing && existing.kind === 'agent' && existing.id) return true;
    // The recipient was switched back to the commander since the fallback was
    // applied (e.g. the user clicked the cogseed chip, or a view switch reset
    // the map). The CLI agent still exists and no API-key model is configured,
    // so re-apply the fallback below instead of failing with "configure API" —
    // this keeps a connected CLI usable after any recipient change.
  }
  if (!window.cogseed || typeof window.cogseed.invoke !== 'function') return false;

  if (!force) {
    let modelRes;
    try {
      modelRes = await window.cogseed.invoke('model.hasConfigured');
    } catch (_) { return false; }
    if (modelRes && modelRes.configured) return false;
  }

  let cli = '';
  try {
    const fb = await window.cogseed.invoke('prefs.getCliFallback');
    cli = (fb && fb.cli) || '';
  } catch (_) { /* fall through to auto-pick */ }

  // Local-proxy reachability probe (CC Switch etc.): a CLI whose config points
  // at a local proxy that isn't running can never execute — picking it leads
  // straight to a runtime failure. `reachable === false` marks exactly that.
  // We only skip on a definitive probe result; `null` (no proxy / unreadable)
  // is treated as usable so we never block a CLI off an unknown endpoint.
  let proxyUnreachable = {};
  try {
    const epRes = await window.cogseed.invoke('localAgents.cliEndpointInfo');
    const eps = (epRes && epRes.endpoints) || {};
    for (const [type, ep] of Object.entries(eps)) {
      if (ep && ep.isLocalProxy && ep.reachable === false) proxyUnreachable[type] = true;
    }
  } catch (_) { /* probe is best-effort — fall through with no exclusions */ }

  // ── Validate an explicit preference against live detection ─────────────
  // A stored preference (prefs.setCliFallback — the onboarding connect step
  // writes the first connected CLI here; settings lets the user pin one) can
  // point at a CLI that is no longer usable: binary missing, or installed but
  // not signed in per the file-based check. Dispatching to it is a guaranteed
  // failure — often a long non-TTY hang while the CLI asks for login. Honor
  // the preference only while it is actually usable; otherwise prefer a
  // signed-in CLI. When nothing is signed in, keep the preference anyway (the
  // file check can miss keychain-stored sessions, and the auto-switch path
  // backstops a runtime failure).
  if (cli && !excluded(cli)) {
    try {
      const listRes = await window.cogseed.invoke('localAgents.list', { force: false });
      const entries = (listRes && listRes.entries) || [];
      const FALLBACK_CLIS = ['claude', 'codex', 'opencode', 'workbuddy'];
      const prefEntry = entries.find((e) => e && e.type === cli);
      if (!prefEntry || !prefEntry.available) {
        // Preference points at a missing / broken CLI → ignore it (auto-pick).
        _convLog.info('[cli-fallback] preferred CLI unavailable, ignoring preference', { preferred: cli });
        cli = '';
      } else if (!(prefEntry.auth && prefEntry.auth.loggedIn)) {
        // Preference installed but NOT signed in per the file-based check.
        // Prefer a signed-in fallback CLI instead of dispatching an unlogged
        // one; the user's real goal is "run my message".
        const signedInOther = entries.find((e) => e && e.available
          && e.type !== cli && FALLBACK_CLIS.includes(e.type)
          && !excluded(e.type) && !proxyUnreachable[e.type]
          && e.auth && e.auth.loggedIn);
        if (signedInOther) {
          _convLog.info('[cli-fallback] preferred CLI not signed in, using signed-in CLI', { preferred: cli, cli: signedInOther.type });
          cli = signedInOther.type;
        }
        // else: keep the preference — file-based auth may miss keychain
        // sessions; the auto-switch path backstops a runtime failure.
      }
      // Preference signed-in / usable → keep it (user choice wins, including
      // a dead local proxy: the CLI's own run error surfaces the proxy hint).
    } catch (_) { /* detection unavailable — keep preference */ }
  }

  if (!cli || excluded(cli)) {
    // 无显式偏好，或偏好 CLI 已被排除（运行失败 / 代理不可达）→ 自动挑选下一个可用 CLI。
    // 显式偏好被排除时不悄悄回退到偏好——它已被证明不可用，直接换。
    try {
      const listRes = await window.cogseed.invoke('localAgents.list', { force: false });
      const entries = (listRes && listRes.entries) || [];
      // Prefer a SIGNED-IN CLI (official account); fall back to the first
      // available one — the credential check is file-based and can miss
      // keychain-stored sessions, so an available CLI is still a valid
      // fallback backend (it will surface its own login error if not logged in).
      // CLI whitelist mirrors onboarding's connectable list (claude / codex /
      // opencode / workbuddy) plus the P3394-managed external CLIs (openclaw /
      // hermes) so a CLI connected in the walkthrough — or via the 外接 tab —
      // is selectable here. CLIs whose local proxy is confirmed down, or that
      // were explicitly excluded (failed at runtime), are skipped.
      const FALLBACK_CLIS = ['claude', 'codex', 'opencode', 'workbuddy', 'openclaw', 'hermes'];
      const usable = (e) => e && e.available
        && FALLBACK_CLIS.includes(e.type)
        && !excluded(e.type)
        && !proxyUnreachable[e.type];
      const signedIn = entries.find((e) => usable(e) && e.auth && e.auth.loggedIn);
      const anyAvailable = entries.find(usable);
      const entry = signedIn || anyAvailable;
      cli = entry ? entry.type : '';
    } catch (_) { /* no auth state available */ }
  }
  if (!cli) {
    _cliFallbackGuideUser();
    return false;
  }

  let agent = null;
  try {
    const listRes = await window.cogseed.invoke('agents.list', {});

    agent = (listRes && listRes.agents || []).find(
      (a) => a && a.runtime
        && (a.runtime.kind === 'cli' || a.runtime.kind === 'p3394-gateway')
        && a.runtime.cli === cli,
    );
  } catch (_) { /* agents list unavailable */ }

  // No CLI agent exists yet (user never ran the connect step): create one
  // on the fly so the fallback actually has a backend to route to.
  if (!agent) {
    try {
      const name = cli === 'claude' ? 'Claude' : (cli === 'codex' ? 'Codex' : (cli === 'opencode' ? 'OpenCode' : 'WorkBuddy'));
      const res = await window.cogseed.invoke('agents.create', {

        name,
        description: t('cli_fallback.agent_description', { name }),
        icon: 'code',
        color: 'sage',
        runtime: { kind: 'p3394-gateway', cli },
        category: 'general',
      });
      if (res && res.agent) agent = res.agent;
    } catch (err) {
      _convLog.warn('cli fallback: auto-create agent failed', err);
    }
  }
  if (!agent) return false;

  _recipientByCid[cid] = {
    kind: 'agent',
    id: String(agent.agent_id || ''),
    name: String(agent.name || cli),
    origin: 'cli_fallback',
  };
  // new-chat（DRAFT_CID）场景：降级必须同步到 `_newChatRecipient` ——
  // handleNewChatSubmit 的结构化发送快照读 `_activeRecipient('new-chat')`
  // （即 `_newChatRecipient`）。只写 `_recipientByCid[DRAFT_CID]` 的话，
  // 后续请求不会携带 recipient_agent_id，仍会按 commander 路由。
  if (cid === DRAFT_CID && typeof _newChatRecipient !== 'undefined') {
    _newChatRecipient = {
      kind: 'agent',
      id: String(agent.agent_id || ''),
      name: String(agent.name || cli),
      origin: 'cli_fallback',
    };
  }
  _cliFallbackApplied = cid;
  try { _renderRecipientChip('conversation'); } catch (_) {}
  const label = cli === 'claude' ? 'Claude Code' : (cli === 'codex' ? 'Codex' : (cli === 'opencode' ? 'OpenCode' : 'WorkBuddy'));
  _convLog.info('commander CLI fallback applied', { cid, cli, agentId: agent.agent_id });
  if (typeof uiToast === 'function') {
    uiToast(t('cli_fallback.no_api_key', { label }), { variant: 'warning', timeoutMs: 6000 });
  }
  return true;
}

/**
 * API 调用失败后的自动降级（差距修复：配置存在但用不了 → 走本机 agent）。
 * 模型流事件带 `failureKind: 'model' | 'config'`（key 失效 / 网络 / 额度 / 权限等）
 * 时，把该会话切换到本机 CLI agent，后续消息由它执行。只作用于发给 commander
 * 的模型失败；幂等（已降级 / recipient 已非 commander 时跳过）。不自动重发当前
 * 消息——避免重复消费用户意图，用户重新发送即走 CLI。
 */
async function _maybeAutoCliFallbackOnModelFailure(cid, ev) {
  if (!ev || ev.aborted) return;
  const kind = ev.failureKind;
  if (kind !== 'model' && kind !== 'config') return;
  if (_cliFallbackApplied === cid) return;
  let recipient = null;
  try { recipient = _activeRecipient('conversation'); } catch (_) {}
  if (recipient && recipient.kind !== 'commander') return;
  const ok = await _maybeApplyCliFallback(cid, { force: true });
  if (ok && typeof uiToast === 'function') {
    uiToast(t('cli_fallback.model_failed', {}), { variant: 'warning', timeoutMs: 6000 });
  }
}

/**
 * CLI agent 运行失败后的自动切换：当前降级到的 CLI（如 Codex 配了本地代理但代理
 * 没开，或 CLI 本身不可用）执行失败时，排除它并自动换下一个可用 CLI agent，
 * 同时重发当前消息——否则用户只能看到「Codex 未能完成任务」而卡住。
 * 只作用于降级链路选中的 CLI agent（recipient 是 CLI 类且非用户手动指定）。
 * 幂等：已经换过一次 / 没有别的可用 CLI 时不再尝试。
 */
let _cliSwitchTriedByCid = new Map(); // cid → Set<cli>（已尝试过的 CLI）
async function _maybeAutoSwitchCliOnFailure(cid, ev) {
  if (!ev || ev.aborted) return;
  // 只处理 CLI 运行失败（runtime / dependency 类基础设施问题）；模型失败走
  // _maybeAutoCliFallbackOnModelFailure。
  const kind = ev.failureKind;
  if (kind !== 'runtime' && kind !== 'dependency') return;
  if (!cid) return;
  // 直接读 per-cid 降级 recipient（不依赖 currentCid 的 _activeRecipient，
  // 后台会话失败时 currentCid 可能指向别的会话）。
  let recipient = _recipientByCid[cid] || null;
  if (!recipient || recipient.kind !== 'agent' || !recipient.id) return;
  // 只对"无 API Key 降级链"选中的 agent 自动切换（origin: cli_fallback）。
  // 用户手动选择的外接智能体（外接 tab / 显式 @，无 origin）失败时不做自动
  // 切换：p3394 网关失败通常是网关/节点侧瞬时故障（gateway-turn 的
  // recoverGateway 自愈已重试过），自动切走会破坏"同一外接智能体自我恢复"，
  // 且用户刚切走网关又恢复，产生抖动。
  if (recipient.origin !== 'cli_fallback') return;
  // 找出当前 recipient 对应的 CLI 类型。
  let failedCli = '';
  try {
    const listRes = await window.cogseed.invoke('agents.list', {});
    const a = (listRes && listRes.agents || []).find((x) => x && String(x.agent_id) === String(recipient.id));
    if (a && a.runtime && (a.runtime.kind === 'cli' || a.runtime.kind === 'p3394-gateway')) {
      failedCli = a.runtime.cli;
    }
  } catch (_) { /* agents list unavailable */ }
  if (!failedCli) return;

  const tried = _cliSwitchTriedByCid.get(cid) || new Set();
  if (tried.has(failedCli)) return; // 已换过一次，不再重复
  tried.add(failedCli);
  _cliSwitchTriedByCid.set(cid, tried);

  // 清除当前降级标记，重新挑选（排除失败的 CLI）。
  const prevRecipient = _recipientByCid[cid] || null;
  _cliFallbackApplied = null;
  delete _recipientByCid[cid];
  try { _renderRecipientChip('conversation'); } catch (_) {}

  const ok = await _maybeApplyCliFallback(cid, { force: true, exclude: tried });
  if (!ok) {
    _cliFallbackApplied = null;
    // 没有别的可用 CLI：恢复原 recipient（不让会话丢接收者），并明确告知
    // 是 CLI 自身问题，而不是静默失败。
    if (prevRecipient) {
      _recipientByCid[cid] = prevRecipient;
      try { _renderRecipientChip('conversation'); } catch (_) {}
    }
    _convLog.warn('[cli-fallback] auto-switch: no other CLI available', { cid, failedCli });
    if (typeof uiToast === 'function') {
      uiToast(t('cli_fallback.no_other_agent', { cli: failedCli }), { variant: 'warning', timeoutMs: 8000 });
    }
    return;
  }
  // Persist the working pick as the new preference so the next conversation /
  // reload does not retry the failed preference first (it would repeat the
  // same long hang + failure). Best-effort — never blocks the switch, and a
  // deliberate settings choice is only overwritten when it proved unusable.
  try {
    const listRes = await window.cogseed.invoke('agents.list', {});
    const newRecipient = _recipientByCid[cid] || null;
    const a = newRecipient && (listRes && listRes.agents || []).find(
      (x) => x && String(x.agent_id) === String(newRecipient.id),
    );
    if (a && a.runtime && a.runtime.kind === 'cli') {
      const cur = await window.cogseed.invoke('prefs.getCliFallback');
      if (cur && typeof cur.cli === 'string' && cur.cli && String(cur.cli) !== String(a.runtime.cli)) {
        await window.cogseed.invoke('prefs.setCliFallback', { cli: String(a.runtime.cli) });
        _convLog.info('[cli-fallback] persisted auto-switch as new fallback preference', { from: failedCli, to: String(a.runtime.cli) });
      }
    }
  } catch (_) { /* best effort */ }
  _convLog.info('[cli-fallback] auto-switched CLI', { cid, from: failedCli });
  if (typeof uiToast === 'function') {
    const label = failedCli === 'claude' ? 'Claude' : (failedCli === 'codex' ? 'Codex' : (failedCli === 'opencode' ? 'OpenCode' : 'WorkBuddy'));
    uiToast(t('cli_fallback.switched', { label }), { variant: 'warning', timeoutMs: 6000 });
  }
}

/**
 * 发送前的模型守卫 + 无模型降级：
 * - 有已配置模型 → { ok: true }（正常发送）。
 * - 无模型 → 若当前 recipient 已经是外部智能体（CLI / P3394 外接网关）
 *   或 chooser 边车已绑定点名身份，则放行；手打/粘贴的 `@<display-name>`
 *   不具有路由权限。仅当目标确实需要模型（commander 且无结构化目标）时才走
 *   _maybeApplyCliFallback 自动切换（返回 fallbackAgentId 供调用方重建
 *   消息前缀，避免旧 @ 前缀与 fallback 目标不一致导致后端解析失败）。
 *   无可用 CLI 才返回 { ok: false }（引导配置）。
 * 仅用于主对话（new-chat / conversation）的 Commander 场景；技能/agent 编辑聊天
 * 等仍走 ensureModelConfigured 原逻辑。
 */
async function _ensureModelOrCliFallback(cid, target = 'conversation', rawContent = '') {
  if ((target === 'conversation' && window.isPersonalBotConversation?.(cid))
    || (target === 'new-chat' && window.getNewTaskAssistant?.())) {
    const active = _activeRecipient(target);
    if (active && active.kind === 'model' && active.provider) return true;
    return ensureModelConfigured({ message: t('personal_bot.connect_model_hint') });
  }
  const selected = _activeRecipient(target);
  if (selected && selected.kind === 'agent' && selected.id) return true;
  // Unified execution entry: an API-connection model pick implies the user
  // came from the configured-providers list — route like a configured model
  // (a stale entry that lost its key falls back to the default group at
  // turn time, surfaced by the resolved-runtime event).
  if (selected && selected.kind === 'model' && selected.provider) return true;
  // Only chooser-authorized mention identity bypasses Commander fallback.
  // Typed/pasted display-name prose has no routing authority.
  if (_composerMentionIdsIn(target, rawContent).length) return true;
  if (ensureModelConfigured({ silent: true })) return true;

  const ok = await _maybeApplyCliFallback(cid);
  const after = _activeRecipient(cid === DRAFT_CID ? 'new-chat' : 'conversation');
  const fallbackAgentId = (after && after.kind === 'agent' && after.id) ? after.id : '';
  _convLog.info('[cli-fallback] ensureModelOrCliFallback', { cid, ok, recipient: _activeRecipient('conversation'), fallbackAgentId });
  if (ok) return true;
  // 无模型也无可用 CLI：走原提示（弹框 + 跳设置）。
  ensureModelConfigured();
  return false;
}

/** True when the leading `@<token>` in the raw text resolves to a local
 *  external agent (CLI or P3394-gateway). Matches by display name /
 *  agent_id (case + whitespace insensitive), mirroring the backend
 *  router's name-key normalization. Unknown tokens → false. */
async function _mentionTargetsExternalAgent(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return false;
  const m = _LEADING_MENTION_RE.exec(text);
  if (!m) return false;
  const key = String(m[1] || '').toLowerCase().replace(/\s+/g, '');
  if (!key) return false;
  let agents = [];
  try {
    const res = await window.cogseed.invoke('agents.list', {});
    agents = (res && res.agents) || [];
  } catch (_) { return false; }
  return agents.some((a) => {
    if (!a || !a.runtime) return false;
    const kind = a.runtime.kind;
    if (kind !== 'cli' && kind !== 'p3394-gateway') return false;
    const nameKey = String(a.name || '').toLowerCase().replace(/\s+/g, '');
    const idKey = String(a.agent_id || '').toLowerCase();
    return nameKey === key || idKey === key;
  });
}

// No usable local CLI backend: guide the user instead of failing with a bare
// "no model" error. Desktop apps are detected honestly — they exist but have
// no local execution interface (Anthropic's product boundary).
async function _cliFallbackGuideUser() {
  if (typeof uiToast !== 'function') return;
  let desktopApps = [];
  try {
    const res = await window.cogseed.invoke('localAgents.detectDesktopApps');
    desktopApps = (res && Array.isArray(res.apps)) ? res.apps : [];
  } catch (_) { /* detection is best-effort */ }

  if (desktopApps.includes('Claude')) {
    uiToast(
      t('chat.cli_fallback_claude_desktop'),
      { variant: 'warning', timeoutMs: 10000 },
    );
    return;
  }
  uiToast(
    t('chat.cli_fallback_unavailable'),
    { variant: 'warning', timeoutMs: 10000 },
  );
}

async function sendInConversation(cid, content, extra, options = {}) {
  if (!cid) return { started: false, aborted: false, errored: false, result: 'failure' };
  const slowSwitchScope = _captureSlowSwitchEventScope();
  const switchOwner = options?.slowSwitchOwner;
  if (switchOwner) {
    if (!_slowSwitchOwnerCurrent(switchOwner) || switchOwner.cid !== cid) return { started: false, errored: true, result: 'failure' };
  } else _retireSlowSwitchIntent(cid);
  const startedAt = performance.now();
  // 任务耗时本地计时（交互设计 2026-09-08 需求）：用户点击发送的瞬间（渲染
  // 进程墙钟）——计时完全本地，不含 IPC/网络往返，不依赖模型侧任何数据
  // （模型收到消息时间/开始思考时刻/吞吐等）。挂到当前会话 pending 记录，
  // 由首个流事件转移到面板（chat-stream 的 ticker/终态都读它）。
  const sendWallMs = Date.now();
  const sendOptions = options && typeof options === 'object' ? options : {};
  const isInternalReplay = !!String(extra?.retry_message_id || extra?.edit_message_id || '').trim();
  let statAgentId = String(sendOptions.agent_id || extra?.recipient_agent_id || '');

  // Commander CLI fallback: when no API-key model is configured and the
  // message targets the commander (no explicit agent), route this
  // conversation to the user's signed-in CLI agent so chat still works.
  // Cheap IPC checks; any failure falls through to the normal send path.
  const hasStructuredDispatch = !!String(extra?.recipient_agent_id || '').trim()
    || (Array.isArray(extra?.mention_agent_ids) && extra.mention_agent_ids.length > 0)
    || (Array.isArray(extra?.member_agent_ids) && extra.member_agent_ids.length > 0);
  if (!statAgentId && !isInternalReplay && !hasStructuredDispatch) {
    try {
      const recipient = _activeRecipient('conversation');
      const toCommander = !recipient || recipient.kind === 'commander';
      _convLog.info('[cli-fallback] sendInConversation check', { cid, statAgentId, recipientKind: recipient && recipient.kind, toCommander });
      if (toCommander) {
        await _maybeApplyCliFallback(cid);
      }
      // A successful fallback updates the recipient. Mirror the validated
      // snapshot into the request body so main can route without parsing a
      // synthetic @mention from visible text.
      const after = _activeRecipient('conversation');
      if (after && after.kind === 'agent' && after.id) {
        sendOptions.agent_id = after.id;
        statAgentId = after.id;
        if (!extra?.recipient_agent_id) {
          const routing = _recipientRoutingFields(after);
          if (routing.recipient_agent_id) extra = { ...(extra || {}), ...routing };
        }
      }
    } catch (err) {
      _convLog.warn('cli fallback check failed', err);
    }
  }

  const frozenPending=extra?.submit_request_id && _pendingSubmitDraftById.get(`${_submitDraftKey(cid)}::${extra.submit_request_id}`);
  if(frozenPending?.draft.envelope){const {content:body,...fields}=frozenPending.draft.envelope;content=body;extra={...fields,submit_request_id:extra.submit_request_id};}
  let doneResult = null;
  let taskStarted = false;
  const submitRequestId = String(extra?.submit_request_id || '');
  const settleSubmit = (result) => {
    if (!submitRequestId) return;
    if (_settlePendingSubmitDraft(cid, submitRequestId, result)) {
      _clearSubmitIntent(cid, submitRequestId);
    }
  };
  const attachmentCount = Array.isArray(extra && extra.attachments) ? extra.attachments.length : 0;
  if (isConvPending(cid)) {
    // Historical retries, edits, and welcome actions must not queue behind a
    // turn that started while their target state was being resolved.
    if (isInternalReplay || sendOptions.queueIfBusy === false) {
      return {
        started: false,
        queued: false,
        aborted: false,
        errored: true,
        result: 'failure',
        reason: 'busy',
      };
    }
    // Queued input starts a new execution stream after the current one ends,
    // so it must not be merged into the active task-turn sample.
    // The queue only dequeues on an exact acceptance receipt, which needs a
    // request id; callers like form submit don't mint one, and without it the
    // head item replays after every stream end. Mint without touching the
    // composer's submit intent — this text isn't the composer draft.
    const queuedExtra = String(extra?.submit_request_id || '').trim()
      ? extra
      : { ...(extra || {}), submit_request_id: _mintSubmitRequestId() };
    enqueueMessage(cid, content, '', { direct: true, extra: queuedExtra });
    return { started: false, queued: true, aborted: false, errored: false };
  }

  // Scroll-pin spacer is owned by the controller (features.scrollPin) —
  // appending it here would land *before* userMsg/asstMsg in DOM order,
  // padding the top instead of the bottom and defeating the pin.

  if (!_slowSwitchEventScopeCurrent(slowSwitchScope) || (switchOwner && !_slowSwitchOwnerCurrent(switchOwner))) return { started: false, errored: true, result: 'failure' };
  const ctrl = _makeConvChatController(cid, {
    sendWallMs,
    backgroundProjection: sendOptions.backgroundProjection === true,
    onAccepted(receipt) {
      settleSubmit(receipt);
      if (typeof sendOptions.onAccepted === 'function') {
        try { sendOptions.onAccepted(receipt); } catch (_) {}
      }
    },
    onStarted() {
      taskStarted = true;
      _taskTurnStart(cid, content, extra, Date.now());
      if (typeof sendOptions.onStarted === 'function') {
        try { sendOptions.onStarted(); } catch (_) {}
      }
    },
    onDone(result = {}) {
      doneResult = result || {};
      if (typeof sendOptions.onDone === 'function') {
        try { sendOptions.onDone(doneResult); } catch (_) {}
      }
    },
  });
  _convChatCtrls.set(cid, ctrl);
  try {
    const controllerResult = await ctrl.send(content, extra);
    const terminal = doneResult || controllerResult || {
      started: false,
      aborted: false,
      errored: true,
      reason: 'unknown',
    };
    const durationMs = Math.round(performance.now() - startedAt);
    const started = terminal.started !== false && taskStarted;
    const aborted = !!terminal.aborted;
    const errored = !!terminal.errored || !started;
    const result = aborted ? 'cancelled' : (errored ? 'failure' : 'success');
    if (statAgentId) {
      _notifyAgentRunFinished(statAgentId, {
        duration_ms: durationMs,
        aborted,
        errored,
        success: !aborted && !errored,
      });
    }
    if (!started && _convChatCtrls.get(cid) === ctrl) _convChatCtrls.delete(cid);
    const settled = { ...terminal, started, aborted, errored, result };
    settleSubmit(settled);
    return settled;
  } catch (err) {
    settleSubmit(null);
    const durationMs = Math.round(performance.now() - startedAt);
    if (statAgentId) {
      _notifyAgentRunFinished(statAgentId, {
        duration_ms: durationMs,
        errored: true,
        success: false,
      });
    }
    if (window.Monitor) {
      (() => {})('chat_send_result', {
        result: 'failure',
        conversation_id: cid,
        source_view: sendOptions.source_view || 'conversation',
        content_length: String(content || '').length,
        attachment_count: attachmentCount,
        duration_ms: durationMs,
        failure_stage: taskStarted ? 'stream' : 'preflight',
      });
      (() => {})('chat_send', {
        conversation_id: cid,
        error_type: 'stream',
        error_message: err && err.message ? err.message : String(err),
      });
    }
    if (_slowSwitchEventScopeCurrent(slowSwitchScope) && taskStarted && _convChatCtrls.get(cid) === ctrl) {
      _taskTurnFinish(cid, {
        errored: true,
        error: err && err.message ? err.message : String(err),
      });
      _finishStreamingMsg(cid);
    }
    if (_convChatCtrls.get(cid) === ctrl) _convChatCtrls.delete(cid);
    throw err;
  }
}

async function sendInCurrentConversation(content, extra, options = {}) {
  const sendOptions = options && typeof options === 'object' ? { ...options } : {};
  if (!sendOptions.agent_id) {
    try {
      const recipient = getChatRecipient('conversation');
      if (recipient && recipient.kind === 'agent' && recipient.id) sendOptions.agent_id = recipient.id;
    } catch (_) {}
  }
  return sendInConversation(currentCid, content, extra, sendOptions);
}

function _removeEmptyStreamingPlaceholder(ph) {
  if (!ph || !ph.parentElement || ph.dataset.finalized === '1') return;
  const processBody = ph.querySelector('[data-role="process"]');
  const hasProcess = !!processBody && processBody.children.length > 0;
  const finalBody = ph.querySelector('[data-role="final"]');
  const hasFinal = !!finalBody && (finalBody.textContent || '').trim().length > 0;
  const hasAbortNote = !!ph.querySelector('.stream-aborted-note');
  if (hasProcess || hasFinal || hasAbortNote) return;
  for (const [key, val] of Array.from(_groupPlaceholders.entries())) {
    if (val === ph) _groupPlaceholders.delete(key);
  }
  ph.remove();
}

function _removeEmptyActorPlaceholder(cid, actorId, turnId) {
  if (!cid || !actorId) return;
  const targetKey = _phKey(cid, actorId, turnId);
  for (const [key, ph] of Array.from(_groupPlaceholders.entries())) {
    if (!key.startsWith(`${cid}:`)) continue;
    if (turnId) {
      if (key !== targetKey) continue;
    } else if (String(ph?.dataset?.fromActor || '') !== String(actorId) && key !== targetKey) {
      continue;
    }
    _removeEmptyStreamingPlaceholder(ph);
    if (!ph.parentElement) _groupPlaceholders.delete(key);
  }
}

function _settleDanglingActorPlaceholders(cid, opts = {}) {
  if (!cid) return;
  const preserveProcess = opts.preserveProcess === true;
  // Single source of truth: persisted jsonl. At stream-end any chat-message
  // that doesn't anchor to a `message` event (no `data-msg-id`) AND wasn't
  // explicitly frozen by `turn_silent` (no `data-frozen-silent="1"`) is
  // renderer-only ephemera that must be removed.
  //
  // Why purge instead of re-strip the streamBuf:
  //
  // The renderer's mid-stream strip (`_stripSkillFileBlocksForStream`)
  // respects markdown code fences — LLMs that wrap structural blocks in
  // ```fences to "teach" the protocol need their example text preserved.
  // Bus's `extractSkillFileBlocks` regex does NOT respect fences — it
  // strips the block from the persisted record unconditionally because
  // the file was actually written. The two diverge whenever an LLM emits a
  // real `<<<skill-file>>>` block inside a markdown fence (occurs sometimes
  // mid-skill-create): bus persists the clean summary, renderer's streamBuf
  // still carries the in-fence body. Settle's old `_streamingSetFinal`
  // re-strip used the same code-guard, so the body kept leaking; the patch
  // at 944c3409 didn't fix the underlying mismatch.
  //
  // Removing the orphan ends the divergence — the persisted bubble (matched
  // by `data-msg-id`) carries the canonical text + created-agent / skill
  // chips, so users still see the full result. The `data-frozen-silent`
  // opt-out is set by the `turn_silent` event handler and lets process-only
  // trails (commander emitting plan_set with no prose) survive.
  //
  const container = document.getElementById('chat-history');
  if (!container) return;
  const orphans = container.querySelectorAll(
    '.chat-message[data-from-actor]:not([data-msg-id]):not([data-frozen-silent="1"])',
  );
  const preserved = new Set();
  for (const el of Array.from(orphans)) {
    const processBody = el.querySelector('[data-role="process"]');
    const hasProcess = !!processBody && processBody.children.length > 0;
    const finalBody = el.querySelector('[data-role="final"]');
    const hasFinalText = !!finalBody && (finalBody.textContent || '').trim().length > 0;
    // User abort closes the renderer stream before the main process has
    // finished unwinding and persisting the terminal message. Keep the live
    // bubble (and its map entry) during that gap so the later `message` event
    // can consume/finalize it in place. Empty queued-worker placeholders are
    // still removed immediately.
    if (preserveProcess && (hasProcess || hasFinalText)) {
      preserved.add(el);
      continue;
    }
    el.remove();
  }
  // Map cleanup (state hygiene). Retain only connected process-bearing
  // placeholders explicitly preserved above; everything else is stale after
  // stream termination.
  for (const [key, ph] of Array.from(_groupPlaceholders.entries())) {
    if (!key.startsWith(`${cid}:`)) continue;
    if (preserved.has(ph) && ph?.parentElement) continue;
    _groupPlaceholders.delete(key);
  }
  const purgedCount = orphans.length - preserved.size;
  if (purgedCount > 0) {
    _convLog.info('orphan placeholders purged', { cid, count: purgedCount, preserved: preserved.size });
  }
}

function _nowForStreamYield() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

function _makeStreamPaintYield() {
  let eventsSinceYield = 0;
  let lastYieldAt = _nowForStreamYield();
  return function maybeYieldToPaint() {
    eventsSinceYield += 1;
    const now = _nowForStreamYield();
    if (eventsSinceYield < 32 && now - lastYieldAt < 24) return null;
    eventsSinceYield = 0;
    lastYieldAt = now;
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish);
      setTimeout(finish, 16);
    });
  };
}

function _observeConversationRunFromPlanAction(cid, opts = {}) {
  if (!cid) return null;
  const originScope = opts.slowSwitchScope || _captureSlowSwitchEventScope();
  if (!_slowSwitchEventScopeCurrent(originScope)) return null;
  const oldObserver = _groupObserverCtrls.get(cid);
  if (oldObserver && !_slowSwitchEventScopeCurrent(oldObserver.slowSwitchScope)) _groupObserverCtrls.delete(cid);
  const oldController = _convChatCtrls.get(cid);
  if (oldController && !_slowSwitchEventScopeCurrent(oldController.slowSwitchScope)) _convChatCtrls.delete(cid);
  const oldPending = pendingConvs.get(cid);
  if (oldPending && !_slowSwitchEventScopeCurrent(oldPending.slowSwitchScope)) pendingConvs.delete(cid);
  const attachExisting = !!opts.attachExisting;
  const allowWithController = !!opts.allowWithController;
  if (_convChatCtrls.has(cid) && !allowWithController) return null;
  if (allowWithController && _groupObserverCtrls.has(cid)) return null;
  if (!attachExisting && (pendingConvs.has(cid) || isGroupConversationBusy(cid))) return null;

  // The observer opens a second `groupChat.events` subscription for this cid,
  // which runs alongside the primary `conversations.sendStream` and relays the
  // same event volume. We could not tell from the logs which code path starts
  // it in the common send flow (the 2s `_scheduleBackendRunRediscovery` debounce
  // did not match the observed 229ms gap), so record the caller here.
  _convLog.info('conversation run observer started', {
    cid,
    source: String(opts.source || 'unspecified'),
    attach_existing: attachExisting,
    allow_with_controller: allowWithController,
  });

  const ownerController = _convChatCtrls.get(cid);
  const controller = new AbortController();
  let msgEl = null;
  let sawActivity = attachExisting;
  let settled = false;
  let activated = false;
  let activatedState = null;

  const slowSwitchScope = _captureSlowSwitchEventScope(() => _slowSwitchEventScopeCurrent(originScope)
    && (allowWithController ? _groupObserverCtrls.get(cid) === ctrl
      && (!ownerController || _convChatCtrls.get(cid) === ownerController) : _convChatCtrls.get(cid) === ctrl));
  const ctrl = {
    slowSwitchScope,
    abort: () => {
      try { controller.abort(); } catch (_) {}
    },
  };
  if (allowWithController) _groupObserverCtrls.set(cid, ctrl);
  else _convChatCtrls.set(cid, ctrl);
  _checkConversationStopOwner(cid);

  const activate = () => {
    if (activated || controller.signal.aborted || !_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
    const existing = pendingConvs.get(cid) || {};
    if (existing.aborted) return;
    activated = true;
    const container = document.getElementById('chat-history');
    msgEl = existing.loadingEl || (cid === currentCid
      ? _createStreamingAssistantMessage(container, { hiddenUntilActor: true })
      : null);
    // Stamp the owning cid on the live bubble so the activity clock can
    // re-seed from pendingConvs.startedAtMs after a view switch-back (the
    // previous bubble was detached by the other view's history reset).
    if (msgEl) msgEl.dataset.cid = cid;
    if (!allowWithController) {
      _convChatCtrls.set(cid, ctrl);
    }
    // Registration already rejected stale resources. Activating a passive
    // observer must not replace this same owner's pending identity: recovery
    // ticks and runtime reads deliberately retain that object. Keep a valid
    // resource scope (not the shorter-lived subscription scope) as well.
    const resourceScope = _slowSwitchEventScopeCurrent(existing.slowSwitchScope)
      ? existing.slowSwitchScope : slowSwitchScope;
    activatedState = Object.assign(existing, {
      loadingEl: msgEl,
      needsIndicator: false,
      startedAtMs: Number(existing.startedAtMs || Date.now()),
      controller: allowWithController ? (existing.controller || ctrl) : ctrl,
      slowSwitchScope: resourceScope,
      aborted: false,
    });
    pendingConvs.set(cid, activatedState);
    _checkConversationStopOwner(cid);
    setGroupConversationBusy(cid, true);
    _updateConvSidebarBadge(cid, true);
    startPolling(cid);
    if (cid === currentCid) _updateConvSendUI(cid);
  };

  const noActivityTimer = setTimeout(() => {
    if (_slowSwitchEventScopeCurrent(slowSwitchScope) && !sawActivity && !settled) ctrl.abort();
  }, 30000);

  if (attachExisting) activate();

  (async () => {
    try {
      const res = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/events/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ untilIdle: true }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      const maybeYieldToPaint = _makeStreamPaintYield();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const rawEvent = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLines = rawEvent.split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart());
          if (!dataLines.length) continue;
          let evData;
          try { evData = JSON.parse(dataLines.join('\n')); }
          catch (_) { continue; }
          if (!evData || evData.type === 'done' || !_slowSwitchEventScopeCurrent(slowSwitchScope)) continue;
          if (controller.signal.aborted || pendingConvs.get(cid)?.aborted) continue;
          if (evData.type === 'process') {
            sawActivity = true;
          }
          if (evData.type === 'artifact_created') sawActivity = true;
          if (evData.type === 'message' && evData.msg && evData.msg.from !== 'user') sawActivity = true;
          if (evData.type === 'state_changed') {
            const st = evData.state || {};
            const inFlight = Array.isArray(st.in_flight) ? st.in_flight : [];
            const activeTurns = _normaliseActiveTurns(evData.active_turns);
            if (st.status === 'running' || inFlight.length > 0 || activeTurns.length > 0) sawActivity = true;
          }
          if (sawActivity) activate();
          // While the primary IPC sendStream still holds the live source of
          // truth for rendering, skip events the dedupe layer can't
          // disambiguate. `_groupEventDedupeKey` returns empty for delta
          // tokens and assistant-stream events (no stable ID), so feeding
          // them from both subscribers doubles every appended chunk into
          // the streaming bubble. The observer remains active for ID-bearing
          // events so the resilience story (primary dies mid-turn → bubble
          // still receives message/artifact/state_changed) is preserved.
          if (allowWithController && _convChatCtrls.has(cid) && _isUndedupableLiveEvent(evData)) {
            continue;
          }
          _handleGroupBusEvent(cid, msgEl, evData, { archive: true, slowSwitchScope });
          const paintWait = maybeYieldToPaint();
          if (paintWait) await paintWait;
        }
      }
    } catch (err) {
      if (_slowSwitchEventScopeCurrent(slowSwitchScope) && err?.name !== 'AbortError' && !controller.signal.aborted) {
        _convLog.warn(`plan recovery event stream failed cid=${cid}: ${err && err.message}`);
        if (msgEl && msgEl.parentElement && msgEl.dataset.finalized !== '1') {
          _streamingSetError(msgEl, err?.message || String(err));
        }
      }
    } finally {
      settled = true;
      clearTimeout(noActivityTimer);
      // An explicitly detached passive subscription may still settle its
      // exact pending resource. A fresh registry/pending owner always wins.
      const ownedAtSettle = _slowSwitchEventScopeCurrent(slowSwitchScope)
        || (_slowSwitchEventScopeCurrent(originScope) && activatedState
          && pendingConvs.get(cid) === activatedState
          && (!_groupObserverCtrls.has(cid) || _groupObserverCtrls.get(cid) === ctrl)
          && (!_convChatCtrls.has(cid) || _convChatCtrls.get(cid) === ctrl || _convChatCtrls.get(cid) === ownerController));
      if (allowWithController) {
        if (_groupObserverCtrls.get(cid) === ctrl) {
          _releaseConversationStopResource(cid, 'observer', ctrl);
          _groupObserverCtrls.delete(cid);
        }
      } else if (_convChatCtrls.get(cid) === ctrl) {
        _releaseConversationStopResource(cid, 'controller', ctrl);
        _convChatCtrls.delete(cid);
      }
      if (activated && ownedAtSettle) {
        if (_observerShouldDeferCleanup(cid, allowWithController)) {
          if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid, { silent: true });
          // Deferred cleanup hands finalization to the primary controller.
          // If that controller already vanished (its onDone guard rejected
          // a stale settle and cleaned the map without finalizing), heal
          // here so the busy flag and pending queue don't stall.
          _healStaleGroupBusy(cid);
        } else {
          setGroupConversationBusy(cid, false);
          _removeEmptyStreamingPlaceholder(msgEl);
          _finishStreamingMsg(cid);
          _scheduleHistoryReconcileAfterStream(cid);
          if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid, { silent: true });
        }
      }
    }
  })();

  return { cancel: ctrl.abort };
}

window.ConversationRuntime = {
  ...(window.ConversationRuntime || {}),
  abortConversation: abortConvStream,
  observePlanRecoveryRun: _observeConversationRunFromPlanAction,
  recoverPolledMessages: _recoverPolledVisibleMessages,
};

// Export conversation list invalidation and refresh for onboarding/import flows
window._markConversationListLocallyChanged = _markConversationListLocallyChanged;
window.loadConversations = loadConversations;

const _chatScrollOffsetObservers = new WeakMap();

function _stopChatScrollOffsetObserver(container) {
  const state = _chatScrollOffsetObservers.get(container);
  if (!state) return;
  if (state.raf != null && state.rafKind === 'frame' && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(state.raf);
  } else if (state.raf != null && state.rafKind === 'timeout') {
    clearTimeout(state.raf);
  }
  try { state.mutation?.disconnect?.(); } catch (_) {}
  try { state.resize?.disconnect?.(); } catch (_) {}
  _chatScrollOffsetObservers.delete(container);
}

function _scheduleChatScrollOffsetRefresh(container) {
  const state = _chatScrollOffsetObservers.get(container);
  if (!state || state.raf != null) return;
  const run = () => {
    state.raf = null;
    state.rafKind = null;
    if (!container.isConnected || !container.querySelector(':scope > .chat-scroll-spacer')) {
      _stopChatScrollOffsetObserver(container);
      return;
    }
    _setChatScrollOffset(true, container);
  };
  if (typeof requestAnimationFrame === 'function') {
    state.rafKind = 'frame';
    state.raf = requestAnimationFrame(run);
  } else {
    state.rafKind = 'timeout';
    state.raf = setTimeout(run, 0);
  }
}

function _watchChatScrollOffset(container, lastUser, spacer) {
  if (!container || !lastUser || !spacer) return;
  let state = _chatScrollOffsetObservers.get(container);
  if (!state) {
    state = { mutation: null, resize: null, raf: null, rafKind: null, observed: new Set() };
    if (typeof MutationObserver === 'function') {
      state.mutation = new MutationObserver(() => _scheduleChatScrollOffsetRefresh(container));
      state.mutation.observe(container, { childList: true, characterData: true, subtree: true });
    }
    if (typeof ResizeObserver === 'function') {
      state.resize = new ResizeObserver(() => _scheduleChatScrollOffsetRefresh(container));
    }
    _chatScrollOffsetObservers.set(container, state);
  }
  if (!state.resize) return;
  const nextObserved = new Set();
  let n = lastUser;
  while (n && n !== spacer) {
    nextObserved.add(n);
    n = n.nextElementSibling;
  }
  for (const el of state.observed) {
    if (!nextObserved.has(el)) {
      try { state.resize.unobserve(el); } catch (_) {}
    }
  }
  for (const el of nextObserved) {
    if (!state.observed.has(el)) {
      try { state.resize.observe(el); } catch (_) {}
    }
  }
  state.observed = nextObserved;
}

// Append/remove a sized spacer as the last child of the messages container
// so a short user message can still scroll to the very top. This is a
// one-shot positioning helper for send time; streaming output must not keep
// refreshing the spacer or auto-follow to the bottom.
function _setChatScrollOffset(on, containerOrId = 'chat-history') {
  const container = typeof containerOrId === 'string'
    ? document.getElementById(containerOrId)
    : containerOrId;
  if (!container) return;
  const existing = container.querySelector(':scope > .chat-scroll-spacer');
  if (!on) {
    container._scrollPinActive = false;
    _stopChatScrollOffsetObserver(container);
    if (existing) existing.remove();
    return;
  }
  container._scrollPinActive = true;
  const spacer = existing || document.createElement('div');
  if (!existing) {
    spacer.className = 'chat-scroll-spacer';
    container.appendChild(spacer);
  }
  const userMsgs = container.querySelectorAll(':scope > .chat-message.user');
  const lastUser = userMsgs[userMsgs.length - 1];
  if (!lastUser) return;

  // Top up the exact missing scroll range. Subtracting the current spacer
  // height gives the natural scroll range without temporarily zeroing the
  // spacer (which would clamp scrollTop and cause a jump mid-stream).
  const oldHeight = Number.parseFloat(spacer.style.height || '0') || 0;
  const containerRect = container.getBoundingClientRect();
  const msgRect = lastUser.getBoundingClientRect();
  const targetScrollTop = msgRect.top - containerRect.top + container.scrollTop - 24;
  const naturalScrollHeight = Math.max(0, container.scrollHeight - oldHeight);
  const naturalMaxScrollTop = Math.max(0, naturalScrollHeight - container.clientHeight);
  const needed = Math.max(0, targetScrollTop - naturalMaxScrollTop);
  spacer.style.height = `${needed}px`;
  // Place the sent user message near the top once. Later stream mutations
  // leave the outer chat scroll alone.
  const isStillFollowingPin = Math.abs(container.scrollTop - targetScrollTop) <= 48
    || _isNearBottom(container);
  if (_isStickyPausedByUser(container)) return;
  if (!isStillFollowingPin) return;
  const prev = container.style.scrollBehavior;
  container.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(container);
  container.scrollTop = targetScrollTop;
  if (prev) container.style.scrollBehavior = prev;
  else container.style.removeProperty('scroll-behavior');
}

// Append `msg` into `container` BEFORE the scroll-pin spacer (if present).
// `_setChatScrollOffset(true)` parks a `.chat-scroll-spacer` at the end of
// chat-history to give short user messages enough room to pin to the top
// during streaming. Naive `container.appendChild(msg)` would put new bubbles
// AFTER that spacer — visually a large blank gap appears between the
// previous bubble and the new one until streaming ends and the spacer is
// removed. Inserting before the spacer keeps the bubble flow contiguous.
function _appendBeforeSpacer(container, msg) {
  const spacer = container.querySelector(':scope > .chat-scroll-spacer');
  if (spacer) container.insertBefore(msg, spacer);
  else container.appendChild(msg);
}

/** Insert a bubble into chat-history at its correct chronological position
 *  based on `data-ts` (ms since epoch). Replaces the older "finalized goes
 *  before live placeholders" heuristic, which had two mutually exclusive
 *  cases:
 *    - Multi-agent burst (commander dispatches A/B/C in quick succession,
 *      each followed by that agent's state_changed): we wanted dispatches
 *      grouped above placeholders.
 *    - Single commander turn: placeholder created at turn-start (~early
 *      ts), plan announcement emitted later (~mid-turn ts) → we want
 *      placeholder ABOVE the announcement.
 *  Time-stamp sort handles BOTH naturally — earlier ts comes first. The
 *  bubble carries `data-ts` set by its creator (state_changed → Date.now()
 *  for placeholders, or `gm.ts` for finalized messages).
 *
 *  Insertion: scan top-down for the first existing bubble whose ts is
 *  STRICTLY LATER than the new one; insert before that. Equal-ts bubbles
 *  preserve insertion order (renderer-arrival sequence as tiebreak). If
 *  no later bubble exists, append at end (before the scroll-pin spacer).
 *
 *  Bubbles without `data-ts` (legacy / history-load) are treated as
 *  earlier-than-anything new — new bubbles always append after them. */
function _insertByTimestamp(container, msg) {
  const newTs = Number(msg.dataset.ts || 0);
  const children = container.querySelectorAll(':scope > .chat-message[data-ts]');
  for (const existing of children) {
    const existingTs = Number(existing.dataset.ts || 0);
    if (existingTs > newTs) {
      container.insertBefore(msg, existing);
      return;
    }
  }
  _appendBeforeSpacer(container, msg);
}

function _isTimestampPositionCorrect(container, msg) {
  if (!container || !msg || msg.parentElement !== container) return false;
  const msgTs = Number(msg.dataset.ts || 0);
  let prev = msg.previousElementSibling;
  while (prev && !prev.matches?.('.chat-message[data-ts]')) prev = prev.previousElementSibling;
  let next = msg.nextElementSibling;
  while (next && !next.matches?.('.chat-message[data-ts]')) next = next.nextElementSibling;
  const prevOk = !prev || Number(prev.dataset.ts || 0) <= msgTs;
  const nextOk = !next || Number(next.dataset.ts || 0) >= msgTs;
  return prevOk && nextOk;
}

function _isChatMessageEl(el) {
  return !!(el && el.classList && el.classList.contains('chat-message'));
}

function _hasChatMessageClass(el, cls) {
  return !!(_isChatMessageEl(el) && el.classList.contains(cls));
}

function _previousChatMessage(el) {
  let prev = el ? el.previousElementSibling : null;
  while (prev && !_isChatMessageEl(prev)) prev = prev.previousElementSibling;
  return prev || null;
}

function _removeSupersededInterruptionBubbles(container) {
  if (!container?.querySelectorAll) return 0;
  const pendingByActor = new Map();
  const liveByActor = new Set();
  let removed = 0;
  const messages = Array.from(container.querySelectorAll(':scope > .chat-message'));
  for (const el of messages) {
    if (_hasChatMessageClass(el, 'user')) {
      pendingByActor.clear();
      liveByActor.clear();
      continue;
    }
    if (!_hasChatMessageClass(el, 'assistant')) continue;
    const actor = String(el.dataset.fromActor || el.dataset.from || '');
    if (el.dataset.systemKind === 'reply_interrupted') {
      // A boot-maintenance race used to append a false interruption below a
      // still-running placeholder. Never show that as a second bubble. The
      // polling path defers the record too; this DOM guard repairs an already
      // mounted row from an earlier poll without discarding the process rail.
      if (liveByActor.has(actor)) {
        el.remove();
        removed += 1;
        continue;
      }
      const previous = pendingByActor.get(actor);
      if (previous?.parentElement === container) {
        previous.remove();
        removed += 1;
      }
      pendingByActor.set(actor, el);
      continue;
    }
    const superseded = pendingByActor.get(actor);
    if (superseded?.parentElement === container) {
      superseded.remove();
      removed += 1;
    }
    pendingByActor.delete(actor);
    if (el.dataset.placeholder === '1' && el.dataset.finalized !== '1') {
      liveByActor.add(actor);
    } else {
      liveByActor.delete(actor);
    }
  }
  return removed;
}

function _isLivePlaceholderMessage(el) {
  return _hasChatMessageClass(el, 'assistant')
    && el?.dataset?.placeholder === '1'
    && el.dataset.finalized !== '1';
}

function _placeholderBlockHasTriggerUser(firstPlaceholder) {
  for (let prev = _previousChatMessage(firstPlaceholder); prev; prev = _previousChatMessage(prev)) {
    if (_hasChatMessageClass(prev, 'user')) return true;
    if (_hasChatMessageClass(prev, 'assistant') && !_isLivePlaceholderMessage(prev)) return false;
  }
  return false;
}

// A relay/recovery path can learn "someone is thinking" before the matching
// user message is rendered. If that placeholder has no user trigger between
// it and the previous finalized assistant reply, put the late user bubble
// back where the transcript naturally reads.
function _moveUserBeforeOrphanLivePlaceholder(container, userEl) {
  if (!container || !userEl || userEl.parentElement !== container || !_hasChatMessageClass(userEl, 'user')) {
    return false;
  }
  const prev = _previousChatMessage(userEl);
  if (!_isLivePlaceholderMessage(prev)) return false;
  let firstPlaceholder = prev;
  for (let p = _previousChatMessage(firstPlaceholder); _isLivePlaceholderMessage(p); p = _previousChatMessage(firstPlaceholder)) {
    firstPlaceholder = p;
  }
  const userPair = String(userEl.dataset.convPair || '');
  const userMsgId = String(userEl.dataset.msgId || '');
  const placeholderBlock = [];
  for (let p = prev; _isLivePlaceholderMessage(p); p = _previousChatMessage(p)) {
    placeholderBlock.unshift(p);
  }
  const sameOptimisticPair = !!userPair && placeholderBlock.some((ph) => userPair === String(ph.dataset.convPair || ''));
  if (sameOptimisticPair) {
    container.insertBefore(userEl, firstPlaceholder);
    return true;
  }
  const sameTriggerMsg = !!userMsgId && placeholderBlock.some((ph) => userMsgId === String(ph.dataset.triggerMsgId || ''));
  if (sameTriggerMsg) {
    container.insertBefore(userEl, firstPlaceholder);
    return true;
  }
  if (_placeholderBlockHasTriggerUser(firstPlaceholder)) return false;
  const userTs = Number(userEl.dataset.ts || 0);
  const placeholderTs = Number(firstPlaceholder.dataset.ts || 0);
  if (Number.isFinite(userTs) && Number.isFinite(placeholderTs) && userTs > placeholderTs) return false;
  container.insertBefore(userEl, firstPlaceholder);
  return true;
}

/** Convert various ts representations (ISO string, numeric ms, undefined)
 *  to ms-since-epoch for sortable comparison. Falls back to `Date.now()`
 *  so a missing ts pins the bubble at the moment of creation rather than
 *  at the dawn of time. */
function _msTs(input) {
  if (typeof input === 'number' && Number.isFinite(input)) return input;
  if (typeof input === 'string') {
    const ms = Date.parse(input);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

function _createStreamingAssistantMessage(container, opts = {}) {
  if (typeof container === 'string') container = document.getElementById(container);
  if (!container) container = document.getElementById('chat-history');
  const emptyEl = container.querySelector('.empty');
  if (emptyEl) emptyEl.remove();

  const msg = document.createElement('div');
  msg.className = 'chat-message assistant';
  // The streaming placeholder mirrors the bubble layout from
  // appendChatMessage: header strip (sender chip + time) inside the
  // bubble, then process / thinking / final body. The from chip stays
  // empty until we know which actor (commander vs an agent) produced the
  // first reply — _handleGroupBusEvent.message replaces this whole bubble
  // with a freshly-rendered one carrying the right name.
  // Header is intentionally empty until we know who's actually working.
  // The bus may route the user's `@<name>` message to commander OR an
  // agent depending on resolution; hard-coding "commander" misled the user
  // when @-routing succeeded. Once the first state_changed event
  // identifies the in-flight actor we'll fill the chip in (see
  // _handleGroupBusEvent's state_changed branch).
  msg.innerHTML = `
    <div class="chat-msg-header">
      <span class="chat-msg-avatar-slot" data-role="from-avatar">${opts.hiddenUntilActor ? _renderActorAvatarHtml('commander') : ''}</span>
      <span class="chat-msg-from" data-role="from-chip"></span>
      <span class="chat-msg-exec-meta" data-role="exec-meta" hidden></span>
      <span class="chat-msg-time">${formatTime(new Date().toISOString())}</span>
    </div>
    <div class="chat-bubble">
      <div class="stream-process" data-role="process-container" style="display:none">
        <div class="stream-process-body" data-role="process"></div>
      </div>
      <div class="stream-activity" data-role="activity" style="display:none">
        <span class="stream-activity-pulse" aria-hidden="true"></span>
        <span class="stream-activity-text" data-role="activity-text"></span>
        <span class="stream-activity-meta" data-role="activity-meta"></span>
      </div>
      <div class="stream-final" data-role="final" style="display:none"></div>
      <div class="stream-thinking" data-role="thinking" aria-label="${escapeHtml(t('chat.thinking_short'))}">
        <span class="stream-thinking-dot"></span>
        <span class="stream-thinking-dot"></span>
        <span class="stream-thinking-dot"></span>
      </div>
    </div>
  `;
  msg.dataset.placeholder = '1';
  _stampPlaceholderTriggerMsg(msg, opts.triggerMsgId);
  if (opts.hiddenUntilActor) {
    msg.dataset.identityPending = '1';
    msg.style.display = 'none';
  }
  // Pin placeholder by creation time so `_insertByTimestamp` keeps it in
  // chronological order with surrounding messages. Updated to the actual
  // gm.ts when the placeholder finalizes (so the bubble's position settles
  // to where it belongs once we know the message's true timestamp).
  msg.dataset.ts = String(Date.now());
  _appendBeforeSpacer(container, msg);
  _streamingUpdateActivity(msg, t('chat.activity_receiving'));
  return msg;
}

function _hideThinking(msg) {
  const thinking = msg.querySelector('[data-role="thinking"]');
  if (thinking) thinking.style.display = 'none';
}

/** Unified execution entry: format the actual execution config shown on a
 *  bubble's header meta — "模型 · 强度" for model turns, "CLI · 模型" for
 *  external CLI turns. Returns '' when there is nothing meaningful. */
function _formatExecMetaText(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const parts = [];
  const model = String(meta.model || '').trim();
  const effort = meta.effort === 'off' || meta.effort === 'low' || meta.effort === 'high'
    ? meta.effort
    : (meta.effort === 'auto' ? 'auto' : '');
  const cli = String(meta.cli || '').trim();
  if (cli) {
    if (model) parts.push(model);
    parts.push(cli.toUpperCase());
    return parts.join(' · ');
  }
  if (model) parts.push(model);
  if (effort) parts.push(t('model_effort.' + effort));
  return parts.join(' · ');
}

function _setExecMetaOnHeader(host, meta) {
  const el = host && host.querySelector ? host.querySelector('[data-role="exec-meta"]') : null;
  if (!el) return;
  const text = _formatExecMetaText(meta);
  if (!text) { el.hidden = true; el.textContent = ''; return; }
  el.textContent = text;
  el.hidden = false;
}

function _setPlaceholderExecMeta(placeholder, data) {
  if (!placeholder || !data || typeof data !== 'object') return;
  _setExecMetaOnHeader(placeholder, data);
}

const _PROCESS_GLYPH_KIND = {
  '\u25EF': 'err',
  '\u2717': 'err',
  '\u25CB': 'warn',
  '\u25C9': 'patch',
  '\u25A0': 'tool',
  '\u25B7': 'out',
  '\u25C6': 'think',
  '\u25C7': 'info',
  '\u25B6': 'bound',
  '\u25CF': 'bound',
  '\u25A3': 'plan',
  '\u25D0': 'live',
  '\u25AA': 'meta',
};
const _PROCESS_KIND_ICON = {
  bound: 'play',
  tool: 'squareFilled',
  plan: 'clipboard-list',
  patch: 'document-pencil',
  think: 'diamond',
  live: 'live',
  out: 'output',
  context: 'info',
  meta: 'dot',
  warn: 'warning',
  err: 'x-circle',
  info: 'info',
};

function _processKindOf(text) {
  const g = (text || '').trimStart().charAt(0);
  return _PROCESS_GLYPH_KIND[g] || '';
}

function _processLineText(text) {
  return String(text || '').replace(/^\s*[\u25EF\u2717\u25CB\u25C9\u25A0\u25B7\u25C6\u25C7\u25B6\u25CF\u25A3\u25D0\u25AA]\uFE0F?\s*/u, '');
}

function _setProcessLineContent(line, text, kind) {
  if (!line) return;
  const body = _processLineText(text);
  line.dataset.processText = body;
  const icon = kind ? _uiIconHtml(_PROCESS_KIND_ICON[kind] || 'info', 'ui-icon stream-process-icon') : '';
  line.innerHTML = `${icon}<span class="stream-process-text">${escapeHtml(body)}</span>`;
}

function _processLineCount(msg) {
  return msg?.querySelectorAll?.('[data-role="process"] .stream-process-line')?.length || 0;
}

function _formatProcessDuration(ms) {
  const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return t('chat.stream.duration_hms', { h: hours, m: minutes, s: seconds });
  if (minutes > 0) return t('chat.stream.duration_ms', { m: minutes, s: seconds });
  return t('chat.stream.duration_s', { s: seconds });
}

function _formatToolDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return `${Math.round(value)}ms`;
  return _formatProcessDuration(value);
}

function _runtimeDurationMsFromEvent(evt) {
  if (!evt || typeof evt !== 'object' || evt.stream !== 'runtime') return null;
  const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
  const duration = data.duration_ms ?? data.durationMs ?? data.elapsedMs;
  const n = Number(duration);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function _runtimeDurationFromEvent(evt) {
  const duration = _runtimeDurationMsFromEvent(evt);
  return duration === null ? '' : _formatProcessDuration(duration);
}

function _runtimeDurationFromProcessItem(item) {
  const evt = item && item.type === 'event'
    ? item.event
    : (item && item.type === 'progress' ? item.event : null);
  return _runtimeDurationFromEvent(evt);
}

function _processSummaryRuntimeFromItems(items) {
  if (!Array.isArray(items)) return '';
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const duration = _runtimeDurationFromProcessItem(items[i]);
    if (duration) return duration;
  }
  return '';
}

function _setProcessSummaryRuntime(root, durationText) {
  const details = root && root.matches && root.matches('.stream-process')
    ? root
    : root?.querySelector?.('.stream-process');
  const el = details?.querySelector?.('.stream-process-runtime');
  if (!el) return;
  const text = String(durationText || '').trim();
  if (!text) {
    el.textContent = '';
    el.hidden = true;
    if (details.dataset) delete details.dataset.runtimeDuration;
    return;
  }
  el.textContent = text;
  el.hidden = false;
  if (details.dataset) details.dataset.runtimeDuration = text;
}

function _setProcessSummaryRuntimeFromEvent(root, evt) {
  const duration = _runtimeDurationFromEvent(evt);
  if (duration) _setProcessSummaryRuntime(root, duration);
}

function _eventProcessKind(evt, text) {
  if (!evt || typeof evt !== 'object') return _processKindOf(text);
  const stream = evt.stream;
  const data = evt.data || {};
  const recoverableToolGuard = stream === 'tool'
    && data.errorCode === 'E_COMPACTED_HISTORY_PLACEHOLDER'
    && data.errorSeverity === 'recoverable';
  if (stream === 'lifecycle') {
    const p = data.phase;
    if (p === 'error') return 'err';
    if (p === 'start' || p === 'end') return 'bound';
    return 'meta';
  }
  if (stream === 'item') return 'think';
  if (stream === 'plan') return 'plan';
  if (stream === 'context' || stream === 'compaction') return 'context';
  if (stream === 'runtime' || String(stream).startsWith('task.')) {
    const kind = stream === 'runtime' ? data.kind : stream;
    return kind === 'task.failed' ? 'err'
      : kind === 'task.cancelled' || kind === 'task.waiting_user' ? 'warn' : 'bound';
  }
  if (stream === 'tool') return data.isError && !recoverableToolGuard ? 'err' : 'tool';
  if (stream === 'command_output') return (!data.stdout && data.stderr) ? 'warn' : 'out';
  if (stream === 'patch') return 'patch';
  if (stream === 'approval') return 'warn';
  if (stream === 'error') return 'err';
  if (stream === 'cli') {
    const type = String(data.type || '').toLowerCase();
    if (type === 'tool-event') return data.isError === true || data.error ? 'err' : 'tool';
    if (type === 'process-info') return 'bound';
    if (type === 'stderr-line' || type === 'idle') return 'warn';
    if (type === 'permission-request') return 'info';
    if (type === 'raw-line') return 'meta';
    if (type === 'log') {
      const level = String(data.level || 'info').toLowerCase();
      return level === 'error' ? 'err' : level === 'warn' ? 'warn' : 'meta';
    }
    if (type === 'status') {
      const st = String(data.status || '').toLowerCase();
      if (st === 'error' || st === 'failed' || st === 'timeout') return 'err';
      if (st === 'cancelled' || st === 'aborted') return 'warn';
      if (st === 'session_ready' || st === 'running' || st === 'result' || st === 'completed' || st === 'usage') return 'bound';
      return 'meta';
    }
  }
  return _processKindOf(text) || 'meta';
}

// Tool name behind a process event, for both in-process (`stream:'tool'`) and
// CLI-backed (`stream:'cli'` tool-event) shapes. '' for non-tool events. Used
// to tag process lines so the `turn_silent` handler can tell a routing-only
// trail (e.g. a lone `hand_off_to`) from real work worth keeping.
function _processEventName(evt) {
  if (!evt || typeof evt !== 'object') return '';
  const data = evt.data || {};
  if (evt.stream === 'tool') return String(data.name || data.toolName || '');
  if (evt.stream === 'cli' && String(data.type || '').toLowerCase() === 'tool-event') {
    return String(data.tool || '');
  }
  return '';
}

// Delegation tools. A commander turn whose end-of-turn trail carries one of
// these (plus the reads it used to decide the routing) "only routed" — its
// narration already landed as a seg bubble, so the trail is redundant. Kept in
// sync with the OrchestrationLedger source_tool set (group_chat/state.ts) and
// bus.ts's `processItemsAreRoutingOnly` guard.
const _ROUTING_TOOL_NAMES = new Set(['hand_off_to', 'dispatch_to', 'run_worker']);
// Read-only file tools the commander uses to inform routing (e.g. reading the
// target agent's agent.json before hand_off_to). Routing support, not
// user-visible "real work", so they don't by themselves keep the freeze path.
const _ROUTING_SUPPORT_TOOL_NAMES = new Set(['read_file', 'search_files', 'grep_files', 'stat_file']);

// True when a silent turn's process trail (one `dataset.eventName` per line, ''
// for non-tool lines) is nothing but routing: at least one delegation tool, and
// every other line is that delegation, a routing-support read, or a non-tool
// line (progress / thinking / context / runtime). Such a trail is dropped like
// an empty turn instead of frozen into a redundant process-only bubble. Any real
// work (plan_set, write_file, bash, generate_image, …) makes it NOT routing-only,
// so the freeze path still preserves it. Mirror of bus.ts's ProcessItem version.
function _isRoutingOnlyEventNames(eventNames) {
  if (!Array.isArray(eventNames)) return false;
  let sawRoutingTool = false;
  for (const raw of eventNames) {
    const name = String(raw || '');
    if (_ROUTING_TOOL_NAMES.has(name)) { sawRoutingTool = true; continue; }
    if (!name) continue; // non-tool line (progress / context / runtime / thinking)
    if (_ROUTING_SUPPORT_TOOL_NAMES.has(name)) continue; // routing-support read
    return false; // a real-work tool → keep (freeze)
  }
  return sawRoutingTool;
}

function _shouldDiscardSilentPlaceholder(reason, eventNames) {
  // Explicit source semantics win over process-trail inference. A terminal
  // hand-off has already delivered the answer in the target agent's bubble,
  // regardless of which planning/prep tools ran before it.
  return reason === 'terminal_handoff' || _isRoutingOnlyEventNames(eventNames);
}

// Persisted-record variant of `_isRoutingOnlyEventNames`: reads each stored
// ProcessItem's tool name (`{type:'event', event}` / `{type:'progress'}`).
function _isRoutingOnlyProcessItems(processItems) {
  if (!Array.isArray(processItems) || !processItems.length) return false;
  return _isRoutingOnlyEventNames(processItems.map((item) => {
    if (!item || typeof item !== 'object') return '';
    return item.event ? _processEventName(item.event) : '';
  }));
}

// A successful hand_off_to is stronger than the routing-only heuristic: by
// contract the target agent's bubble is the final delivery, so an empty
// commander tail is redundant even when its process trail also contains prep,
// planning attempts, or other control-plane tools. This full-event predicate is
// used for legacy jsonl records written before the bus started carrying the
// explicit `turn_silent.reason='terminal_handoff'` signal.
function _processItemsContainSuccessfulTerminalHandoff(processItems) {
  if (!Array.isArray(processItems) || !processItems.length) return false;
  return processItems.some((item) => {
    const evt = item && typeof item === 'object' ? item.event : null;
    if (_processEventName(evt) !== 'hand_off_to') return false;
    const data = evt && typeof evt.data === 'object' ? evt.data : {};
    const phase = String(data.phase || data.status || '').toLowerCase();
    // In-process tool results use phase=end + isError. CLI-backed tools use
    // phase=result. A nameless legacy event has no completion proof and stays
    // on the conservative path.
    return (phase === 'end' || phase === 'result') && data.isError !== true;
  });
}

// A persisted commander record that ONLY routed: a routing-only process trail
// (a delegation call + the reads used to decide it) and no user-facing side
// effect. Its narration and pre-dispatch process are owned by the preceding seg
// bubble, so this tail record — empty text, or just an abort marker — is the same
// redundant "second commander bubble" the live turn_silent handler drops.
// History reload / session switch-back render straight from jsonl, so filter it
// here too — jsonl written before the bus-side guard (or by an un-upgraded main
// process) may still carry these whole-turn process arrays.
function _isRedundantRoutingOnlyCommanderRecord(gm) {
  if (!gm || gm.from !== 'commander') return false;
  const routingOnly = _isRoutingOnlyProcessItems(gm.process);
  const terminalHandoff = _processItemsContainSuccessfulTerminalHandoff(gm.process);
  if (!routingOnly && !terminalHandoff) return false;
  // Never drop a record that carries a user-facing side effect.
  if (gm.form
      || (Array.isArray(gm.produced) && gm.produced.length)
      || _normalizeCreatedAgents(gm) || _normalizeCreatedSkills(gm)
      || (Array.isArray(gm.artifacts) && gm.artifacts.length)
      || (Array.isArray(gm.cognition_save_receipts) && gm.cognition_save_receipts.length)
      || (Array.isArray(gm.marketplace_requests) && gm.marketplace_requests.length)) {
    return false;
  }
  // A terminal-handoff compatibility match may have arbitrary prep tools in
  // its trail. Preserve real prose defensively; the regression record is an
  // empty tail (its narration, if any, was already emitted as a seg bubble).
  if (terminalHandoff && String(gm.text || '').trim()) return false;
  return true;
}

// Single visibility predicate for persisted group-history records: drops
// internal commander→agent `dispatch` records AND redundant routing-only
// commander tails. Used by every history-render / reconcile / poll site so
// their record counts stay in agreement (a mismatch triggers reload loops).
function _isVisibleGroupHistoryRecord(gm) {
  return !!gm && !gm.dispatch && !_isRedundantRoutingOnlyCommanderRecord(gm);
}

function _streamingAppendProgress(msg, text, kindHint, eventName) {
  // Keep the "thinking…" row visible alongside the process trace — hiding it
  // while only process info shows makes long tool runs look stuck. The row
  // is cleared when the final reply (or an error) arrives.
  const container = msg.querySelector('[data-role="process-container"]');
  if (container) container.style.display = '';
  const body = msg.querySelector('[data-role="process"]');
  if (!body) return;
  // Decide auto-scroll on the inner body BEFORE appending the line —
  // once the new line lands, scrollHeight grows and "near bottom" would
  // misread as false even when the user was tracking the latest output.
  // Threshold is 10 px (one-line tolerance) so the slightest manual
  // scroll-up suspends auto-scroll, letting the user read older entries
  // without being yanked back.
  const innerWasAtBottom = _isNearBottom(body, 10);
  const line = document.createElement('div');
  const kind = kindHint || _processKindOf(text);
  line.className = 'stream-process-line' + (kind ? ' kind-' + kind : '');
  _setProcessLineContent(line, text, kind);
  if (eventName) line.dataset.eventName = eventName;
  body.appendChild(line);
  if (innerWasAtBottom) body.scrollTop = body.scrollHeight;
  // Outer chat-history follows independently — its own sticky-bottom
  // logic respects user scroll on the conversation level.
  _stickBottomFromMsg(msg);
}

// ── Always-visible liveness strip ──────────────────────────────────────
// Long turns emit most detail into the collapsible process rail, so the
// bubble keeps one concise always-visible status + elapsed clock. Specific
// tool names/counts, inferred steps and ETA stay out of this strip because
// reconnects and suppressed worker events can make those incomplete.
function _streamingUpdateActivity(msg, text) {
  if (!msg || msg.dataset.activityDone === '1') return;
  // conv-core 活动流的头部徽章（工作中/已工作 + 计时 + 收起开关）已完整
  // 承接气泡内活性指示，这条老 liveness strip 不再重复显示。
  if (msg.querySelector('.cs-flow')) return;
  const row = msg.querySelector('[data-role="activity"]');
  if (!row) return;
  if (!msg.dataset.activityStart) {
    // Seed the clock from the STABLE per-cid run start (pendingConvs survives
    // view switch-backs, unlike the bubble DOM). Without this, a bubble
    // recreated after switching away mid-run restarts its elapsed clock from
    // ~0:00 and the user sees the timer "pause then jump" to the real total
    // only after the turn finalizes. Falls back to now when no run is tracked.
    const cid = msg.dataset.cid;
    const state = (typeof pendingConvs !== 'undefined' && pendingConvs.get)
      ? pendingConvs.get(cid)
      : null;
    msg.dataset.activityStart = String(
      (state && state.startedAtMs) || Date.now(),
    );
  }
  const textEl = row.querySelector('[data-role="activity-text"]');
  const meta = row.querySelector('[data-role="activity-meta"]');
  const label = String(text || '').replace(/\s+/g, ' ').trim();
  row.classList.remove('is-terminal', 'is-completed', 'is-failed', 'is-cancelled');
  row.dataset.activityState = 'running';
  if (textEl) {
    if (label) {
      textEl.textContent = label.length > 88 ? label.slice(0, 88) + '…' : label;
    } else if (!textEl.textContent) {
      // First event carried nothing displayable (e.g. a usage pulse) —
      // still show the strip with a generic label so the user sees life.
      textEl.textContent = t('chat.activity_working');
    }
  }
  if (meta) meta.hidden = false;
  row.style.display = '';
  _streamingPaintActivityMeta(msg);
  _streamingEnsureActivityTimer(msg);
}

function _streamingEnsureActivityTimer(msg) {
  if (!msg || msg._activityTimer) return;
  msg._activityTimer = setInterval(() => {
    // Self-clean on detach / finalize so a missed stop call can't leak
    // the interval past the bubble's lifetime. Revival paths must call
    // _streamingEnsureActivityTimer again — a detached bubble's timer is
    // gone, and without activity events to re-arm it the elapsed clock
    // would freeze at the detach snapshot ("timer stops updating after
    // switching back to the conversation").
    if (!msg.isConnected || msg.dataset.activityDone === '1') {
      clearInterval(msg._activityTimer);
      msg._activityTimer = null;
      return;
    }
    _streamingPaintActivityMeta(msg);
  }, 1000);
}

function _streamingFinishActivity(msg, text, state) {
  if (!msg) return;
  msg.dataset.activityDone = '1';
  if (msg._activityTimer) {
    clearInterval(msg._activityTimer);
    msg._activityTimer = null;
  }
  const row = msg.querySelector('[data-role="activity"]');
  if (!row) return;
  const textEl = row.querySelector('[data-role="activity-text"]');
  if (textEl) textEl.textContent = String(text || '').replace(/\s+/g, ' ').trim();
  row.classList.remove('is-terminal', 'is-completed', 'is-failed', 'is-cancelled');
  row.classList.add('is-terminal', `is-${state || 'completed'}`);
  row.dataset.activityState = state || 'completed';
  row.style.display = '';
  _streamingPaintActivityMeta(msg);
  const meta = row.querySelector('[data-role="activity-meta"]');
  if (meta) meta.hidden = true;
}

function _activityMonotonicNow() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

function _streamingPaintActivityMeta(msg) {
  const meta = msg.querySelector('[data-role="activity-meta"]');
  if (!meta) return;
  const wallNow = Date.now();
  const rawT0 = Number(msg.dataset.activityStart);
  const t0 = Number.isFinite(rawT0) && rawT0 > 0 ? rawT0 : wallNow;
  const wallElapsedMs = Math.max(0, wallNow - t0);
  const monotonicNow = _activityMonotonicNow();
  let clock = msg._activityClock;
  if (!clock || !Number.isFinite(clock.elapsedMs) || !Number.isFinite(clock.monotonicAt)) {
    clock = { elapsedMs: wallElapsedMs, monotonicAt: monotonicNow };
    msg._activityClock = clock;
  } else {
    const monotonicDelta = Math.max(0, monotonicNow - clock.monotonicAt);
    clock.elapsedMs = Math.max(wallElapsedMs, clock.elapsedMs + monotonicDelta);
    clock.monotonicAt = monotonicNow;
  }
  const secs = Math.max(0, Math.floor(clock.elapsedMs / 1000));
  const mm = Math.floor(secs / 60);
  const ss = String(secs % 60).padStart(2, '0');
  meta.textContent = `${mm}:${ss}`;
}

function _activityToolAction(toolName) {
  const name = String(toolName || '').toLowerCase();
  if (/^(read|read_file|stat_file|list_dir|search_files|find_files|glob|grep|web_search|websearch|web_fetch|webfetch)$/.test(name)) return 'read';
  if (/^(write|edit|multiedit|notebookedit|write_file|edit_file|create_file|delete_file|move_file|copy_file|apply_patch|patch_apply)$/.test(name)) return 'write';
  if (/^(exec_command|run_command|bash|shell|run_worker)$/.test(name)) return 'run';
  return 'use';
}

function _activityDurationMs(msg) {
  const elapsed = Number(msg && msg._activityClock && msg._activityClock.elapsedMs);
  if (Number.isFinite(elapsed) && elapsed >= 0) return elapsed;
  const started = Number(msg && msg.dataset && msg.dataset.activityStart);
  return Number.isFinite(started) && started > 0 ? Math.max(0, Date.now() - started) : 0;
}

/** 读写类动作的目标在摘要里只留基名。摘要是一行结论，完整路径属于过程行和
 *  回执卡：把 /Users/…/userWorkSpace/<会话>/ux-walkthrough.md 整段塞进这一行，
 *  既挤掉「用时」，也不是用户认得的对象名。命令类目标（run）不走这里——命令
 *  串里的 "/" 是参数，不是路径。 */
function _activityTargetLabel(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '';
  if (!normalized.includes('/')) return raw;
  return normalized.slice(normalized.lastIndexOf('/') + 1) || raw;
}

function _activityTerminalText(msg, state, errorDetail = '') {
  if (state === 'waiting_input') return t('chat.stream_waiting_input');
  const summary = msg && msg._activitySummary && typeof msg._activitySummary === 'object'
    ? msg._activitySummary
    : null;
  const duration = _formatProcessDuration(_activityDurationMs(msg));
  const tool = summary && summary.toolName ? summary.toolName : '';
  const action = summary && summary.action ? summary.action : 'use';
  const rawTarget = summary && summary.detail ? String(summary.detail) : '';
  const target = (action === 'read' || action === 'write')
    ? _activityTargetLabel(rawTarget)
    : rawTarget;
  if (state === 'completed') {
    if (action === 'read' && target) return t('chat.activity_read_done', { target, duration });
    if (action === 'write' && target) return t('chat.activity_write_done', { target, duration });
    if (action === 'run' && target) return t('chat.activity_run_done', { target, duration });
    if (tool) return t('chat.activity_tool_done', { tool, target: target ? ` · ${target}` : '', duration });
    return t('chat.activity_reply_done', { duration });
  }
  if (state === 'cancelled') {
    if (action === 'read' && target) return t('chat.activity_read_stopped', { target });
    if (action === 'write' && target) return t('chat.activity_write_stopped', { target });
    if (action === 'run' && target) return t('chat.activity_run_stopped', { target });
    if (tool) return t('chat.activity_tool_stopped', { tool, target: target ? ` · ${target}` : '' });
    return t('chat.activity_reply_stopped');
  }
  if (action === 'read' && target) return t('chat.activity_read_failed', { target, duration });
  if (action === 'write' && target) return t('chat.activity_write_failed', { target, duration });
  if (action === 'run' && target) return t('chat.activity_run_failed', { target, duration });
  if (tool) return t('chat.activity_tool_failed', {
    tool,
    target: target ? ` · ${target}` : '',
    duration,
  });
  return t('chat.activity_reply_failed', {
    detail: errorDetail ? ` · ${errorDetail}` : '',
    duration,
  });
}

// Project one structured live event onto the concise activity strip. Main
// remains the source of truth; the renderer exposes only safe execution phases.
function _activityStatusFromEvent(evt) {
  const data = evt && evt.data && typeof evt.data === 'object' ? evt.data : {};
  const stream = String(evt && evt.stream || '').toLowerCase();
  const phase = String(data.phase || data.status || '').toLowerCase();
  const compact = (value, limit = 120) => String(value == null ? '' : value)
    .replace(/\s+/g, ' ').trim().slice(0, limit);
  const sensitiveDetail = (value) => /(?:\bBearer\b|\bBasic\b|\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization)\b|\b(?:sk|rk)-[A-Za-z0-9_-]{8,})/i
    .test(String(value || ''));
  const compactDetail = (value) => {
    if (value == null) return '';
    if (typeof value === 'string') return sensitiveDetail(value) ? '' : compact(value);
    if (typeof value === 'object') {
      const preferred = value.path || value.file || value.command || value.url;
      if (preferred != null) return sensitiveDetail(preferred) ? '' : compact(preferred);
      return '';
    }
    return compact(value);
  };
  const toolDetail = () => {
    if (phase === 'progress' && data.message) return compact(data.message);
    const args = data.arguments || data.args || data.input;
    return compactDetail(args || data.path || data.file || data.command || '');
  };
  const toolName = compact(data.name || data.toolName || data.tool || 'tool', 80);
  const action = _activityToolAction(toolName);
  const decision = phase || String(data.decision || data.result || '').toLowerCase();

  if (stream === 'assistant' && (data.text || data.delta)) return { key: 'generating' };
  if (stream === 'runtime' && phase === 'retrying') {
    return { key: 'retrying', attempt: Math.max(1, Math.round(Number(data.attempt) || 1)) };
  }
  if (stream === 'plan') return { key: 'planning' };
  if (stream === 'approval') {
    if (/^(approved|allowed|granted|allow)$/.test(decision)) return { key: 'permission_granted' };
    if (/^(rejected|denied|deny|cancelled|canceled)$/.test(decision)) return { key: 'permission_denied' };
    return { key: 'waiting_permission' };
  }
  if (stream === 'tool') {
    if (/^(start|running|request|call|begin|progress)$/.test(phase)) {
      return { key: 'tool_calling', toolName, detail: toolDetail(), action };
    }
    if (/^(error|failed)$/.test(phase) || data.isError === true) {
      return {
        key: 'failed',
        toolName,
        detail: compact(data.error || data.message || data.result_preview || ''),
        action,
      };
    }
    if (/^(end|result|success|completed|done)$/.test(phase)) {
      return {
        key: 'tool_completed',
        toolName,
        detail: toolDetail(),
        action,
        impact: action === 'read' ? 'unchanged' : action === 'write' ? 'modified' : 'unknown',
        ...(Number.isFinite(Number(data.duration_ms)) ? { durationMs: Number(data.duration_ms) } : {}),
      };
    }
    return { key: 'working' };
  }
  if (stream === 'cli') {
    const cliType = String(data.type || '').toLowerCase();
    if (cliType === 'permission-request') {
      if (data.autoDecided === 'allow') return { key: 'permission_granted', toolName };
      if (data.autoDecided === 'deny') return { key: 'permission_denied', toolName };
      return { key: 'waiting_permission', toolName };
    }
    if (cliType === 'tool-event') {
      const cliPhase = String(data.phase || '').toLowerCase();
      if (cliPhase === 'result' && (data.isError === true || data.error)) {
        return { key: 'failed', toolName, detail: compactDetail(data.error || data.output), action };
      }
      if (cliPhase === 'use') {
        return { key: 'tool_calling', toolName, detail: compactDetail(data.input), action };
      }
      if (cliPhase === 'result') {
        return {
          key: 'tool_completed',
          toolName,
          detail: compactDetail(data.input),
          action,
          impact: action === 'read' ? 'unchanged' : action === 'write' ? 'modified' : 'unknown',
        };
      }
      return { key: 'working' };
    }
    if (cliType === 'idle') return { key: 'waiting_output' };
    if (cliType === 'status' && /^(error|failed|timeout)$/.test(phase)) {
      return { key: 'failed', detail: compact(data.message || data.error || '') };
    }
  }
  if (stream === 'error') return { key: 'failed', detail: compact(data.message || data.text || '') };
  return { key: 'working' };
}

function _activityTextFromStatus(status) {
  const item = status && typeof status === 'object' ? status : { key: 'working' };
  switch (item.key) {
    case 'tool_calling':
      return t({
        read: 'chat.activity_reading',
        write: 'chat.activity_modifying',
        run: 'chat.activity_running_command',
      }[item.action] || 'chat.activity_calling_tool', {
        tool: item.toolName || 'tool',
        target: item.detail || item.toolName || 'tool',
        detail: item.detail ? ` · ${item.detail}` : '',
      });
    case 'planning': return t('chat.activity_planning');
    case 'waiting_permission': return t('chat.activity_waiting_permission');
    case 'permission_granted': return t('chat.activity_permission_granted');
    case 'permission_denied': return t('chat.activity_permission_denied', {
      tool: item.toolName ? ` · ${item.toolName}` : '',
    });
    case 'generating': return t('chat.activity_writing');
    case 'retrying':
      return item.attempt > 1
        ? t('model.retrying_n', { attempt: item.attempt })
        : t('model.retrying');
    case 'waiting_output': return t('chat.activity_waiting_output');
    case 'failed': return t('chat.activity_failed', { detail: item.detail ? ` · ${item.detail}` : '' });
    case 'tool_completed': return t('chat.activity_tool_result', {
      tool: item.toolName || 'tool',
      target: item.detail ? ` · ${item.detail}` : '',
    });
    default: return t('chat.activity_working');
  }
}

function _streamingUpdateActivityFromEvent(msg, evt) {
  const status = _activityStatusFromEvent(evt);
  // 运行时重试提示条（retry chip）需要真实 msg，只能在这里挂：状态机本身是纯函数，
  // 事件分支里既没有 msg 也没有 window（此前直接写在那里，重试事件会抛 ReferenceError）。
  if (msg && status && status.key === 'retrying' && typeof window.chatStreamSetRuntimeStatus === 'function') {
    window.chatStreamSetRuntimeStatus(msg.dataset && msg.dataset.cid, msg, { type: 'retry', attempt: status.attempt });
  }
  const previous = msg && msg._activitySummary;
  if (msg && status && status.key === 'tool_calling') {
    msg._activitySummary = { ...status };
  } else if (msg && status && status.key === 'tool_completed') {
    const sameTool = previous && previous.toolName === status.toolName;
    const merged = { ...(sameTool ? previous : {}), ...status };
    if (sameTool && !status.detail && previous.detail) merged.detail = previous.detail;
    msg._activitySummary = merged;
  } else if (msg && status && status.key === 'failed' && (status.toolName || previous?.toolName)) {
    const sameTool = previous && (!status.toolName || previous.toolName === status.toolName);
    const merged = { ...(sameTool ? previous : {}), ...status };
    if (sameTool && previous.detail) merged.detail = previous.detail;
    msg._activitySummary = merged;
  }
  _streamingUpdateActivity(msg, _activityTextFromStatus(status));
}

// Cancel any rAF queued by `_streamingAppendFinalDelta`. Callers that are
// about to overwrite `[data-role="final"]` with canonical content (final
// text / error span) must call this first — otherwise the queued flush
// fires after the overwrite and either (a) wipes finalEl with empty
// markdown when streamBuf was deleted (`_streamingSetFinal` path) or
// (b) paints the half-streamed assistant text over the error span
// (`_streamingSetError` path). Skip for `_streamingMarkAborted` — that
// only adds a sibling note and *wants* the partial content to remain.
function _cancelPendingStreamRaf(msg) {
  if (!msg) return;
  if (msg._streamRafHandle != null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(msg._streamRafHandle);
  }
  msg._streamRafHandle = null;
  msg._streamRafScheduled = false;
  _invalidateStreamingMathPaint(msg);
}

// Paint the final reply into a streaming bubble. Caller controls whether
// to attach the archive button afterwards (not all scenes want it — skill and
// agent edit chats skip it by design).
function _streamingSetFinal(msg, text, { archive = false } = {}) {
  _hideThinking(msg);
  const terminalStatus = msg.dataset.terminalStatus || 'completed';
  _streamingFinishActivity(msg, _activityTerminalText(msg, terminalStatus), terminalStatus);
  const finalEl = msg.querySelector('[data-role="final"]');
  if (!finalEl) return;
  _cancelPendingStreamRaf(msg);
  // Finalization is a completion-state repaint (collapse process, replace
  // preview with canonical markdown). Do not auto-scroll here; streaming
  // deltas/progress already followed while content was growing.
  const display = _stripSurvivingStructuralBlocks(text);
  const alreadyPainted = finalEl.style.display !== 'none'
    && msg.dataset.streamPaintedDisplay === display
    && !!finalEl.querySelector('.markdown-body');
  if (!alreadyPainted) {
    _paintStreamingFinalMarkdown(msg, finalEl, display);
  }
  finalEl.style.display = '';
  // The agent may have written a file it named mid-stream: re-check misses.
  if (typeof window !== 'undefined' && typeof window.decorateChatPathCodes === 'function') {
    void window.decorateChatPathCodes(finalEl, { fresh: true });
  }
  msg.dataset.finalText = display || '';
  delete msg.dataset.streamBuf;
  delete msg.dataset.streamDisplay;
  _attachAssistantActions(msg, () => msg.dataset.finalText || '', { archive });

  // Preserve the live preview line (keeps the full trace) — just freeze it.
  const live = msg.querySelector('.stream-process-live');
  if (live) {
    live.classList.remove('stream-process-live');
    live.textContent = t('chat.stream_done');
  }

  // Auto-collapse the process section so the finalised reply reads
  // cleanly. But if the entire streaming turn never produced a progress
  // line (e.g. the model answered in one shot with no reasoning / tool
  // calls), keep the initial display:none so we don't render an empty
  // "process info" bubble.
  // 2026-09-11 需求变更：过程轨迹已平铺（无折叠卡），finalize 只按"有无
  // 过程行"控制显隐——空回合（中断桩）与正常回合同形态恒显，无展开态可谈。
  const details = msg.querySelector('.stream-process');
  if (details) {
    const body = details.querySelector('.stream-process-body');
    const hasProcess = !!body && body.children.length > 0;
    if (hasProcess) {
      details.style.display = '';
    }
    // else: keep display:none (the initial value set by _createStreamingAssistantMessage).
  }
}

function _streamingSetError(msg, text) {
  _hideThinking(msg);
  _streamingFinishActivity(msg, _activityTerminalText(msg, 'failed', text), 'failed');
  _cancelPendingStreamRaf(msg);
  msg.dataset.failed = '1';
  // Freeze the live preview line so it stops looking like it's still streaming.
  const live = msg.querySelector('.stream-process-live');
  if (live) {
    live.classList.remove('stream-process-live');
    live.textContent = (live.textContent || '').replace(/^◐ /, '◯ ') || t('chat.stream_done');
  }
  // On error we also preserve the accumulated process info: if the
  // body is non-empty we display it (matching _streamingSetFinal /
  // _streamingMarkAborted), so the user no longer has to reopen the
  // conversation to see it backfilled from the persisted
  // message.process.
  const details = msg.querySelector('.stream-process');
  if (details) {
    const body = details.querySelector('.stream-process-body');
    const hasProcess = !!body && body.children.length > 0;
    if (hasProcess) {
      details.removeAttribute('open');
      details.style.display = '';
    }
  }
  const finalEl = msg.querySelector('[data-role="final"]');
  if (!finalEl) return;
  // Preserve any partial reply that streamed in before the error so the
  // user keeps the assistant's in-flight prose / process info, then append
  // the error pill underneath. Without this, mid-stream errors wipe the
  // visible turn entirely and the user only sees the error pill.
  const partial = String(msg.dataset.streamBuf || '');
  let bodyHtml = '';
  if (partial) {
    const display = _stripSurvivingStructuralBlocks(partial);
    if (display) {
      bodyHtml = _streamingMarkdownBodyHtml(display);
      msg.dataset.finalText = display;
    }
  }
  const errPill = `<div class="msg-error" style="color:var(--danger);margin-top:6px">${escapeHtml(t('chat.send_failed', { msg: text }))}</div>`;
  finalEl.innerHTML = bodyHtml + errPill;
  finalEl.style.display = '';
  delete msg.dataset.streamBuf;
  if (bodyHtml && typeof typesetMath === 'function') typesetMath(finalEl);
  _attachFailedAssistantActions(msg, () => _messageTextForActions(msg, msg.dataset.finalText || ''));
}

// Mark the assistant bubble as user-interrupted. Preserves whatever partial
// content streamed into the process pane; just stamps a "stopped" note.
function _streamingMarkAborted(msg) {
  _hideThinking(msg);
  _streamingFinishActivity(msg, _activityTerminalText(msg, 'cancelled'), 'cancelled');
  // Freeze any live preview line so it's not misread as still generating.
  const live = msg.querySelector('.stream-process-live');
  if (live) {
    live.classList.remove('stream-process-live');
    live.textContent = (live.textContent || '').replace(/^◐ /, '◯ ') || t('chat.stream_interrupted_line');
  }
  const bubble = msg.querySelector('.chat-bubble');
  if (bubble && !bubble.querySelector('.stream-aborted-note')) {
    const note = document.createElement('div');
    note.className = 'stream-aborted-note';
    note.textContent = t('chat.interrupted');
    bubble.appendChild(note);
  }
  const details = msg.querySelector('.stream-process');
  if (details) {
    details.removeAttribute('open');
    details.style.display = '';
  }
}

/**
 * 状态自愈保险丝:当主进程流已关闭、但本会话已无任何活跃控制器
 * (pendingConvs 无条目且 _convChatCtrls 无条目)时,强制清掉残留的
 * busy 标记并排空"待发送"队列。防的是 turn 结束信号与 UI 状态机的
 * 竞态——busy 卡死会让队列永远停在"待发送"。
 * 幂等,可重复调用;有活跃控制器时绝不动(让正常路径处理)。
 */
function _healStaleGroupBusy(cid) {
  if (!cid) return;
  if (conversationStopRequests.has(cid) || unconfirmedConversationStops.has(cid)) return;
  if (pendingConvs.has(cid)) return;
  if (_convChatCtrls.has(cid)) return;
  if (!isGroupConversationBusy(cid)) return;
  _convLog.warn(`healing stale group busy state cid=${cid}`);
  setGroupConversationBusy(cid, false);
  stopPolling(cid);
  _updateConvSidebarBadge(cid, false);
  if (cid === currentCid) _updateConvSendUI(cid);
  // Fire-and-forget: _dispatchNextQueued is async and guarded by isConvPending.
  Promise.resolve(_dispatchNextQueued(cid)).catch(() => {});
}

function _finishStreamingMsg(cid) {
  const wasAborted = pendingConvs.get(cid)?.aborted === true;
  _stopRuntimeActorRecovery(cid);
  _stopGroupEventObserver(cid);
  _lastGroupWorkEventAt.delete(cid);
  _groupEventDedupe.delete(cid);
  _releaseConversationStopResource(cid, 'pending', pendingConvs.get(cid));
  pendingConvs.delete(cid);
  // Observation-stream completion is not a failed stop's idle receipt.
  if (isGroupConversationBusy(cid) || unconfirmedConversationStops.has(cid)) startPolling(cid);
  else stopPolling(cid);
  _updateConvSidebarBadge(cid, false);
  // Settle any actor placeholder that streaming created but `message`
  // event never consumed (cid race / actor not yet identified when the
  // controller minted its bubble / streaming buf accumulated before
  // _ensureActorPlaceholder registered it). Without this, a placeholder
  // with raw streamBuf survives turn-end and renders as a stray "extra
  // commander bubble" filled with un-stripped `<<<skill-file>>>` /
  // `<skill>` body content next to the real reply. The `_streamingSetFinal`
  // path inside `_settleDanglingActorPlaceholders` runs the chokepoint
  // strip so the residue is filtered, then the bubble either inherits
  // the cleaned content or is removed entirely if both process + final
  // were empty.
  if (cid === currentCid) {
    _settleDanglingActorPlaceholders(cid, { preserveProcess: wasAborted });
    _updateConvSendUI(cid);
  }
  // Drain the next queued message for this conversation, if any. Fire-and-
  // forget: _dispatchNextQueued is async (ontology_group token expansion
  // needs an IPC round-trip); this call site never awaited it.
  Promise.resolve(_dispatchNextQueued(cid)).catch(() => {});
  // Backend-run handoff guard: the send-stream can finalize while a CogSeed
  // Backend (Mate / local-CLI) task for this cid is still executing (the bus
  // goes quiescent in the dispatch gap, or the task runs entirely outside the
  // bus). Re-check once shortly after finalize so an in-flight Backend turn
  // is picked up again instead of silently dropping off the UI. Aborts and
  // failures are safe here: the backend task is cancelled/terminal by then,
  // so the re-check finds nothing to re-establish.
  _scheduleBackendRunRediscovery(cid);
  // 状态自愈兜底（2026-09-14 Bug3 修复）：turn 结束信号与 UI 状态机竞态
  // 可能残留 busy 标记 → 队列永远停在"待发送"。延迟 1.2s 再跑一次保险丝
  // （_healStaleGroupBusy 自带活跃控制器守卫，幂等）。
  setTimeout(() => _healStaleGroupBusy(cid), 1200);
}

// One-shot re-check that re-establishes the running placeholder for a
// conversation whose primary send-stream already finalized but whose CogSeed
// Backend task is still executing. This is what makes a long continued task
// stay visible (indicator + live process rail) after the user switches away
// and back, instead of looking "stopped" with the agent reply gone.
let _backendRediscoveryTimers = new Map(); // cid → timeout id

function _scheduleBackendRunRediscovery(cid) {
  if (!cid) return;
  const slowSwitchScope = _captureSlowSwitchEventScope();
  const existing = _backendRediscoveryTimers.get(cid);
  if (existing) clearTimeout(existing);
  _backendRediscoveryTimers.set(cid, setTimeout(() => {
    if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
    _backendRediscoveryTimers.delete(cid);
    if (isConvPending(cid) || cid !== currentCid) return;
    void _rediscoverBackendRun(cid, slowSwitchScope);
  }, 2000));
}

async function _rediscoverBackendRun(cid, slowSwitchScope = _captureSlowSwitchEventScope()) {
  if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
  if (!cid || isConvPending(cid)) return;
  const read = _captureConversationRuntimeRead(cid);
  const data = await _readConversationRuntime(cid);
  if (!_conversationRuntimeReadIsCurrent(cid, read) || !_slowSwitchEventScopeCurrent(slowSwitchScope) || !_conversationRuntimeIsActive(data) || isConvPending(cid)) return;
  // Re-establish the run: pending state, streaming placeholder, group event
  // observer (untilIdle — ends when the Backend task's terminal projection
  // clears backendTurns and the bus goes quiescent) and history polling.
  _observeConversationRunFromPlanAction(cid, { attachExisting: true, allowWithController: true, source: 'rediscover_backend_run', slowSwitchScope });
}

// Scroll the given message to the top of the visible chat area.
function _scrollToMessageTop(msgEl, containerId = 'chat-history') {
  if (!msgEl) return;
  const container = document.getElementById(containerId);
  if (!container) return;
  // Pin-to-top intentionally moves the user away from the bottom; if
  // sticky-bottom were left armed, the first stream delta would race the
  // pin and yank the view back down. Disarm synchronously here — the
  // user has to scroll back to bottom themselves to re-arm following.
  container._stickyEnabled = false;
  // Instant scroll to avoid the animation getting clobbered by streaming DOM
  // mutations that land during the send. Use rAF twice to make sure layout
  // has settled (style recalc after appendChild, then paint).
  requestAnimationFrame(() => requestAnimationFrame(() => {
    _scrollToMessageTopNow(msgEl, container);
  }));
}

function _scrollToMessageTopNow(msgEl, container) {
  if (!msgEl || !container) return;
  const containerRect = container.getBoundingClientRect();
  const msgRect = msgEl.getBoundingClientRect();
  // Reserve only enough margin so the floating delete button
  // (top:20px + ~33px tall) doesn't sit flush against the message;
  // a larger blank exposes the previous message and feels noisy.
  // 24px lines up with the bottom of the delete button.
  const offset = msgRect.top - containerRect.top + container.scrollTop - 24;
  // Force auto behavior so the jump is immediate — the CSS default of
  // scroll-behavior:smooth would otherwise animate and get interrupted by
  // streaming DOM mutations that land during the scroll.
  const prev = container.style.scrollBehavior;
  container.style.scrollBehavior = 'auto';
  _markProgrammaticStickyScroll(container);
  container.scrollTop = offset;
  requestAnimationFrame(() => {
    container.style.scrollBehavior = prev || '';
  });
}

function _pinMessageToTopWithDynamicSpacer(msgEl, container) {
  if (!msgEl || !container) return;
  container._stickyEnabled = false;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!msgEl.isConnected || !container.isConnected) return;
    _setChatScrollOffset(true, container);
    _scrollToMessageTopNow(msgEl, container);
  }));
}

// ─── Generic chat controller ─────────────────────────────────────────────
// Encapsulates the shared send/stream/abort/scroll pipeline so different
// scenes (main conversation, skill-edit inline chat, agent-edit inline chat)
// can share one implementation. Per-scene differences are expressed via the
// `config` arg, not by forking the code.
//
// config shape:
//   historyEl:       HTMLElement   — where messages render
//   inputEl:         HTMLTextArea  — the send textarea
//   sendBtnEl:       HTMLElement   — send/stop button
//   getCurrentId():  returns the target id (cid / skill id / agent id)
//   isViewActive(id): optional; true when `id` may render into the shared view.
//                     Defaults to true for single-view editors. Conversation
//                     chat passes `id === currentCid`; getCurrentId is a
//                     captured identity and is NOT a visibility check.
//   streamEndpoint(id): returns the URL string for the streaming POST
//   historyEndpoint(id): returns the URL for GET history
//   clearEndpoint(id):   (optional) URL for DELETE history
//   features: {
//     archive:    bool  // attach archive button on final
//     scrollPin:  bool  // pin newly-sent user message to top of viewport
//     actorIdentity: bool // group-chat only: wait for actor before showing placeholder
//   }
//   hooks: {
//     beforeSend(content, id)     → transformedContent | null   // cancel by returning null
//     buildExtraBody(content, id, { pending, hasQueue }) → object | null
//       Optional field: model_text. UI renders content, while the backend can
//       send model_text to the model.
//     onUserAppended(userMsgEl, content, id)
//     onAssistantStart(msgEl, id)
//     onStreamEvent(ev, msgEl, id)   // extra side-effects per event
//     onFinal(ev, msgEl, id)         // e.g. refresh skill view, update agent fields
//     onError(text, msgEl, id)
//     onAbort(msgEl, id)
//     onDone(msgEl, id, { aborted, errored })
//     onHistoryLoaded(history, conversationMeta, id)
//     appendHistoryMessage(message, autoScroll, id)  // default uses global appendChatMessage
//   }
//
// Returns { loadHistory, send, abort, clear, isBusy }
function createChatController(config) {
  const features = { archive: false, scrollPin: true, bindInput: true, queue: false, actorIdentity: false, ...(config.features || {}) };
  const hooks = config.hooks || {};
  const uiSourceCurrent = () => !config.slowSwitchScope || _slowSwitchEventScopeCurrent(config.slowSwitchScope);
  let pending = null;   // { controller, msgEl, userMsgEl, aborted, errored }

  const historyEl = typeof config.historyEl === 'string'
    ? document.getElementById(config.historyEl)
    : config.historyEl;
  const inputEl = typeof config.inputEl === 'string'
    ? document.getElementById(config.inputEl)
    : config.inputEl;
  const sendBtnEl = typeof config.sendBtnEl === 'string'
    ? document.getElementById(config.sendBtnEl)
    : config.sendBtnEl;
  let idlePlaceholder = inputEl ? (inputEl.placeholder || '') : '';

  // ── Optional queue module (features.queue enabled) ──────────────────
  // Mirrors the main-chat queue (stacked while a reply is streaming,
  // drained on done, drag-reorderable, edit-in-place). Storage is per
  // (keyPrefix, currentId) in localStorage so navigating between
  // skills/agents keeps each queue isolated.
  const qCfg = config.queue || null;
  const qEls = features.queue && qCfg ? {
    panel: typeof qCfg.panelId === 'string' ? document.getElementById(qCfg.panelId) : null,
    list:  typeof qCfg.listId  === 'string' ? document.getElementById(qCfg.listId)  : null,
    count: typeof qCfg.countId === 'string' ? document.getElementById(qCfg.countId) : null,
  } : null;
  const qKeyPrefix = qCfg?.keyPrefix || 'ctrl';
  const _qStorageKey = (id) => `queue_${qKeyPrefix}:${id}`;
  const _qCache = new Map();   // id → array

  function _qLoad(id) {
    if (!id) return [];
    try {
      const raw = localStorage.getItem(_qStorageKey(id));
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }
  function _qSave(id, arr) {
    if (!id) return;
    try {
      if (arr.length) localStorage.setItem(_qStorageKey(id), JSON.stringify(arr));
      else localStorage.removeItem(_qStorageKey(id));
    } catch {}
  }
  function _qGet(id) {
    if (!id) return [];
    if (!_qCache.has(id)) _qCache.set(id, _qLoad(id));
    return _qCache.get(id);
  }
  function _extraBodyWithoutModelText(extraBody) {
    if (!extraBody || typeof extraBody !== 'object') return undefined;
    const body = { ...extraBody };
    delete body.model_text;
    return Object.keys(body).length ? body : undefined;
  }
  function enqueue(content, meta = {}) {
    if (!features.queue) return false;
    const id = config.getCurrentId();
    if (!id) return false;
    const q = _qGet(id);
    q.push({
      id: `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      content, meta,
    });
    _qSave(id, q);
    renderQueue();
    return true;
  }
  function _qRemove(qid) {
    const id = config.getCurrentId(); if (!id) return;
    const q = _qGet(id);
    const idx = q.findIndex(m => m.id === qid);
    if (idx < 0) return;
    q.splice(idx, 1);
    _qSave(id, q);
    renderQueue();
  }
  function _qUpdate(qid, newContent) {
    const id = config.getCurrentId(); if (!id) return;
    const q = _qGet(id);
    const item = q.find(m => m.id === qid);
    if (!item) return;
    item.content = newContent;
    if (item.meta?.extraBody && Object.prototype.hasOwnProperty.call(item.meta.extraBody, 'model_text')) {
      item.meta = {
        ...item.meta,
        extraBody: _extraBodyWithoutModelText(item.meta.extraBody) || {},
      };
    }
    _qSave(id, q);
    renderQueue();
  }
  function _qReorder(fromIdx, toIdx) {
    const id = config.getCurrentId(); if (!id) return;
    const q = _qGet(id);
    if (fromIdx < 0 || fromIdx >= q.length) return;
    toIdx = Math.max(0, Math.min(q.length, toIdx));
    const [item] = q.splice(fromIdx, 1);
    q.splice(fromIdx < toIdx ? toIdx - 1 : toIdx, 0, item);
    _qSave(id, q);
    renderQueue();
  }
  async function _qDispatchNext() {
    if (!features.queue) return;
    const id = config.getCurrentId(); if (!id) return;
    if (pending) return;
    const q = _qGet(id);
    if (!q.length) return;
    // Preserve edit-chat queue entries when credentials/configuration become
    // unavailable while another response is running. Silent probe first：
    // @ 外部智能体的队列项不触发非 silent 弹窗/跳转（外部智能体不经模型）。
    if (!ensureModelConfigured({ silent: true })) {
      const next0 = q[0];
      const text0 = (next0 && next0.content) || '';
      if (!await _mentionTargetsExternalAgent(text0)) {
        ensureModelConfigured();
        return;
      }
    }
    const next = q.shift();
    _qSave(id, q);
    renderQueue();
    send(next.content, next.meta && next.meta.extraBody ? next.meta.extraBody : undefined);
  }
  function renderQueue() {
    if (!features.queue || !qEls || !qEls.panel || !qEls.list) return;
    const id = config.getCurrentId();
    const q = id ? _qGet(id) : [];
    if (qEls.count) qEls.count.textContent = String(q.length);
    if (!q.length) {
      qEls.panel.style.display = 'none';
      qEls.list.innerHTML = '';
      return;
    }
    qEls.panel.style.display = '';
    qEls.list.innerHTML = q.map(item => {
      const preview = escapeHtml((item.content || '').replace(/\s+/g, ' ')).slice(0, 200);
      return `
        <div class="chat-queue-item" draggable="true" data-qid="${item.id}">
          <div class="chat-queue-drag" title="${escapeHtml(t('chat.queue_drag_title'))}">⋮⋮</div>
          <div class="chat-queue-text">${preview}</div>
          <div class="chat-queue-actions">
            ${uiButton({ label: t('chat.queue_edit'), role: 'ghost', size: 'sm', className: 'chat-queue-btn', attrs: { 'data-act': 'edit' } })}
            ${uiIconButton({ label: t('common.delete'), icon: 'trash', variant: 'danger', className: 'chat-queue-btn danger', attrs: { 'data-act': 'del' } })}
          </div>
        </div>`;
    }).join('');
    _wireQueueItemEvents();
  }
  function _wireQueueItemEvents() {
    if (!qEls?.list) return;
    qEls.list.querySelectorAll('.chat-queue-btn[data-act="del"]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const qid = btn.closest('.chat-queue-item')?.dataset.qid;
        if (qid) _qRemove(qid);
      });
    });
    qEls.list.querySelectorAll('.chat-queue-btn[data-act="edit"]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const row = btn.closest('.chat-queue-item');
        if (row) _qStartEdit(row);
      });
    });
    let dragEl = null;
    qEls.list.querySelectorAll('.chat-queue-item').forEach((row, idx) => {
      row.dataset.idx = String(idx);
      row.addEventListener('dragstart', (e) => {
        dragEl = row; row.classList.add('dragging');
        try {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', row.dataset.qid || '');
        } catch {}
      });
      row.addEventListener('dragend', () => {
        row.classList.remove('dragging');
        qEls.list.querySelectorAll('.drop-target').forEach(el => el.classList.remove('drop-target'));
        dragEl = null;
      });
      row.addEventListener('dragover', (e) => {
        if (!dragEl || dragEl === row) return;
        e.preventDefault();
        qEls.list.querySelectorAll('.drop-target').forEach(el => el.classList.remove('drop-target'));
        row.classList.add('drop-target');
      });
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        if (!dragEl || dragEl === row) return;
        const fromIdx = parseInt(dragEl.dataset.idx, 10);
        let toIdx = parseInt(row.dataset.idx, 10);
        const rect = row.getBoundingClientRect();
        if (e.clientY > rect.top + rect.height / 2) toIdx += 1;
        row.classList.remove('drop-target');
        if (Number.isInteger(fromIdx) && Number.isInteger(toIdx)) _qReorder(fromIdx, toIdx);
      });
    });
  }
  function _qStartEdit(row) {
    const id = config.getCurrentId(); if (!id) return;
    const qid = row.dataset.qid;
    const item = _qGet(id).find(m => m.id === qid);
    if (!item) return;
    row.classList.add('editing');
    row.innerHTML = `
      ${uiTextarea({ id: `chat-queue-edit-${qid}`, className: 'chat-queue-edit', value: item.content || '', attrs: { rows: '2' } })}
      <div class="chat-queue-edit-actions">
        ${uiButton({ label: t('chat.queue_cancel'), role: 'ghost', size: 'sm', className: 'chat-queue-btn', attrs: { 'data-act': 'cancel' } })}
        ${uiButton({ label: t('chat.queue_save'), role: 'primary', size: 'sm', className: 'chat-queue-btn', attrs: { 'data-act': 'save' } })}
      </div>`;
    const ta = row.querySelector('.chat-queue-edit');
    ta.value = item.content || '';
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    const finish = () => renderQueue();
    row.querySelector('[data-act="cancel"]').addEventListener('click', finish);
    row.querySelector('[data-act="save"]').addEventListener('click', () => {
      const v = (ta.value || '').trim();
      if (!v) _qRemove(qid);
      else _qUpdate(qid, v);
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); finish(); }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        const v = (ta.value || '').trim();
        if (!v) _qRemove(qid); else _qUpdate(qid, v);
      }
    });
  }

  function isBusy() { return !!pending; }

  function _updateSendUI() {
    // When the scene owns its input wiring (features.bindInput=false), leave
    // send-button state to the caller — their own _updateXxx logic is
    // authoritative (queue-aware, multi-cid etc.).
    if (!features.bindInput) return;
    if (!sendBtnEl) return;
    const busy = !!pending;
    // `.aborting` is the "stop clicked, stream not yet unwound" lock. While
    // set, keep the send-style + disabled appearance so the click feels
    // immediate; it self-clears once the stream truly ends (busy === false).
    if (sendBtnEl.classList.contains('aborting')) {
      if (busy) return;
      sendBtnEl.classList.remove('aborting');
    }
    sendBtnEl.classList.toggle('streaming', busy);
    sendBtnEl.disabled = false;
    sendBtnEl.title = busy ? t('chat.stop_reply') : t('chat.send_title');
    if (inputEl) {
      const replyingText = t('chat.replying');
      if (busy) {
        if (inputEl.placeholder && inputEl.placeholder !== replyingText) {
          idlePlaceholder = inputEl.placeholder;
        }
        inputEl.placeholder = replyingText;
      } else {
        inputEl.placeholder = idlePlaceholder || inputEl.placeholder;
      }
    }
  }

  function _appendHistoryMessage(message, autoScroll, cid, msgIndex) {
    if (typeof hooks.appendHistoryMessage === 'function') {
      return hooks.appendHistoryMessage(message, autoScroll, config.getCurrentId());
    }
    // Default renderer — reuses the main-chat bubble so skills/agents look
    // identical out of the box. Archive defaults to scene's features flag.
    return appendChatMessage(message, autoScroll, {
      container: historyEl,
      archive: features.archive,
      cid: cid || config.getCurrentId(),
      ...(typeof msgIndex === 'number' ? { msgIndex } : {}),
    });
  }

  async function loadHistory() {
    const id = config.getCurrentId();
    if (!id) return;
    historyEl.innerHTML = `<div class="empty">${escapeHtml(t('chat.loading'))}</div>`;
    try {
      const res = await apiFetch(config.historyEndpoint(id));
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'load failed');
      const history = data.history || data.messages || [];
      if (!history.length) {
        historyEl.innerHTML = `<div class="empty">${escapeHtml(t('chat.empty'))}</div>`;
      } else {
        historyEl.innerHTML = '';
        // 单条坏消息只丢自己（与 loadConversationHistory 主路径同款隔离），
        // 不能让一条异常记录把整个历史区炸成"加载失败"。
        let renderFailures = 0;
        history.forEach((msg, idx) => {
          try {
            _appendHistoryMessage(msg, false, id, idx);
          } catch (err) {
            renderFailures += 1;
            _convLog.warn('scene history message render failed, skipping', {
              cid: id,
              msg_id: msg && msg._msg_id,
              error: err && err.message,
            });
          }
        });
        if (renderFailures > 0) _convLog.warn('scene history render skipped broken messages', { cid: id, count: renderFailures });
      }
      _scrollToBottomNoAnim(historyEl);
      if (features.queue) renderQueue();
      if (hooks.onHistoryLoaded) hooks.onHistoryLoaded(history, data.conversation || null, id);
    } catch (e) {
      historyEl.innerHTML = `<div class="empty">${escapeHtml(t('chat.load_failed', { msg: e.message || '' }))}</div>`;
    }
  }

  async function send(rawContent, extraBody) {
    if (!uiSourceCurrent()) return { started: false, aborted: false, errored: false, reason: 'stale_ui_source' };
    if (pending) return { started: false, aborted: false, errored: false, reason: 'busy' };
    const id = config.getCurrentId();
    if (!id) return { started: false, aborted: false, errored: false, reason: 'missing_id' };
    let content = (rawContent || '').trim();
    if (!content) return { started: false, aborted: false, errored: false, reason: 'empty' };
    // Gate every chat-controller send on model config — covers the normal
    // conversation flow plus skill/agent edit chats, and also catches queue
    // drains and auto-seed sends (e.g. skills.js 'autoSeed').
    // 无模型自动降级：若该会话已降级到本机 CLI agent（_cliFallbackApplied === id），
    // CLI 用自己的凭据执行，不需要 CogSeed 的 API 模型 → 放行。
    const hasStructuredAgent = !!String(extraBody?.recipient_agent_id || '').trim();
    const isFailedTurnRetry = !!String(extraBody?.retry_message_id || '').trim();
    const isMessageEdit = !!String(extraBody?.edit_message_id || '').trim();
    const hasStructuredMention = Array.isArray(extraBody?.mention_agent_ids)
      && extraBody.mention_agent_ids.length > 0;
    if (!hasStructuredAgent && !hasStructuredMention && !isFailedTurnRetry && !isMessageEdit
      && !(_cliFallbackApplied === id) && !ensureModelConfigured()) {
      return { started: false, aborted: false, errored: false, reason: 'model_not_configured' };

    }
    // A2A 守卫（FR-19/FR-20）：点名联系人时不能带附件，也不能同时点名本方 Agent。
    // 被拦时保留草稿并提示，不进入发送流程。
    try {
      const guards = typeof window !== 'undefined' ? window.a2aComposeGuards : null;
      if (guards && typeof guards.checkComposeLocalized === 'function') {
        const contactRows = typeof window.getComposerContactCandidates === 'function'
          ? (window.getComposerContactCandidates() || [])
          : [];
        const contactIds = contactRows.map((row) => row && row.user_id).filter(Boolean);
        const mentioned = Array.isArray(extraBody && extraBody.mention_agent_ids)
          ? extraBody.mention_agent_ids
          : [];
        const result = guards.checkComposeLocalized({
          contactMentions: guards.countContactMentions(mentioned, contactIds),
          agentMentions: mentioned.filter((id) => !contactIds.includes(id)).length,
          attachments: Array.isArray(extraBody && extraBody.attachments) ? extraBody.attachments.length : 0,
        }, (key) => (typeof t === 'function' ? t(key) : key));
        if (result && result.blocked) {
          if (typeof uiToast === 'function') uiToast(result.message, { variant: 'warning' });
          return { started: false, aborted: false, errored: false, reason: result.reason };
        }
      }
    } catch (_) { /* 守卫失败不阻断发送 */ }

    if (hooks.beforeSend) {
      const transformed = await hooks.beforeSend(content, id);
      if (transformed === null || transformed === undefined) {
        return { started: false, aborted: false, errored: false, reason: 'cancelled_by_hook' };
      }
      content = transformed;
    }

    if (!uiSourceCurrent()) return { started: false, aborted: false, errored: false, reason: 'stale_ui_source' };
    const attachmentsForBubble = Array.isArray(extraBody && extraBody.attachments)
      ? extraBody.attachments
      : undefined;
    const attachmentCidForBubble = typeof extraBody?.attachment_cid === 'string'
      ? extraBody.attachment_cid
      : undefined;
    const referencesForBubble = Array.isArray(extraBody?.references)
      ? extraBody.references
      : undefined;
    const userMsgEl = _appendHistoryMessage(
      {
        role: 'user',
        content,
        // Match server's `nowIso()` format (local-time, second-precision).
        // Using `new Date().toISOString()` here would ms-bump the user
        // bubble past the server-stamped agent reply within the same
        // second and `_insertByTimestamp` would render the agent's
        // reply before the user message.
        time: nowIsoLocal(),
        ...(attachmentsForBubble ? { attachments: attachmentsForBubble } : {}),
        ...(attachmentCidForBubble ? { attachment_cid: attachmentCidForBubble } : {}),
        ...(referencesForBubble ? { references: referencesForBubble } : {}),
      },
      false,
      id,
    );
    if (hooks.onUserAppended) hooks.onUserAppended(userMsgEl, content, id);

    const msgEl = _createStreamingAssistantMessage(historyEl, { hiddenUntilActor: !!features.actorIdentity });
    if (hooks.onAssistantStart) hooks.onAssistantStart(msgEl, id);

    // On send, pin the user's message to the top while the dynamic spacer
    // can absorb reply growth. Once the spacer is consumed, live output
    // follows downward again unless the user has manually scrolled away.
    // Paired with a dynamic tail spacer so even short messages can be
    // scrolled to the top; the controller is responsible for toggling it
    // so each scene doesn't copy-paste the same logic.
    // Programmatic sends can set
    // `data-suppress-scroll-pin="1"` on the history container to skip the
    // pin once; without this the historic bubbles get pushed out of view
    // by the spacer and the user sees a "messages disappeared" flash.
    const suppressPin = historyEl.dataset.suppressScrollPin === '1';
    if (suppressPin) delete historyEl.dataset.suppressScrollPin;
    if (features.scrollPin && !suppressPin) {
      _pinMessageToTopWithDynamicSpacer(userMsgEl, historyEl);
    }

    const controller = new AbortController();
    pending = {
      controller,
      msgEl,
      userMsgEl,
      aborted: false,
      errored: false,
    };
    _updateSendUI();

    let terminalResult = { started: true, aborted: false, errored: false };
    const submitRequestId = String(extraBody?.submit_request_id || '');
    let acceptedReceipt = null;
    try {
      const res = await apiFetch(config.streamEndpoint(id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, ...(extraBody || {}) }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      const maybeYieldToPaint = _makeStreamPaintYield();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const rawEvent = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLines = rawEvent.split('\n')
            .filter(l => l.startsWith('data:'))
            .map(l => l.slice(5).trimStart());
          if (!dataLines.length) continue;
          try {
            const ev = JSON.parse(dataLines.join('\n'));
            if (submitRequestId
                && ev?.type === 'accepted'
                && ev.accepted === true
                && String(ev.cid || '') === String(id)
                && String(ev.submit_request_id || '') === submitRequestId) {
              const firstAcceptance = !acceptedReceipt;
              acceptedReceipt = {
                accepted: true,
                cid: String(id),
                submit_request_id: submitRequestId,
              };
              // Consume the submitted draft at acceptance, not at the end of
              // the (possibly long-running) stream. New user edits after this
              // point belong to the next draft and cannot be cleared later.
              if (firstAcceptance && hooks.onAccepted) hooks.onAccepted(acceptedReceipt, id);
            }
            // Post-abort events can still arrive while main's for-await drains
            // its buffer — drop them so the bubble stays frozen at the "stopped" state
            // instead of accumulating more deltas / a final reply behind it.
            if (!uiSourceCurrent() || pending?.aborted) continue;
            // Switched away mid-stream: the placeholder bubble was detached by
            // the new view's history reset, so rendering deltas into it is wasted
            // work on an orphan node (markdown / typeset / strip). The turn keeps
            // running server-side and switch-back rebuilds from disk, so we just
            // skip the render while off-view — do NOT abort (that would stop the
            // agent's turn). Scene hooks still run so edit-scene state is intact.
            //
            // `getCurrentId()` is the controller's captured identity, not the
            // visible conversation. Comparing id to it is always true; the
            // view-scope predicate is the only correct cross-cid guard.
            const viewActive = typeof config.isViewActive === 'function'
              ? config.isViewActive(id) === true
              : true;
            if (viewActive) {
              _handleStreamEvent(id, msgEl, ev, { archive: features.archive, actorIdentity: !!features.actorIdentity, slowSwitchScope: config.slowSwitchScope });
            }
            if (hooks.onStreamEvent) hooks.onStreamEvent(ev, msgEl, id);
            if (ev.type === 'final' && hooks.onFinal) hooks.onFinal(ev, msgEl, id);
            if (ev.type === 'error') {
              if (ev.aborted) {
                pending.aborted = true;
                pending.errored = false;
                if (hooks.onAbort) hooks.onAbort(msgEl, id);
              } else {
                pending.errored = true;
                if (hooks.onError) hooks.onError(ev.text, msgEl, id);
                // API 模型调用失败（failureKind model/config）→ 自动降级到本机
                // CLI agent，后续消息由它执行（不自动重发当前消息）。
                void _maybeAutoCliFallbackOnModelFailure(id, ev);
                // CLI agent 运行失败（failureKind runtime/dependency）→ 自动
                // 换下一个可用 CLI 并重发当前消息。
                void _maybeAutoSwitchCliOnFailure(id, ev);
              }
            }
            const paintWait = maybeYieldToPaint();
            if (paintWait) await paintWait;
          } catch (err) {
            _convLog.warn('stream event handler failed', {
              cid: id,
              error: String(err && err.message || err),
            });
          }
        }
      }
    } catch (err) {
      if (!uiSourceCurrent()) {
        // Accepted backend execution is independent of this stale UI reader.
      } else if (err?.name === 'AbortError' || pending?.aborted) {
        _streamingMarkAborted(msgEl);
        if (hooks.onAbort) hooks.onAbort(msgEl, id);
      } else {
        _streamingSetError(msgEl, err.message || String(err));
        pending.errored = true;
        _handleModelOutputErrorForUi(id, msgEl, err.message || String(err), {
          stage: 'stream_request',
          error_type: 'stream',
        });
        if (hooks.onError) hooks.onError(err.message || String(err), msgEl, id);
      }
    } finally {
      const wasAborted = pending?.aborted;
      const wasErrored = pending?.errored;
      // conv-core 兜底：断流/中止时时间线面板里未交回的正文也要落回
      // 气泡（正常完成路径 turn.completed 已交回，此处幂等跳过）。
      if (uiSourceCurrent() && typeof window.chatStreamFinalize === 'function') {
        try { window.chatStreamFinalize(id); } catch (_) { /* 面板兜底失败不阻塞收尾 */ }
      }
      terminalResult = {
        started: true,
        aborted: !!wasAborted,
        errored: !!wasErrored,
        ...(acceptedReceipt || {}),
      };
      pending = null;
      if (uiSourceCurrent()) {
        _updateSendUI();
        if (features.scrollPin) _setChatScrollOffset(false, historyEl);
        if (hooks.onDone) hooks.onDone(msgEl, id, terminalResult);
        // No re-pin at stream end — respect the user's scroll position
        // if they scrolled up mid-stream.
        // Drain one queued message if any, matching main-chat behaviour.
        if (features.queue) _qDispatchNext();
      }
    }
    return terminalResult;
  }

  function abort() {
    if (!pending) return;
    pending.aborted = true;
    try { pending.controller.abort(); } catch (_) {}
    // Main's for-await loop only checks `cancelled` between yields, so it
    // can take a while to emit `done` — that means _streamingMarkAborted
    // (called from the catch block) runs late and the "thinking…" row stays
    // visible. Mark the bubble now so the UI terminates on click, and rely
    // on reader-loop gating (pending.aborted) to drop any stragglers.
    if (pending.msgEl) {
      try { _streamingMarkAborted(pending.msgEl); } catch (_) {}
    }
    // Immediate button feedback — fetch abort only unwinds the reader when
    // the current chunk settles, so without this the .streaming class would
    // linger and the click looks dead. See _updateSendUI's .aborting guard.
    if (features.bindInput && sendBtnEl) {
      sendBtnEl.classList.remove('streaming');
      sendBtnEl.classList.add('aborting');
      sendBtnEl.disabled = true;
    }
  }

  async function clear() {
    if (!config.clearEndpoint) return;
    const id = config.getCurrentId();
    if (!id) return;
    try {
      await apiFetch(config.clearEndpoint(id), { method: 'DELETE' });
    } catch (_) { /* ignore */ }
    historyEl.innerHTML = `<div class="empty">${escapeHtml(t('chat.empty'))}</div>`;
  }

  // Queue-aware submit: mirrors main-chat semantics.
  //   - pending stream + submit → enqueue the new message
  //   - idle + queue non-empty + submit → enqueue, so the user's stacked
  //     items keep their FIFO order (next item drains on done)
  //   - idle + empty queue → send directly
  async function _submitFromInput() {
    if (!inputEl) return;
    const content = inputEl.value;
    if (!content.trim()) return;
    const id = config.getCurrentId();
    const hasQueue = features.queue && id && _qGet(id).length > 0;
    const extraBody = typeof hooks.buildExtraBody === 'function'
      ? await hooks.buildExtraBody(content, id, { pending: !!pending, hasQueue: !!hasQueue })
      : undefined;
    if (extraBody === null) return;
    inputEl.value = '';
    autoGrow(inputEl, 160);
    if (pending || hasQueue) {
      if (features.queue) enqueue(content, extraBody ? { extraBody } : {});
    } else {
      send(content, extraBody);
    }
  }

  // Wire send button + plain Enter to the controller. Scenes that have
  // their own binding (e.g. the main conversation's queue-aware logic) can
  // opt out via features.bindInput=false and just call ctrl.send() directly.
  if (features.bindInput) {
    if (sendBtnEl && !sendBtnEl.dataset.ctrlBound) {
      sendBtnEl.dataset.ctrlBound = '1';
      sendBtnEl.addEventListener('click', () => {
        if (pending) abort({ userInitiated: true });
        else _submitFromInput();
      });
    }
    if (inputEl && !inputEl.dataset.ctrlBound) {
      inputEl.dataset.ctrlBound = '1';
      inputEl.addEventListener('keydown', (e) => {
        // Plain Enter sends; Shift/Cmd/Ctrl+Enter inserts a newline. Skip IME
        // (CLAUDE.md §8 — keyCode 229 catches older Electron / Safari builds
        // where `isComposing` is occasionally inaccurate).
        if (e.isComposing || e.keyCode === 229) return;
        if (_handleModifiedComposerEnter(e)) return;
        if (_isPlainComposerEnter(e)) {
          e.preventDefault();
          _submitFromInput();
        }
      });
    }
  }

  _updateSendUI();
  return { loadHistory, send, abort, clear, isBusy, enqueue, renderQueue };
}

function _handleStreamEvent(cid, msg, ev, { archive = false, actorIdentity = false, slowSwitchScope } = {}) {
  if (slowSwitchScope && !_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
  // NOTE: do not gate on `currentCid` here. createChatController is also used
  // by the Agent/Skill editors, whose ids are not conversation cids. The
  // conversation controller passes `isViewActive`; _ensureActorPlaceholder
  // keeps the shared chat-history writers scoped.
  if (!actorIdentity && ['delta', 'final'].includes(ev.type)) {
    const actor = String(ev.actorId || ev.actor || msg?.dataset?.fromActor || '');
    const turnId = _eventTurnId(ev) || String(msg?.dataset?.turnId || '');
    if (actor && turnId) _clearSlowSwitch(cid, actor, turnId, { terminal: ev.type === 'final', slowSwitchScope });
  }
  if (ev.type === 'progress') {
    const evt = ev.event && ev.event.stream ? ev.event : null;
    const line = evt ? (_formatEventLine(evt) || ev.text) : ev.text;
    _streamingAppendProgress(msg, line, evt ? _eventProcessKind(evt, line) : undefined);
  } else if (ev.type === 'event') {
    const inner = ev.event || {};
    // Group-chat bus events arrive as `{stream:'group', data:GroupEvent}`.
    // Each `data.type === 'message'` is a fully-formed actor reply — render
    // it as a new bubble (commander or agent), skipping the legacy "single
    // streaming bubble" model entirely. Process events go on the rail of
    // the streaming placeholder bubble (msg) until the first `message`
    // arrives, then on the most-recent rendered bubble for that actor.
    if (inner.stream === 'chat' && inner.data && typeof window.chatStreamHandleEvent === 'function') {
      // conv-core 结构化事件：chat-stream 过程面板（工具卡/思考/Diff/用量），
      // 与下方 group 老协议并行渲染。锚点按 actor 解析（一个 actor 一条气泡），
      // 否则派单链的 worker 过程会落进 commander 的气泡。
      const chatEvent = inner.data;
      const turnId = _eventTurnId(chatEvent);
      const owner = String(chatEvent.actorId || _chatStreamAnchors.get(_chatAnchorKey(cid, turnId))?.actorId
        || [..._extSlowWatch.values()].find(watch => watch.cid === cid && watch.userId === _slowSwitchUserId()
          && turnId && watch.turnId === turnId)?.actorId || '');
      if (owner && turnId && _isExternalGroupActor(owner)) {
        if (chatEvent.type === 'chat.turn.completed') {
          const current = _clearSlowSwitch(cid, owner, turnId, { terminal: true, slowSwitchScope });
          if (current && chatEvent.status === 'failed') void _showSlowSwitchCard(cid, owner, turnId,
            _knownGroupActorLabel(cid, owner) || owner, { slowSwitchScope, reason: 'failed', detail: chatEvent.error?.message || chatEvent.error || '', sourceMsgId: _slowSwitchSources.get(_slowSwitchKey(cid, owner, turnId)) });
        } else if (chatEvent.type === 'chat.item' && chatEvent.kind === 'text' && chatEvent.payload?.delta) {
          _clearSlowSwitch(cid, owner, turnId, { slowSwitchScope });
        }
      }
      if (actorIdentity && _hasRenderedTerminalTurn(cid, chatEvent.turnId)) return;
      const chatAnchor = _resolveChatStreamAnchor(cid, chatEvent, msg, chatEvent.turnId);
      const chatActorId = String(chatEvent.actorId || '');
      window.chatStreamHandleEvent(cid, chatAnchor, chatEvent, {
        actorId: chatActorId,
        actorName: chatActorId ? _knownGroupActorLabel(cid, chatActorId) : '',
        // 当前话权方：运行指示 = 持有 floor（话权回到某 actor 时它的流复活）。
        floorActor: _serverFloorByCid.get(cid) || '',
        // 群聊派单链：commander 是主 Agent，其过程保持展开可跟踪；worker 的
        // 执行过程默认折叠（页面高度不增长），点徽章才展开。
        collapseByDefault: !!actorIdentity && !!chatActorId && chatActorId !== 'commander',
      });
      return;
    }
    if (inner.stream === 'group' && inner.data) {
      _handleGroupBusEvent(cid, msg, inner.data, { archive, slowSwitchScope });
      return;
    }
    if (inner.stream === 'agent_created' && inner.data && inner.data.agent_id) {
      _mountCreatedAgentChip(msg, inner.data);
      return;
    }
    // 入参更正只更新动作摘要（见 _handleGroupBusEvent 同一标记），不重画过程行。
    if (ev.event && ev.event.data && ev.event.data.correction === true) return;
    _renderAgentEvent(msg, ev.event);
  } else if (ev.type === 'delta') {
    // conv-core：时间线接管时正文不重复写（同上 group 分支）。
    const _csTL = typeof window.chatStreamHasPanel === 'function'
      && window.chatStreamHasPanel(cid);
    if (!_csTL) _streamingAppendFinalDelta(msg, ev.text || '');
  } else if (ev.type === 'final') {
    // Group messages are authoritative and carry actor/turn identity. The
    // request-level final aggregates the last actor and must never overwrite
    // the initial placeholder (which may already belong to another actor).
    if (actorIdentity) return;
    _streamingSetFinal(msg, ev.text, { archive });
    // Attach input-form widget if the final event carries one. Main
    // already stripped the fenced block from `ev.text`, so the bubble
    // shows clean markdown + the widget below it.
    if (ev.form && typeof window.renderChatInputForm === 'function') {
      const bubble = msg.querySelector('.chat-bubble');
      if (bubble && !bubble.querySelector('.chat-input-form')) {
        if (typeof ev.msgIndex === 'number') msg.dataset.msgIndex = String(ev.msgIndex);
        const host = document.createElement('div');
        bubble.appendChild(host);
        // Keep the exact host run/learning metadata of the streamed final
        // form. A constrained Run must not read as a clean draft here.
        _mountChatInputForm(host, msg, { role: 'assistant', form: ev.form,
          ...(ev.run_id||ev.runId?{run_id:ev.run_id||ev.runId}:{}),
          ...(ev._msg_id||ev.msgId||ev.msg_id?{_msg_id:ev._msg_id||ev.msgId||ev.msg_id}:{}),
          ...(ev.task_learning_deny_refs!==undefined?{task_learning_deny_refs:ev.task_learning_deny_refs}:{}),
          ...(ev.task_learning_unresolved?{task_learning_unresolved:true}:{}) }, { cid });
      }
    }
    // Created-agent chips also arrive on the final event payload — attach
    // here in case the relay event was missed (e.g. on reconnect / replay).
    const finalCreated = _normalizeCreatedAgents(ev);
    if (finalCreated) {
      for (const payload of finalCreated) _mountCreatedAgentChip(msg, payload);
    }
  } else if (ev.type === 'error') {
    if (ev.aborted) _streamingMarkAborted(msg);
    else _streamingSetError(msg, ev.text);
  }
}

// Per-(cid, turn) streaming placeholder cache. `turn_id` comes from the
// group-chat bus queue item and identifies one actor execution, not the actor
// globally. Falling back to actor id is legacy-only for older events/history
// reconciliation paths that cannot know the original turn id.
const _groupPlaceholders = new Map(); // key = `${cid}:turn:${turnId}` or `${cid}:actor:${actorId}` → element

function _normaliseTurnId(turnId) { return turnId == null ? '' : String(turnId); }
function _phKey(cid, actorId, turnId) {
  const tid = _normaliseTurnId(turnId);
  return tid ? `${cid}:turn:${tid}` : `${cid}:actor:${actorId || ''}`;
}

function _eventTurnId(evData) {
  return _normaliseTurnId(evData && (evData.turn_id || evData.turnId));
}

// A persisted turn-end reply wins over delayed process events for that turn.
// Intermediate messages can carry the same turn ID while work is still live.
function _hasRenderedTerminalTurn(cid, turnId) {
  if (!cid || cid !== currentCid || !turnId) return false;
  return !!document.getElementById('chat-history')?.querySelector(
    `.chat-message[data-cid="${CSS.escape(cid)}"][data-turn-id="${CSS.escape(turnId)}"][data-turn-ended="1"]`,
  );
}

// chat.* 结构化事件（conv-core）的过程折叠条锚点。一个 actor 一条气泡：
// `chat.turn.started` 带 actorId，据此把活动流挂到**该 actor 自己的**占位气泡
// 上（而不是共用的发送占位）；后续 `chat.item` / `chat.turn.completed` 只带
// turnId，用本表回查同一锚点。不这么做时派单链里 commander 与 worker 的活动
// 流会同挂发送占位 → 折叠条归属错（看起来像主 Agent 在执行）、一次任务画成
// 两条并行线（2026-10-13 需求方截图）。
const _chatStreamAnchors = new Map(); // key = `${cid}::turn:${turnId}` → { el, actorId }

function _chatAnchorKey(cid, turnId) {
  const tid = _normaliseTurnId(turnId);
  return tid ? `${cid}::turn:${tid}` : '';
}

function _forgetChatStreamAnchors(cid) {
  const prefix = `${cid}::turn:`;
  for (const key of Array.from(_chatStreamAnchors.keys())) {
    if (key.startsWith(prefix)) _chatStreamAnchors.delete(key);
  }
}

function _resolveChatStreamAnchor(cid, chatEvent, fallbackEl, turnIdHint) {
  if (!cid || !chatEvent || typeof chatEvent !== 'object') return fallbackEl;
  const tid = _normaliseTurnId(turnIdHint || chatEvent.turnId);
  const key = _chatAnchorKey(cid, tid);
  const live = (el) => !!(el && el.parentElement);
  const bind = (anchor, actorId) => {
    if (key) _chatStreamAnchors.set(key, { el: anchor, actorId });
    return anchor;
  };
  // 轮询/历史回放会把原锚点（或发送占位）摘出 DOM：这时必须按 actor 重新领养/新建，
  // 否则活动流会画进脱树的节点——用户看不到过程，而 `chatStreamHasPanel` 仍为 true，
  // 连老过程 rail 也被去重掉（真机 2026-10-14 00:30 的 30 条丢弃）。
  const remint = (actorId) => {
    if (!actorId) return fallbackEl;
    const ph = _ensureActorPlaceholder(cid, actorId, fallbackEl, tid, undefined, undefined, { contentBearing: true });
    return live(ph) ? ph : fallbackEl;
  };
  if (chatEvent.type === 'chat.turn.started') {
    const actorId = String(chatEvent.actorId || '');
    return bind(remint(actorId), actorId);
  }
  const known = key ? _chatStreamAnchors.get(key) : null;
  if (known) {
    if (live(known.el)) return known.el;
    _chatStreamAnchors.delete(key);
    const actorId = String(known.actorId || '');
    const anchor = remint(actorId);
    if (live(anchor)) return bind(anchor, actorId);
    return fallbackEl;
  }
  return fallbackEl;
}

/** 话权交给「某个 agent」时返回该 agent id，其余（空 / commander / user）返回 ''。
 *  交出方（commander）据此立即终态化：它的回合还挂着（R-11 等齐汇报），但此刻
 *  它没有在跑——不摘掉 spinner/计时就成了「两个执行」并行（2026-10-13 需求）。 */
function _yieldedFloorActor(state) {
  const floor = String((state && state.active_recipient) || '');
  if (!floor || floor === 'commander' || floor === 'user') return '';
  return floor;
}

function _normaliseActiveTurns(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((t) => {
      const startedAtMs = Number(t?.started_at_ms ?? t?.startedAtMs);
      return {
        actor: String(t?.actor || t?.actor_id || ''),
        turn_id: _normaliseTurnId(t?.turn_id || t?.turnId),
        msg_id: _normaliseTurnId(t?.msg_id || t?.msgId || t?.source_msg_id || t?.sourceMsgId),
        started_at_ms: Number.isFinite(startedAtMs) && startedAtMs > 0 ? startedAtMs : 0,
      };
    })
    .filter((t) => t.actor && t.turn_id);
}

// A live placeholder is disposable DOM: history reconciliation, task switches,
// and reconnect recovery may replace it while the same backend turn continues.
// Seed each replacement from the bus-owned turn start, and only ever move an
// existing start earlier, so a late recovery snapshot cannot reset the clock.
function _seedPlaceholderActivityStart(ph, startedAtMs) {
  if (!ph) return;
  const next = Number(startedAtMs);
  if (!Number.isFinite(next) || next <= 0) return;
  const current = Number(ph.dataset.activityStart);
  if (!Number.isFinite(current) || current <= 0 || next < current) {
    ph.dataset.activityStart = String(next);
  }
}

function _stampPlaceholderTriggerMsg(ph, msgId) {
  const id = _normaliseTurnId(msgId);
  if (ph && id) ph.dataset.triggerMsgId = id;
}

function _knownGroupActorLabel(cid, actorId) {
  if (!actorId) return '';
  if (actorId === 'commander') return t('chat.from_commander');
  if (typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache)) {
    const a = _agentsCache.find((x) => x && x.agent_id === actorId);
    if (a && a.name) return a.name;
  }
  const cached = _groupMembersCache.get(cid) || [];
  const a = cached.find((x) => x && x.id === actorId);
  return a && a.name ? a.name : '';
}

function _setPlaceholderActor(ph, actorId, opts = {}) {
  if (!ph) return;
  const cid = opts.cid || currentCid;
  const force = !!opts.force;
  ph.dataset.fromActor = actorId || '';
  const label = _knownGroupActorLabel(cid, actorId);
  const ready = !!actorId && (actorId === 'commander' || !!label || !!opts.allowFallback);
  const chip = ph.querySelector('[data-role="from-chip"]');
  if (chip && (force || !chip.textContent)) {
    chip.textContent = label || (opts.allowFallback ? t('chat.from_agent_unknown') : '');
  }
  const avatarSlot = ph.querySelector('[data-role="from-avatar"]');
  if (avatarSlot && actorId && (force || !avatarSlot.firstChild)) {
    avatarSlot.innerHTML = label
      ? _renderActorAvatarHtml(actorId)
      : '';
  }
  _decorateActorHeader(ph, actorId);
  if (ph.dataset.identityPending === '1') {
    if (ready) {
      ph.style.display = '';
      delete ph.dataset.identityPending;
    } else {
      ph.style.display = 'none';
    }
  }
  if (actorId && ph.parentElement) {
    _removeSupersededInterruptionBubbles(ph.parentElement);
  }
}

function _refreshActorPlaceholders(cid, actorId) {
  if (!cid) return;
  for (const [key, ph] of _groupPlaceholders.entries()) {
    if (!key.startsWith(`${cid}:`)) continue;
    const id = ph?.dataset?.fromActor || key.slice(`${cid}:`.length);
    if (actorId && id !== actorId) continue;
    _setPlaceholderActor(ph, id, { cid, force: true, allowFallback: !!id && id !== 'commander' });
  }
}

function _ensureActorPlaceholder(cid, actorId, fallbackPh, turnId, triggerMsgId, startedAtMs, opts = {}) {
  // Never mint or revive a placeholder for a conversation that is not on
  // screen. The #chat-history node is shared, so a background run's process
  // event would otherwise appear under the new conversation's header.
  if (typeof currentCid !== 'undefined' && cid !== currentCid) return null;
  const tid = _normaliseTurnId(turnId);
  if (_hasRenderedTerminalTurn(cid, tid)) return null;
  const sourceMsgId = _normaliseTurnId(triggerMsgId);
  const k = _phKey(cid, actorId, tid);
  const allowFallback = !!actorId && actorId !== 'commander';
  let ph = _groupPlaceholders.get(k);
  if (ph && ph.parentElement) {
    _stampPlaceholderTriggerMsg(ph, sourceMsgId);
    _seedPlaceholderActivityStart(ph, startedAtMs);
    return ph;
  }

  // Wake→task→exec 两级系统的 turn_id 会中途更换（cogseed-task-* →
  // cogseed-exec-*）。同一 actor 的连续事件必须落在同一条气泡上
  // Hand-off flicker guard: once the commander has handed the floor to an agent
  // (server `active_recipient` is an agent), it ends its turn with no more
  // output — so an in_flight/active_turns sweep must NOT mint a fresh empty
  // commander placeholder that would flash during the agent's reply and vanish
  // at turn end. dispatch_to does NOT set the floor, so its post-dispatch
  // synthesis still creates a placeholder normally (and arrives via a real delta
  // event, which adopts the bubble it streams into). The commander's pre-hand-off
  // seg bubble was already created + finalized before the floor was set.
  // Checked BEFORE adoption/annex so no path can resurrect a commander bubble
  // while the floor points elsewhere.
  if (actorId === 'commander') {
    const floor = _serverFloorByCid.get(cid) || '';
    if (floor && floor !== 'commander' && floor !== 'user') {
      // The floor moving to an agent must not make the commander's own process
      // events vanish: dropping them left the user with an empty-looking bubble and
      // no execution detail at all (578 'group process target missing' warnings on
      // 2026-10-13, nearly all of them actor=commander). Attach to the existing
      // fallback placeholder when it is live; only truly targetless events are
      // dropped. The bubble still belongs to the commander, so its steps stay its
      // own — no worker step is ever rendered into it.
      if (fallbackPh && fallbackPh.parentElement) return fallbackPh;
      // 真机 2026-10-14 00:30：commander 派单后，它的 seg 气泡会被历史回放/轮询
      // 重建摘掉（`_finalizeActorPlaceholder` 遇到同签名已渲染消息会 remove 占位），
      // 于是 fallback 脱树 → 收尾综合的 process 事件再次被丢（30 条）。
      // 带内容的事件不能丢：落到下面的常规路径，按该 actor 的活占位/兜底重建一条
      // 真实气泡来承载它的过程（空事件流仍由上面的 return null 拦住，mint 不出
      // 空气泡来闪）。这是「空泡防闪」与「过程不可丢」的分界：有没有内容。
      if (!opts.contentBearing) return null;
    }
  }

  // Wake→task→exec 两级系统的 turn_id 会中途更换（cogseed-task-* →
  // cogseed-exec-*）。同一 actor 的连续事件必须落在同一条气泡上
  // （「一个回合一条消息」纪律）：任何未 finalized 的该 actor 活占位
  // 直接收编——迁移 map key、改写 dataset.turnId，绝不新建第二条。
  // 不收编的话，占位会按 turn_id 拆成两条并存（旧的带过程信息、新的
  // 纯三点），即外接智能体回复时的「多余图标」。tid 为空的调用
  // （state_changed in_flight 旧格式）同样先收编，否则会去领养
  // controller 的初始隐藏占位、造成同 actor 双气泡闪现。
  // 注意 key 归属：带 tid 的 key 是 `cid:turn:tid`（不含 actor），只能
  // 按 dataset.fromActor 判定占位归属。
  for (const [liveK, live] of Array.from(_groupPlaceholders.entries())) {
    if (!liveK.startsWith(`${cid}:`)) continue;
    // Never revive another conversation's placeholder into the currently
    // displayed history — the node must wait until its own conversation is
    // opened again (the history reload of that conversation re-attaches it).
    if (typeof currentCid !== 'undefined' && cid !== currentCid) continue;
    if (!live || live.dataset.finalized === '1') continue;
    if (live.dataset.fromActor !== actorId) continue;
    if (!live.parentElement) {
      // 视图切走时脱独的占位（map 里还在、DOM 里没了）：复活并挂回容器，
      // 而不是跳过它去新建——sendStream/observer 的事件 closure 仍指向
      // 该节点，复活它才能保住「一个 actor 一条气泡」。否则切回后
      // runtime 恢复与历史加载赛跑：先到者新建第二条、后到者把旧节点
      // 挂回来，同屏出现两条（旧的带过程信息、新的纯三点）。
      const container = document.getElementById('chat-history');
      if (!container) continue;
      const emptyEl = container.querySelector('.empty');
      if (emptyEl) emptyEl.remove();
      _appendBeforeSpacer(container, live);
      // The activity timer self-cleans on detach; re-arm it so the elapsed
      // clock keeps ticking after revival instead of freezing at the
      // detach snapshot.
      _streamingEnsureActivityTimer(live);
    }
    _groupPlaceholders.delete(liveK);
    if (tid) live.dataset.turnId = tid;
    _stampPlaceholderTriggerMsg(live, sourceMsgId);
    _seedPlaceholderActivityStart(live, startedAtMs);
    _setPlaceholderActor(live, actorId, { cid, allowFallback });
    _groupPlaceholders.set(k, live);
    return live;
  }

  if (tid) {
    const legacyK = _phKey(cid, actorId);
    const legacyPh = _groupPlaceholders.get(legacyK);
    if (legacyPh && legacyPh.parentElement && legacyPh.dataset.finalized !== '1'
        && (!legacyPh.dataset.turnId || legacyPh.dataset.turnId === tid)) {
      _groupPlaceholders.delete(legacyK);
      legacyPh.dataset.turnId = tid;
      _stampPlaceholderTriggerMsg(legacyPh, sourceMsgId);
      _seedPlaceholderActivityStart(legacyPh, startedAtMs);
      _setPlaceholderActor(legacyPh, actorId, { cid, allowFallback });
      _groupPlaceholders.set(k, legacyPh);
      return legacyPh;
    }
  }

  // Adopt the controller's initial placeholder for the first actor seen,
  // so we don't waste it on an empty bubble when only one actor runs.
  // Skip adoption if `fallbackPh` was already finalized in a prior turn —
  // otherwise commander's second turn (the post-agent summary) would
  // re-adopt commander's turn-1 bubble and overwrite its content with
  // turn-2 deltas. The `finalized` flag is stamped by
  // `_consumeActorPlaceholder` when a turn ends; once set, the bubble is
  // a finished history record and must not be reused as a streaming target.
  if (fallbackPh && fallbackPh.parentElement
      && fallbackPh.dataset.finalized !== '1'
      && (!fallbackPh.dataset.fromActor || fallbackPh.dataset.fromActor === actorId)
      && (!fallbackPh.dataset.turnId || !tid || fallbackPh.dataset.turnId === tid)) {
    if (tid) fallbackPh.dataset.turnId = tid;
    _stampPlaceholderTriggerMsg(fallbackPh, sourceMsgId);
    _seedPlaceholderActivityStart(fallbackPh, startedAtMs);
    _setPlaceholderActor(fallbackPh, actorId, { cid, allowFallback });
    _groupPlaceholders.set(k, fallbackPh);
    return fallbackPh;
  }
  const container = document.getElementById('chat-history');
  if (!container) return null;
  ph = _createStreamingAssistantMessage(container, { hiddenUntilActor: true, triggerMsgId: sourceMsgId });
  if (tid) ph.dataset.turnId = tid;
  _seedPlaceholderActivityStart(ph, startedAtMs);
  _setPlaceholderActor(ph, actorId, { cid, allowFallback });
  _groupPlaceholders.set(k, ph);
  if (actorId && actorId !== 'commander' && !_knownGroupActorLabel(cid, actorId)) {
    _refreshGroupMembers(cid).then(() => _refreshActorPlaceholders(cid, actorId)).catch(() => {});
  }
  return ph;
}

function _consumeActorPlaceholder(cid, actorId, turnId, opts = {}) {
  const tid = _normaliseTurnId(turnId);
  const allowActorFallback = opts.allowActorFallback !== false;
  const k = _phKey(cid, actorId, tid);
  let ph = _groupPlaceholders.get(k);
  _groupPlaceholders.delete(k);
  if (!ph && tid && allowActorFallback) {
    const legacyK = _phKey(cid, actorId);
    const legacyPh = _groupPlaceholders.get(legacyK);
    if (legacyPh && legacyPh.parentElement && legacyPh.dataset.finalized !== '1'
        && !legacyPh.dataset.turnId) {
      ph = legacyPh;
      _groupPlaceholders.delete(legacyK);
    }
  }
  if (!ph && allowActorFallback) {
    // Segment/final events should carry the same turn id that seeded the live
    // placeholder, but reconnect/runtime recovery paths can leave the DOM with
    // only actor identity. Do not strand a same-actor live bubble in "writing"
    // state just because the exact key missed.
    for (const [key, val] of Array.from(_groupPlaceholders.entries())) {
      if (!key.startsWith(`${cid}:`)) continue;
      if (String(val?.dataset?.fromActor || '') !== String(actorId)) continue;
      if (val?.dataset?.finalized === '1') continue;
      if (val && val.parentElement) {
        ph = val;
        _groupPlaceholders.delete(key);
        break;
      }
      _groupPlaceholders.delete(key);
    }
  }
  // Mark the consumed bubble as finalized so a later `_ensureActorPlaceholder`
  // (e.g. commander's second turn after an agent reports back) doesn't
  // re-adopt this same DOM node as a fresh streaming target — otherwise
  // turn-2 deltas would overwrite turn-1's persisted content.
  if (ph) ph.dataset.finalized = '1';
  return ph || null;
}

// Polling/history reconciliation has no terminal bus-event envelope to prove
// which live placeholder a persisted row belongs to. Only claim the exact
// actor execution recorded on the message itself. General actor-only fallback
// is intentionally forbidden: an old interruption status can share a sender
// with a newly resumed agent turn. The sole legacy exception is a real
// boot-recovery interruption claiming an actor-only placeholder that itself has
// no turn id; it cannot collide with a process-driven, turn-keyed live bubble.
function _consumePlaceholderForHistoryRecord(cid, gm) {
  const actorId = String(gm?.from || gm?._from || '');
  const turnId = _normaliseTurnId(gm?.turn_id || gm?.turnId || gm?._turn_id);
  if (!actorId) return null;
  const systemKind = _groupMessageSystemKind(gm);
  if (systemKind === 'reply_interrupted') {
    if (turnId) {
      return _consumeActorPlaceholder(cid, actorId, turnId, { allowActorFallback: false });
    }
    // Old state.json files persisted only `in_flight`, so a genuine boot
    // recovery placeholder has the actor-only key and no turn id. Claim only
    // that exact legacy placeholder. A newly resumed/process-driven turn is
    // keyed by turn id and must never be finalized by this uncorrelated row.
    const legacy = _groupPlaceholders.get(_phKey(cid, actorId));
    if (!legacy?.parentElement || legacy.dataset.finalized === '1'
        || _normaliseTurnId(legacy.dataset.turnId)) return null;
    return _consumeActorPlaceholder(cid, actorId, undefined, { allowActorFallback: false });
  }
  if (systemKind || !turnId) return null;
  return _consumeActorPlaceholder(cid, actorId, turnId, { allowActorFallback: false });
}

function _shouldDeferInterruptedHistoryRecord(cid, gm) {
  if (_groupMessageSystemKind(gm) !== 'reply_interrupted') return false;
  const actorId = String(gm?.from || gm?._from || '');
  if (!actorId) return false;
  for (const [key, ph] of _groupPlaceholders.entries()) {
    if (!key.startsWith(`${cid}:`)) continue;
    if (String(ph?.dataset?.fromActor || '') !== actorId) continue;
    if (ph?.dataset?.finalized === '1') continue;
    if (ph?.parentElement) return true;
  }
  return false;
}

// Streaming placeholders do not pass through appendChatMessage's complete
// HTML renderer. Build the same evidence block once the authoritative message
// arrives so host-owned save receipts are visible immediately and on reload.
function _mountFinalEvidenceBlock(ph, gm) {
  const bubble = ph?.querySelector('.chat-bubble');
  if (!bubble || bubble.querySelector('.chat-cognition-save-receipts')) return;
  const referencesHtml = Array.isArray(gm.references) && gm.references.length
    ? _renderMessageReferencesHtml(gm.references)
    : '';
  const cognitionHtml = _renderCognitionSaveReceiptsHtml(gm.cognition_save_receipts);
  if (!referencesHtml && !cognitionHtml) return;
  const referenceCount = Array.isArray(gm.references) ? gm.references.length : 0;
  const cognitionCount = Array.isArray(gm.cognition_save_receipts) ? gm.cognition_save_receipts.length : 0;
  const template = document.createElement('template');
  template.innerHTML = _compactResultBlockHtml({
    label: t('chat.result_block.evidence'),
    icon: 'link',
    count: referenceCount + cognitionCount,
    open: true,
    bodyHtml: `${referencesHtml}${cognitionHtml}`,
  });
  const block = template.content.firstElementChild;
  if (!block) return;
  const finalEl = bubble.querySelector('[data-role="final"]');
  bubble.insertBefore(block, finalEl && finalEl.parentElement === bubble ? finalEl : bubble.firstChild);
  if (typeof window.hydrateUiIcons === 'function') window.hydrateUiIcons(block);
}

// Streaming placeholders bypass appendChatMessage(), so the authoritative
// final GroupMessage must mount its recall receipt here as well. Without this
// step recall_citations are persisted correctly but remain invisible until a
// history reload rebuilds the whole bubble.
function _mountFinalRecallMemoryCard(ph, gm, cid) {
  const bubble = ph?.querySelector('.chat-bubble');
  if (!bubble) return;

  let host = bubble.querySelector('.chat-recall-citations');
  const citationsHtml = _renderRecallCitationsHtml(gm.recall_citations, gm.recall_fallback);
  if (!host && citationsHtml) {
    const template = document.createElement('template');
    template.innerHTML = citationsHtml;
    host = template.content.firstElementChild;
    if (host) bubble.appendChild(host);
  }
  if (!host) return;

  _hydrateRecallCitations(ph, cid, gm.id);

  const explicitProjectionReceipt = _projectionReceiptForMessage(gm);
  const container = document.getElementById('chat-history');
  const coalescedProjectionMatch = explicitProjectionReceipt
    ? null
    : _findProjectionSidecar(container, gm);
  const projectionCard = explicitProjectionReceipt
    || gm.recall_projection_card
    || (coalescedProjectionMatch
      ? { projectionId: coalescedProjectionMatch.projectionId, authorization: 'model_selected' }
      : null);

  if (coalescedProjectionMatch?.sidecar) {
    coalescedProjectionMatch.sidecar.hidden = true;
    coalescedProjectionMatch.sidecar.classList.add('is-coalesced');
  }
  if (!projectionCard?.projectionId || typeof window.mountRecallProjectionCard !== 'function') return;
  if (gm.recall_projection_card) host.dataset.recallProjectionTransport = 'sidecar';
  window.mountRecallProjectionCard(host, projectionCard, {
    cid,
    onlyModelSelected: true,
    citations: Array.isArray(gm.recall_citations) ? gm.recall_citations : [],
    fallback: gm.recall_fallback,
  });
}

// Transform a streaming placeholder bubble into its finalized form:
// freeze the process rail (keep visible + collapsed by default),
// render markdown into [data-role="final"], append produced-files chip /
// form widget / created-agent chip / submission-tag stripping for user
// messages — everything appendChatMessage would have done. Pre-existing
// stream content (live deltas) is replaced with the canonical text from
// the GroupMessage so the bubble matches the persisted record.
function _finalizeActorPlaceholder(ph, gm, cid, archive) {
  if (!ph || !gm) return;
  if (gm.id) {
    const container = document.getElementById('chat-history');
    const existing = container?.querySelector(`.chat-message[data-msg-id="${CSS.escape(String(gm.id))}"]`);
    if (existing && existing !== ph) {
      _syncRenderedGroupMessageIdentity(existing, gm);
      ph.remove();
      return;
    }
  }
  const container = document.getElementById('chat-history');
  const existingBySig = _findRenderedGroupMessage(container, gm, ph);
  if (existingBySig) {
    if (gm.id && !existingBySig.dataset.msgId) {
      existingBySig.remove();
    } else {
      _syncRenderedGroupMessageIdentity(existingBySig, gm);
      ph.remove();
      return;
    }
  }
  ph.dataset.fromActor = String(gm.from || '');
  ph.dataset.msgId = String(gm.id || '');
  if (gm.failure_kind) ph.dataset.failureKind = String(gm.failure_kind);
  if (gm.failure_code) ph.dataset.failureCode = String(gm.failure_code);
  _stampRenderedGroupMessage(ph, gm);

  // Update the header timestamp to the message's actual ts (placeholder
  // showed the moment we started waiting; persisted msg has the real time).
  const timeEl = ph.querySelector('.chat-msg-time');
  if (timeEl && gm.ts) timeEl.textContent = formatTime(gm.ts);
  // Keep the live placeholder's DOM position. In long plan runs, users read
  // the conversation in execution-start order; moving the finalized bubble to
  // `gm.ts` completion order makes parallel / resumed steps appear to shuffle.
  // History reload still sorts persisted messages by timestamp, but the live
  // stream should not jump while the user is watching it.
  // Also fill the from chip in case state_changed never set it.
  _setPlaceholderActor(ph, gm.from, { cid, force: true, allowFallback: true });

  // Plan-announcement label (commander first plan_set).
  if (gm.plan_announcement) {
    const bubble = ph.querySelector('.chat-bubble');
    if (bubble && !bubble.querySelector('.chat-plan-announce')) {
      const lbl = document.createElement('div');
      lbl.className = 'chat-plan-announce';
      lbl.innerHTML = `${_uiIconHtml('clipboard-list', 'ui-icon chat-plan-announce-icon')}<span>${escapeHtml(t('chat.plan_announce'))}</span>`;
      bubble.insertBefore(lbl, bubble.firstChild);
    }
  }

  // Final markdown body: reuses the legacy helper which preserves the
  // .stream-process rail (collapsed if non-empty, hidden if empty) so
  // tool calls stay scannable after the reply lands.
  ph.dataset.terminalStatus = gm.terminal_status || (gm.failure_kind ? 'failed' : 'completed');
  const text = String(gm.text || '');
  const failedAssistant = _isFailedAssistantContent(text, gm);
  _streamingSetFinal(ph, text, { archive: archive && !failedAssistant });
  _mountFinalEvidenceBlock(ph, gm);
  _mountFinalRecallMemoryCard(ph, gm, cid);
  if (failedAssistant) {
    _attachFailedAssistantActions(ph, () => _messageTextForActions(ph, text));
    _handleModelOutputErrorForUi(cid, ph, _failedAssistantErrorText(ph) || text, {
      stage: 'actor_final',
      error_type: 'model_output',
      failure_kind: String(gm.failure_kind || ''),
    });
  }

  // Lazily allocate the below-bubble actions row (post-stream placeholders
  // didn't get one at creation time; appendChatMessage history bubbles do).
  let actionsRow = ph.querySelector('[data-role="msg-actions"]');
  if (!actionsRow) {
    actionsRow = document.createElement('div');
    actionsRow.className = 'chat-msg-actions';
    actionsRow.dataset.role = 'msg-actions';
    ph.appendChild(actionsRow);
  }

  // Token 用量信息条（悬停显示）：落盘 gm 带 metrics（Task 4/5）才渲染；
  // `ph._msgMetrics` 同步给会话级统计行（Task 8）读取。
  ph._msgMetrics = gm.metrics || null;
  ph._msgExecMeta = gm.exec_meta || null;
  _mountMsgMeta(ph, gm.metrics);

  // Created-agent chips (commander quick-create / quick-edit) — same actions row.
  const gmCreated = _normalizeCreatedAgents(gm);
  if (gmCreated) {
    for (const payload of gmCreated) _mountCreatedAgentChip(ph, payload);
  }
  // Created-skill chip (commander skill create / edit).
  const gmSkills = _normalizeCreatedSkills(gm);
  if (gmSkills) {
    for (const payload of gmSkills) _mountCreatedSkillChip(ph, payload);
  }

  // 空间构建师 space-draft 块 → 实时流式 finalize 也渲染「空间配置草稿」卡。
  // 之前只在历史重载 appendChatMessage 里渲染 → 对话中看不到、切页回来才显示。
  const bubble = ph.querySelector('.chat-bubble');
  const spaceDraftCard = bubble && !bubble.querySelector('.space-draft-card') ? _extractSpaceDraft(text) : null;
  if (bubble && spaceDraftCard && !bubble.querySelector('.space-draft-card')) {
    const host = document.createElement('div');
    host.innerHTML = _renderSpaceDraftButtonHtml(spaceDraftCard);
    const cardNode = host.firstElementChild;
    if (cardNode) bubble.appendChild(cardNode);
  }

  // Form widget (agent → user input form).
  if (gm.form && typeof window.renderChatInputForm === 'function') {
    const bubble = ph.querySelector('.chat-bubble');
    if (bubble && !bubble.querySelector('.chat-input-form')) {
      const host = document.createElement('div');
      bubble.appendChild(host);
      const formMessage = {
        role: 'assistant',
        form: gm.form,
        _msg_id: gm.id,
        // The realtime group mount must keep the exact host run/learning
        // metadata; dropping it would make a constrained Run look clean.
        ...(gm.run_id?{run_id:gm.run_id}:{}),
        ...(gm.task_learning_deny_refs!==undefined?{task_learning_deny_refs:gm.task_learning_deny_refs}:{}),
        ...(gm.task_learning_unresolved?{task_learning_unresolved:true}:{}),
      };
      _mountChatInputForm(host, ph, formMessage, { cid });
    }
  }

  if (Array.isArray(gm.marketplace_requests) && gm.marketplace_requests.length) {
    const bubble = ph.querySelector('.chat-bubble');
    if (bubble) {
      const reqMessage = {
        role: 'assistant',
        marketplace_requests: gm.marketplace_requests,
        _msg_id: gm.id,
      };
      _mountMarketplaceInstallRequests(bubble, ph, reqMessage, { cid });
    }
  }


  if (gm.kstar_review_card) {
    const bubble = ph.querySelector('.chat-bubble');
    if (bubble) _mountKstarResultReviewCard(bubble, gm.kstar_review_card);
  }


  // Interactive web-app artifacts (chat-app:// iframe). Idempotent — skips
  // ids already mounted in this bubble.
  if (Array.isArray(gm.artifacts) && gm.artifacts.length && typeof window.mountMessageArtifacts === 'function') {
    const bubble = ph.querySelector('.chat-bubble');
    if (bubble) window.mountMessageArtifacts(bubble, gm.artifacts, cid);
  }
  if (Array.isArray(gm.produced) && gm.produced.length) {
    _mountMessageProducedFooter(ph, gm.produced, {
      status: _producedStatusFromReviewStatus(gm.kstar_review?.status),
      results: gm.produced_results,
    });
  }
  _scheduleConversationInfoFileRefresh(cid);
}

// Msg ids recently rendered through a live bus stream (in-app send / open
// conversation observer). The `conversations:updated` desktop push consults
// this to avoid double-rendering messages the renderer already appended.
const _recentLiveBusMsgIds = new Set();
const _recentLiveBusMsgOrder = [];
function _rememberLiveBusMsgId(id) {
  if (!id || _recentLiveBusMsgIds.has(id)) return;
  _recentLiveBusMsgIds.add(id);
  _recentLiveBusMsgOrder.push(id);
  while (_recentLiveBusMsgOrder.length > 200) _recentLiveBusMsgIds.delete(_recentLiveBusMsgOrder.shift());
}
window.__cogseedLiveBusTracker = { has: (id) => _recentLiveBusMsgIds.has(id) };

// Group-chat bus event router. Each event is one of:
//   { type: 'message', cid, msg: GroupMessage, turn_id? }
//   { type: 'process', cid, actor, turn_id?, data: { type, text?, event? } }
//   { type: 'agent_run_result', cid, actor, actor_type, turn_id?, data }
//   { type: 'artifact_created', cid, actor, turn_id?, artifact: { id, title, agent_id } }
//   { type: 'state_changed', cid, state: { status, in_flight }, active_turns? }
//   { type: 'member_joined', cid, actor }
//   { type: 'aborted', cid }
function _handleGroupBusEvent(cid, streamingMsg, evData, { archive = false, runtimeConfirmed = false, slowSwitchScope } = {}) {
  if (!_slowSwitchEventScopeCurrent(slowSwitchScope)) return;
  if (!evData || typeof evData !== 'object') return;
  if (evData.type === 'process' && _hasRenderedTerminalTurn(cid, _eventTurnId(evData))) return;
  if (evData.type === 'message' && evData.msg) _rememberLiveBusMsgId(evData.msg.id);
  if (evData.type === 'agent_run_result') {
    if (window.ConversationInfo && typeof window.ConversationInfo.refreshAgentActivity === 'function') {
      void window.ConversationInfo.refreshAgentActivity(cid);
    }
    return;
  }
  if (evData.type === 'wake_request' && evData.request) {
    const host = _wakeRequestHost(cid, { create: String(evData.request.status || 'pending') === 'pending' });
    if (host) _mountWakeRequestCards(host, { wake_requests: [evData.request] }, { cid });
    return;
  }
  if (
    evData.type === 'process'
    || evData.type === 'artifact_created'
    || (evData.type === 'message' && evData.msg && evData.msg.from !== 'user')
  ) {
    _lastGroupWorkEventAt.set(cid, Date.now());
  }
  // Bump the conv to the top of the sidebar list whenever a user-visible
  // message lands — applies to both currently-viewed and background convs,
  // so the sidebar stays ordered by last activity in real time. Skip
  // internal commander→agent dispatch records (they're not visible in the
  // user's view; visible end-of-turn replies will bump shortly after).
  if (evData.type === 'message' && evData.msg && !evData.msg.dispatch) {
    _bumpConvToTop(cid);
    // 文件快照刷新统一走防抖（_scheduleConversationInfoFileRefresh）：
    // 流式期间每个 message 事件都即时触发 conversations.files.list 会在
    // 主进程叠加整树遍历（每次消息 → 一次全量快照），还会反复闪加载态。
    // 180ms 合并一次 + silent 刷新，数据到达延迟不可感知，行为不变。
    _scheduleConversationInfoFileRefresh(cid);
    // Mark commander as "in chat" the moment it speaks here, so the chat
    // header adds the commander avatar without waiting for the next
    // `listConversations` to re-derive it from <cid>.jsonl.
    if (evData.msg.from === 'commander' && Array.isArray(conversations)) {
      const conv = conversations.find((x) => x && x.conversation_id === cid);
      if (conv && !conv.commander_in_chat) {
        conv.commander_in_chat = true;
        // 同上：侧栏行徽标已空化，统一走 _updateConvSidebarBadge。
        _updateConvSidebarBadge(cid);
        if (cid === currentCid) {
          try { _refreshChatHeader(); } catch (_) { /* not yet bound */ }
        }
      }
    }
    // Global cache refresh — must happen BEFORE the cross-cid early-return
    // below, since the agents/skills tabs are global UI surfaces. Without
    // this hop, creating a skill / agent from a background conv leaves
    // `_agentsCache` / `_skillsCache` stale: the tab still shows the old
    // list until manual refresh. The per-bubble chip mount path also calls
    // these (via `_mountCreatedAgentChip` / `_mountCreatedSkillChip`),
    // but only for the conv the user is currently viewing — this branch
    // is the catch-all so background-conv creates still propagate.
    if (_normalizeCreatedAgents(evData.msg)) { try { loadAgents?.(true); } catch (_) {} }
    if (_normalizeCreatedSkills(evData.msg) && typeof loadSkills === 'function') {
      try { loadSkills(true); } catch (_) {}
    }
  }
  if (!runtimeConfirmed && (evData.type === 'state_changed' || evData.type === 'aborted')) {
    const st = evData.state || {};
    const snapshot = {
      ...st,
      ...(st.status === 'running' ? { processing: true } : {}),
      ...(Array.isArray(evData.active_turns) ? { active_turns: evData.active_turns } : {}),
    };
    if (evData.type === 'aborted' || !_conversationRuntimeIsActive(snapshot)) {
      return _reconcileBusTerminalRuntime(cid, () => {
        _handleGroupBusEvent(cid, streamingMsg, evData, { archive, runtimeConfirmed: true, slowSwitchScope });
      }, slowSwitchScope);
    }
    _applyConversationRuntimeSnapshot(cid, snapshot, slowSwitchScope);
  }
  // Cross-cid leakage guard: per-cid controllers stay alive when the user
  // navigates away mid-stream (a legit pattern — let the conv finish in
  // the background, sidebar badge tracks completion). But all cids share
  // the SAME `chat-history` DOM, and `_createStreamingAssistantMessage`
  // appends fresh placeholder bubbles to whatever element
  // `getElementById('chat-history')` returns — i.e. the currently-viewed
  // conv. Without this guard, switching from cid A (still streaming) to
  // cid B causes A's process / state_changed events to mint NEW bubbles
  // inside B's view, so users see "two streams running simultaneously".
  // Persistence isn't affected (jsonl is written by the bus regardless),
  // and on switch-back `loadConversationHistory` rebuilds the cid's view
  // from disk — so dropping live UI updates here is safe.
  if (cid !== currentCid) {
    if (evData.type !== 'state_changed' && evData.type !== 'aborted') _bufferBackgroundGroupEvent(cid, evData, slowSwitchScope);
    return;
  }
  if (evData.type !== 'process' && _rememberGroupEventIfDuplicate(cid, evData)) return;
  if (evData.type === 'message') {
    const gm = evData.msg;
    if (!gm) return;
    const turnId = _eventTurnId(evData) || _eventTurnId(gm);
    const text = String(gm.text || gm.content || '');
    const gatewayFailed = _isP3394GatewayErrorText(text);
    // The explicit legacy gateway receipt remains proof even before directory
    // hydration or after the CLI directory hides a historical actor id.
    if (turnId && gm.from && gm.from !== 'user' && gm.from !== 'commander'
        && (gatewayFailed || _isExternalGroupActor(gm.from))) {
      const failed = gatewayFailed || gm.terminal_status === 'failed'
        || (!gm.terminal_status && !!gm.failure_kind);
      if (evData.turn_end || failed) {
        const current = _clearSlowSwitch(cid, gm.from, turnId, { terminal: true, slowSwitchScope });
        if (failed && current) void _showSlowSwitchCard(cid, gm.from, turnId,
          _knownGroupActorLabel(cid, gm.from) || gm.from, { slowSwitchScope, reason: 'failed', detail: text, failureMsgId: gm.id, runId: gm.run_id, sourceMsgId: evData.source_msg_id });
      }
    }
    // Host-internal KStar review replies (self-evolution signal) are never
    // rendered as bubbles. Consume the actor placeholder so the turn still
    // settles cleanly, then skip the visible message entirely.
    if (_groupMessageSystemKind(gm) === 'kstar_review') {
      const ph = _consumeActorPlaceholder(cid, gm.from, _eventTurnId(evData));
      if (ph && ph.parentElement) {
        _finalizeActorPlaceholder(ph, gm, cid, archive);
      }
      if (evData.turn_end) _evaluateAutoRecipient(cid);
      return;
    }
    // The user's own send is already rendered optimistically by the input
    // handler. Still stamp it with the persisted message id once the bus echoes
    // the write, so history reconciliation can prove the DOM matches jsonl
    // instead of forcing a late reload.
    if (gm.from === 'user') {
      _renderOrClaimPersistedUserMessage(cid, gm);
      return;
    }
    // Internal plan-step dispatch (commander → agent) — agent slice gets
    // it for context, user view ignores. See loadConversationHistory's
    // matching filter for refresh consistency.
    if (gm.dispatch) return;
    // `turn_end: true` ONLY when this message is the actor's own end-of-turn
    // reply (bus marks it via runTurn). Tool-emitted side-effect messages
    // (plan_set's plan announcement, plan_executor's commander → agent
    // dispatch) come WITHOUT this flag — they're "the actor said this
    // mid-turn", not "the actor is done." Consuming the streaming
    // placeholder for mid-turn messages causes a stuck-bubble bug:
    // post-tool process events recreate a new placeholder that nothing
    // ends up consuming when the actor's actual turn finishes silent.
    const isTurnEnd = !!evData.turn_end;
    // A commander reasoning segment (a turn split at a visible-dispatch
    // boundary) carries `seg` with turn_end:false. Like a turn-end message it
    // must CONSUME + finalize the live placeholder rather than append a
    // duplicate bubble alongside it: that finalizes the pre-dispatch reasoning
    // as its own bubble, and the next commander delta opens a fresh placeholder
    // BELOW the dispatched agent, so the post-handback synthesis reads as a new
    // bubble in the loop.
    const isCommanderSegment = !isTurnEnd
      && gm.seg !== undefined && String(gm.from || '') === 'commander';
    if (isTurnEnd || isCommanderSegment) {
      // Finalize THIS actor's placeholder in place — preserves the process
      // rail (tool calls, progress lines) accumulated during the turn so
      // it stays readable after the reply settles. If we don't have a
      // placeholder (history-replay race, or message arrived before any
      // state_changed), fall back to a fresh appendChatMessage.
      const ph = _consumeActorPlaceholder(cid, gm.from, _eventTurnId(evData));
      if (ph && ph.parentElement) {
        _finalizeActorPlaceholder(ph, gm, cid, archive);
      } else {
        let bubble = null;
        try {
          const legacy = _groupMsgToLegacy(gm);
          bubble = appendChatMessage(legacy, true, { cid, archive });
        } catch (err) {
          _convLog.warn('live fallback render failed, skipping', { cid, msg_id: gm && gm._msg_id, error: err && err.message });
        }
        if (bubble) bubble.dataset.fromActor = String(gm.from || '');
        // Cache-refresh parity with `_mountCreatedAgentChip`: the placeholder
        // path goes through it (which calls loadAgents/loadSkills(true)),
        // but this fallback runs appendChatMessage directly which only
        // paints the chip — without this hop, fast turns that emit zero
        // process events leave _agentsCache / _skillsCache stale, so the
        // newly-created agent is missing from the agents tab and the @
        // picker until a manual refresh.
        if (_normalizeCreatedAgents(gm)) { try { loadAgents?.(true); } catch (_) {} }
        if (_normalizeCreatedSkills(gm) && typeof loadSkills === 'function') {
          try { loadSkills(true); } catch (_) {}
        }
      }
      if (isTurnEnd) {
        _evaluateAutoRecipient(cid);
        // CLI agent 本轮失败（runtime/dependency，如 Codex 本地代理没开）→ 自动
        // 换下一个可用 CLI，避免用户卡在「XX 未能完成任务」。
        if (gm.failure_kind === 'runtime' || gm.failure_kind === 'dependency') {
          void _maybeAutoSwitchCliOnFailure(cid, {
            failureKind: gm.failure_kind,
            failureCode: gm.failure_code || '',
            aborted: false,
          });
        }
          }
    } else {
      // Mid-turn side-effect message (plan announcement etc., no `seg`) —
      // append a new bubble alongside, leave the streaming placeholder alive
      // for the rest of the actor's turn.
      let bubble = null;
      try {
        const legacy = _groupMsgToLegacy(gm);
        bubble = appendChatMessage(legacy, true, { cid, archive });
      } catch (err) {
        _convLog.warn('mid-turn side-effect render failed, skipping', { cid, msg_id: gm && gm._msg_id, error: err && err.message });
      }
      if (bubble) bubble.dataset.fromActor = String(gm.from || '');
    }
    // (Removed pre-seed-recipient-placeholder logic.) Earlier I pre-created
    // placeholders for each `gm.to` agent on commander's dispatch message,
    // hoping to pin bubble order to dispatch sequence. But that interleaves
    // dispatch bubbles with placeholders in the DOM (`A_dispatch, A_ph,
    // B_dispatch, B_ph, ...`) — exactly the "messy realtime order" the user
    // complained about.
    //
    // Bus naturally serializes top-level turns (one per-conversation runtime
    // inbox; sync queue.push + wake → microtask), and `markInFlight` is
    // mutex-guarded. So
    // `state_changed` events arrive at renderer in dispatch order. The
    // `state_changed` handler creates each agent's placeholder at the end
    // of `chat-history` in turn, AFTER all dispatch bubbles. Final layout:
    // `[A_dispatch, B_dispatch, C_dispatch, A_ph, B_ph, C_ph]` — matches
    // the post-refresh / jsonl order.
  } else if (evData.type === 'process') {
    const actor = String(evData.actor || '');
    const turnId = _eventTurnId(evData);
    const data = evData.data || {};
    if (!actor) return;
    if (actor !== 'commander') _removeEmptyActorPlaceholder(cid, 'commander');
    // A renderer can attach after the actor's initial `state_changed(running)`
    // event has already passed (refresh, tab switch, scheduled/remote run).
    // Process events are proof that work is still active, so recover the
    // composer state here instead of leaving the button in blue "send" mode
    // while a live placeholder is visibly thinking.
    if (!isGroupConversationBusy(cid)) {
      setGroupConversationBusy(cid, true);
      _updateConvSidebarBadge(cid, true);
      startPolling(cid);
      if (cid === currentCid) _updateConvSendUI(cid);
    }
    const target = _ensureActorPlaceholder(cid, actor, streamingMsg, turnId, undefined, undefined,
      { contentBearing: true });
    if (!target) {
      _convLog.warn('group process target missing', {
        cid,
        actor,
        kind: data.type || '',
      });
      return;
    }
    if (_rememberGroupEventIfDuplicate(cid, evData)) return;
    // Diagnostic — count how many deltas reach the renderer per actor.
    // If this number is much smaller than the bus emit count from the
    // turn-end log, the bottleneck is upstream (IPC batching). If it's
    // similar, the bottleneck is in the rAF flush / markdown render.
    if (typeof window !== 'undefined') {
      window._convDeltaCount = window._convDeltaCount || {};
      if (data.type === 'delta') {
        window._convDeltaCount[actor] = (window._convDeltaCount[actor] || 0) + 1;
      }
    }
    try {
      if (data.type === 'delta' && typeof data.text === 'string') {
        // 首条输出已到达 → 取消该外接智能体的「慢响应」检测。
        _clearSlowSwitch(cid, actor, turnId, { slowSwitchScope });
        // conv-core：chat-stream 时间线接管正文渲染（文字段与工具行真实
        // 交错），回合收尾由面板把全文交回本管道（_streamingAppendFinalDelta）。
        const _csTimelineOwns = typeof window.chatStreamHasPanel === 'function'
          && window.chatStreamHasPanel(cid);
        if (!_csTimelineOwns) {
          _streamingAppendFinalDelta(target, data.text);
        }
        _streamingUpdateActivity(target, t('chat.activity_writing'));
      } else if (data.type === 'progress' && data.text) {
        // 外接智能体有 process 活动但尚无首条输出 → 开始慢检测（阈值见
        // _EXT_SLOW_SWITCH_MS）；有实际文本输出后由 delta 分支取消。
        _armSlowSwitch(cid, actor, turnId, _knownGroupActorLabel(cid, actor) || actor, slowSwitchScope);
        const evt = data.event && data.event.stream ? data.event : null;
        if (evt) _setProcessSummaryRuntimeFromEvent(target, evt);
        // conv-core：chat-stream 过程面板接管该会话的过程显示后，老 rail
        // 不再重复画行（面板卡片是唯一过程 UI；activity/慢检测逻辑保留）。
        const _chatPanelOwns = typeof window.chatStreamHasPanel === 'function'
          && window.chatStreamHasPanel(cid);
        if (!_chatPanelOwns) {
          const line = evt ? (_formatEventLine(evt) || String(data.text)) : String(data.text);
          _streamingAppendProgress(target, line, evt ? _eventProcessKind(evt, line) : undefined);
        }
        if (evt) _streamingUpdateActivityFromEvent(target, evt);
        else _streamingUpdateActivity(target, t('chat.activity_working'));
      } else if (data.type === 'event') {
        // 事件型 process（工具调用、状态等）同样证明活动但未输出文本。
        _armSlowSwitch(cid, actor, turnId, _knownGroupActorLabel(cid, actor) || actor, slowSwitchScope);
        // Unified execution entry: the turn's actual execution config (model
        // / effort / CLI) rides a dedicated live-only event — show it on the
        // placeholder's header meta instead of the process rail.
        if (data.event && data.event.stream === 'execution') {
          _setPlaceholderExecMeta(target, data.event.data);
          return;
        }
        const evt = data.event || {};
        // 工具入参更正（早启动只带截断 path，真正入参稍后补发）：只更新
        // 动作摘要，不再画一条过程行——同一条工具行已经画过了，重复渲染
        // 会在过程轨迹里出现两行同名工具。
        const _evtCorrection = !!(evt.data && evt.data.correction === true);
        const before = _processLineCount(target);
        const _chatPanelOwnsEvt = typeof window.chatStreamHasPanel === 'function'
          && window.chatStreamHasPanel(cid);
        if (!_chatPanelOwnsEvt && !_evtCorrection) _renderAgentEvent(target, data.event);
        if (!_chatPanelOwnsEvt && !_evtCorrection) {
          const line = evt.stream === 'tool' ? _formatEventLine(evt) : null;
          if (line && _processLineCount(target) <= before) {
            _streamingAppendProgress(target, line, _eventProcessKind(evt, line), _processEventName(evt));
          }
        }
        _streamingUpdateActivityFromEvent(target, evt);
      }
    } catch (err) {
      const evt = data.event || {};
      const fallback = data.type === 'progress'
        ? String(data.text || '')
        : (evt && evt.stream ? _formatEventLine(evt) : '');
      _convLog.warn('group process render failed', {
        cid,
        actor,
        kind: data.type || '',
        stream: evt.stream || '',
        error: String(err && err.message || err),
      });
      if (fallback) {
        try { _streamingAppendProgress(target, fallback, _eventProcessKind(evt, fallback), _processEventName(evt)); } catch (_) {}
      }
    }
  } else if (evData.type === 'artifact_created') {
    const actor = String(evData.actor || evData.artifact?.agent_id || '');
    const turnId = _eventTurnId(evData);
    const artifact = evData.artifact || {};
    if (!actor || !artifact.id) return;
    if (!isGroupConversationBusy(cid)) {
      setGroupConversationBusy(cid, true);
      _updateConvSidebarBadge(cid, true);
      startPolling(cid);
      if (cid === currentCid) _updateConvSendUI(cid);
    }
    const target = _ensureActorPlaceholder(cid, actor, streamingMsg, turnId, undefined, undefined,
      { contentBearing: true });
    const bubble = target?.querySelector?.('.chat-bubble');
    if (bubble && typeof window.mountMessageArtifacts === 'function') {
      window.mountMessageArtifacts(bubble, [artifact], cid);
      _stickBottomFromMsg(target);
    }
  } else if (evData.type === 'state_changed') {
    // Each in_flight actor gets a placeholder so its delta tokens / tool
    // calls render in its own bubble even before its `message` arrives.
    // Adopt the controller's initial placeholder for the first actor.
    const st = evData.state || {};
    const inFlight = Array.isArray(st.in_flight) ? st.in_flight.slice() : [];
    const hasActiveTurnsField = Array.isArray(evData.active_turns);
    const activeTurns = _normaliseActiveTurns(evData.active_turns);
    // Mirror the server floor BEFORE seeding placeholders below: the hand-off
    // guard in `_ensureActorPlaceholder` (skip an empty commander placeholder
    // while the floor points at an agent) reads `_serverFloorByCid`, so it must
    // be current for THIS event or the commander bubble flickers during the
    // handed-off agent's reply.
    _serverFloorByCid.set(cid, typeof st.active_recipient === 'string' ? st.active_recipient : '');
    // 话权一旦交给某个 agent，交出方（commander）的气泡必须**立即终态化**：
    // 它的回合还挂着（R-11 等齐汇报），但此刻它没有在跑——不摘掉 spinner/计时
    // 就变成「两个执行」并行（2026-10-13 需求方截图）。
    const _floorNow = _yieldedFloorActor(st);
    if (_floorNow && typeof window.chatStreamYieldFloor === 'function') {
      try { window.chatStreamYieldFloor(cid, _floorNow); } catch (_) { /* 终态化失败不阻塞状态同步 */ }
    }
    if (hasActiveTurnsField) {
      for (const turn of activeTurns) {
        _ensureActorPlaceholder(cid, turn.actor, streamingMsg, turn.turn_id, turn.msg_id, turn.started_at_ms);
      }
    } else if (inFlight.length) {
      for (const actorId of inFlight) {
        if (!actorId) continue;
        _ensureActorPlaceholder(cid, actorId, streamingMsg);
      }
    }
    // Reconcile against the snapshot. `state` is level-triggered — the relay
    // Server stores it last-write-wins and replays it on every WS reconnect —
    // so an actor that has dropped out of `in_flight` is no longer running.
    // Drop its EMPTY streaming placeholder: an orphan dancing-dots bubble that
    // no `message` / `turn_silent` will ever consume (the stuck "thinking"
    // bubble seen on iOS when a stale running snapshot trails the turn-end one).
    // Same content guard as the `aborted` sweep below — a placeholder that
    // accumulated a process rail / final text is owned by a worker whose
    // turn-end event will finalize it, so leave those alone.
    const _liveKeys = new Set();
    for (const actorId of inFlight) {
      _liveKeys.add(_phKey(cid, actorId));
    }
    for (const turn of activeTurns) {
      _liveKeys.add(_phKey(cid, turn.actor, turn.turn_id));
      _liveKeys.add(_phKey(cid, turn.actor));
    }
    for (const k of Array.from(_groupPlaceholders.keys())) {
      if (!k.startsWith(`${cid}:`)) continue;
      if (_liveKeys.has(k)) continue;
      const ph = _groupPlaceholders.get(k);
      const processBody = ph?.querySelector('[data-role="process"]');
      const hasProcess = !!processBody && processBody.children.length > 0;
      const finalBody = ph?.querySelector('[data-role="final"]');
      const hasFinalText = !!finalBody && (finalBody.textContent || '').trim().length > 0;
      if (hasProcess || hasFinalText) continue;
      _groupPlaceholders.delete(k);
      if (ph && ph.parentElement) ph.remove();
    }
    // Floor already mirrored above (before seeding). Re-point the composer chip.
    _evaluateAutoRecipient(cid);
    if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid, { silent: true });
    _updateConvSidebarBadge(cid, false);
    if (cid === currentCid) _updateConvSendUI(cid);
  } else if (evData.type === 'aborted') {
    _stopRuntimeActorRecovery(cid);
    _refreshTaskSurfacesAfterAbort(cid);
    _scheduleHistoryReconcileAfterStream(cid, { force: true });
    // Only drop EMPTY placeholders here (queued-but-not-yet-running workers
    // whose queue got cleared by bus.abort never fire runTurn → no follow-up
    // message/turn_silent → their dancing-dot placeholder would be orphaned
    // forever without this sweep).
    //
    // Placeholders that already accumulated process content (tool calls,
    // progress lines, deltas) belong to a worker whose `runTurn` IS in
    // flight — its abort path will emit a `message` (persist with process
    // info attached) or `turn_silent` event right after this; let those
    // handlers consume the same DOM node so the user sees a single
    // continuous bubble (process rail rendered during streaming → text body
    // finalized in place) instead of the original "process info disappears,
    // then reappears in a new bubble" jump caused by aggressive removal.
    for (const k of Array.from(_groupPlaceholders.keys())) {
      if (!k.startsWith(`${cid}:`)) continue;
      const ph = _groupPlaceholders.get(k);
      const processBody = ph?.querySelector('[data-role="process"]');
      const hasProcess = !!processBody && processBody.children.length > 0;
      const finalBody = ph?.querySelector('[data-role="final"]');
      const hasFinalText = !!finalBody && (finalBody.textContent || '').trim().length > 0;
      if (hasProcess || hasFinalText) continue; // owned by a running worker — leave for message/turn_silent
      _groupPlaceholders.delete(k);
      if (ph && ph.parentElement) ph.remove();
    }
    _updateConvSidebarBadge(cid, false);
    if (cid === currentCid) _updateConvSendUI(cid);
  } else if (evData.type === 'turn_silent') {
    // The actor's turn ended without producing a persisted message
    // (executor returned outcome=silent). Two sub-cases:
    //   (a) Placeholder accumulated process info (tool calls, progress
    //       lines, deltas) — FREEZE it as a finalized "thinking trail"
    //       bubble. Don't delete: user wants to see what the actor did
    //       during the silent turn (e.g. commander wrote a plan via
    //       plan_set; the process trail shows the tool call + reasoning).
    //   (b) Placeholder is empty (no process events) — DELETE it. Nothing
    //       useful to preserve; an empty zombie bubble is just noise.
    const actorId = String(evData.actor || '');
    if (actorId) {
      const turnId = _eventTurnId(evData);
      if (turnId) _clearSlowSwitch(cid, actorId, turnId, { terminal: true, slowSwitchScope });
      const ph = _consumeActorPlaceholder(cid, actorId, _eventTurnId(evData));
      if (ph) {
        const processBody = ph.querySelector('[data-role="process"]');
        const procLines = processBody ? Array.from(processBody.children) : [];
        const hasProcess = procLines.length > 0;
        // A silent turn that ONLY routed (a delegation call, plus the reads the
        // commander did to decide the routing) carries nothing worth showing:
        // the commander already announced the delegation in its own prose
        // message (a seg bubble), and the delegate's reply follows. Freezing it
        // leaves a redundant, out-of-order process-only bubble (it settles at
        // the silent turn's end — AFTER the delegate has already rendered — so
        // it reads as the commander "speaking again" below the reply). Treat it
        // like an empty turn and drop the bubble. Any real work in the trail
        // (a plan_set, write_file, bash, a non-routing tool) keeps the freeze
        // path. A common trigger is `read_file <agent>/agent.json` before
        // `hand_off_to`, which the old "every line is hand_off_to" check missed.
        const eventNames = procLines.map((el) => (el.dataset && el.dataset.eventName) || '');
        const routingOnly = hasProcess && _isRoutingOnlyEventNames(eventNames);
        // Do not infer terminal-delivery semantics from the tool mix. The main
        // process marks a successful hand_off_to explicitly because prep tools
        // (including failed manage_execution_plan calls) may precede it. In
        // that case the target agent's bubble is already the answer, so even a
        // process-bearing commander placeholder must be removed.
        const terminalHandoff = evData.reason === 'terminal_handoff';
        const discardPlaceholder = hasProcess
          && _shouldDiscardSilentPlaceholder(evData.reason, eventNames);
        if (hasProcess && !discardPlaceholder) {
          // Freeze the bubble: hide thinking dots, leave process rail as
          // a folded "completed thinking" bubble. Empty final body = no main text.
          // `data-frozen-silent="1"` opts this bubble out of the stream-end
          // orphan purge — see `_settleDanglingActorPlaceholders`. Without
          // the opt-out the purge (which uses "no msg-id" as the orphan
          // signal) would sweep this intentional process-only trail too.
          if (typeof _streamingSetFinal === 'function') {
            _streamingSetFinal(ph, '', { archive: false });
          }
          ph.dataset.finalized = '1';
          ph.dataset.frozenSilent = '1';
          _convLog.info('turn_silent received (frozen)', { cid, actor: actorId });
        } else if (ph.parentElement) {
          ph.remove();
          _convLog.info('turn_silent received (removed)', { cid, actor: actorId, routingOnly, terminalHandoff });
        }
      }
    }
  } else if (evData.type === 'member_joined') {
    // Refresh the cache so subsequent bubbles and already-mounted
    // placeholders can render the agent's real name/avatar instead of the
    // neutral streaming shell.
    _rememberGroupActor(cid, evData.actor);
    _refreshGroupMembers(cid);
    if (window.ConversationInfo && typeof window.ConversationInfo.refreshAgentActivity === 'function') {
      void window.ConversationInfo.refreshAgentActivity(cid);
    }
  }
}

// Append a "view details" chip into a streaming bubble. Idempotent per
// agent_id — repeat calls for the same id no-op; calls for different ids
// accumulate into the same `.chat-msg-created-agent` row.
function _mountCreatedAgentChip(msg, payload) {
  if (!msg || !payload || !payload.agent_id) return;
  let actionsRow = msg.querySelector('[data-role="msg-actions"]');
  if (!actionsRow) {
    actionsRow = document.createElement('div');
    actionsRow.className = 'chat-msg-actions';
    actionsRow.dataset.role = 'msg-actions';
    msg.appendChild(actionsRow);
  }
  const aid = payload.agent_id;
  if (actionsRow.querySelector(`.chat-msg-created-agent-chip[data-agent-id="${CSS.escape(aid)}"]`)) return;
  let wrap = actionsRow.querySelector('.chat-msg-created-agent');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'chat-msg-created-agent';
    actionsRow.appendChild(wrap);
  }
  // Render an array of one + extract the inner chip(s) so we append into
  // the existing wrap rather than nesting `.chat-msg-created-agent` rows.
  const tmp = document.createElement('div');
  tmp.innerHTML = _renderMessageCreatedAgentHtml([payload]);
  const newChips = tmp.querySelectorAll('.chat-msg-created-agent-chip');
  for (const chip of newChips) wrap.appendChild(chip);
  _hydrateMessageCreatedAgentChip(msg);
  // Refresh the agents-cache lazily so the user sees the new agent in the
  // sidebar list when they jump over. Non-fatal if it fails.
  try { if (typeof loadAgents === 'function') loadAgents(true); } catch (_) {}
}

// Skill mirror of `_mountCreatedAgentChip`. Idempotent per skill_id;
// repeat calls for the same id no-op, calls for different ids accumulate
// into the same chip row. Skill chips and agent chips share CSS but are
// distinguished by `data-agent-id` vs `data-skill-id`, so they coexist in
// separate `.chat-msg-created-agent` wrappers.
function _mountCreatedSkillChip(msg, payload) {
  if (!msg || !payload || !payload.skill_id) return;
  let actionsRow = msg.querySelector('[data-role="msg-actions"]');
  if (!actionsRow) {
    actionsRow = document.createElement('div');
    actionsRow.className = 'chat-msg-actions';
    actionsRow.dataset.role = 'msg-actions';
    msg.appendChild(actionsRow);
  }
  const sid = payload.skill_id;
  if (actionsRow.querySelector(`.chat-msg-created-agent-chip[data-skill-id="${CSS.escape(sid)}"]`)) return;
  // Find or create a wrapper that already holds skill chips. `:has(...)`
  // keeps us from accidentally appending into the agent-chip wrapper.
  let wrap = actionsRow.querySelector('.chat-msg-created-agent:has(.chat-msg-created-agent-chip[data-skill-id])');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'chat-msg-created-agent';
    actionsRow.appendChild(wrap);
  }
  const tmp = document.createElement('div');
  tmp.innerHTML = _renderMessageCreatedSkillHtml([payload]);
  const newChips = tmp.querySelectorAll('.chat-msg-created-agent-chip');
  for (const chip of newChips) wrap.appendChild(chip);
  _hydrateMessageCreatedSkillChip(msg);
  try { if (typeof loadSkills === 'function') loadSkills(true); } catch (_) {}
  // Invalidate the skill-detail file-tree cache so a user currently viewing
  // this skill sees the file set the commander just wrote (e.g. new
  // `scripts/foo.py`). Without this hop the tree on the detail page keeps
  // showing the pre-edit file list until the user navigates away and back.
  try {
    if (typeof invalidateSkillTreeCacheFor === 'function') invalidateSkillTreeCacheFor(payload.skill_id);
  } catch (_) {}
}

// `_splitMarkdownProseCode`, `_findOuterAgentRanges`, `_stripSurvivingAgentBlocks`,
// `_replaceOuterAgentBlocks` are defined in `./strip-structural-blocks.js` (loaded earlier
// in `index.html`). They live in their own file so vitest can pin the set-A /
// set-B fixtures (`test/renderer/strip-structural-blocks.test.ts`) — see that file for
// the invariant matrix. Wrap the i18n-aware placeholder here and delegate.
//
// Wrap placeholder text in an HTML `<em>` instead of markdown `_text_`:
// standard markdown requires word-boundary chars on each side of `_` for
// italic emphasis, and CJK glyphs don't count as word boundaries, so
// `_<CJK placeholder>_` renders with the underscores visible. `<em>` passes through
// renderMarkdownFull as-is (HTML inline tags are preserved by the markdown
// pipeline) and actually italicises the CJK text.
function _streamPlaceholderHtml(key) {
  return `\n<em class="stream-placeholder">${escapeHtml(t(key))}</em>\n`;
}

function _stripAgentCreateBlocksForStream(buf) {
  return _replaceOuterAgentBlocks(buf, _streamPlaceholderHtml('chat.create_agent_streaming_placeholder'));
}

function _skillStreamPlaceholderHtml() {
  return _streamPlaceholderHtml('chat.create_skill_streaming_placeholder');
}

// `<<<skill-file path=X ... >>>` blocks (skill edit chat). Different fence
// shape from `<agent>` (see strip-structural-blocks.js header) but same user-facing
// contract: streaming placeholder hides raw file content while the skill is
// being assembled. Do not surface per-file paths here: one skill can emit
// several file blocks, and repeating "Writing SKILL.md" made the stream noisy.
function _stripSkillFileBlocksForStream(buf) {
  const placeholder = _skillStreamPlaceholderHtml();
  return _replaceOuterSkillFileBlocks(buf, () => placeholder);
}

// `<skill>` container (commander create / edit). Pure logic lives in
// `strip-structural-blocks.js::_stripSkillCreateContainer` — see that header for the
// closed-vs-unclosed mode rules. This wrapper only builds the i18n-aware
// fallback placeholder and delegates so DOM / i18n / escapeHtml stay out
// of the pure-function module (parallel to how `_stripAgentCreateBlocksForStream`
// composes `_replaceOuterAgentBlocks`). Set A / set B fixtures pinned in
// `test/renderer/strip-structural-blocks.test.ts`.
function _stripSkillCreateBlocksForStream(buf) {
  const placeholder = _skillStreamPlaceholderHtml();
  return _collapseRepeatedStructuralPlaceholders(_stripSkillCreateContainer(
    buf,
    placeholder,
  ), placeholder);
}

function _stripAutoTaskBlocksForStream(buf) {
  const placeholder = _streamPlaceholderHtml('chat.create_auto_task_streaming_placeholder');
  return _collapseRepeatedStructuralPlaceholders(
    _replaceOuterTagBlocks(buf, 'auto-task', placeholder),
    placeholder,
  );
}

function _stripAgentFormBlockForStream(buf) {
  // Primary: XML `<agent-input-form>...</agent-input-form>` (symmetric
  // with submission reply tag, token-stable). Legacy: fenced
  // ```agent-input-form block — tolerated with `[\s\-]*` inside the
  // header to also catch "```agent\n-input-form" token-split outputs.
  // Both stream to the same placeholder; main's final pass mounts the
  // actual form widget.
  if (!buf) return buf;
  const placeholder = _streamPlaceholderHtml('chat.form.streaming_placeholder');
  // XML branch: atomic-container handling via strip-structural-blocks.js — same
  // prose/code guard as `<agent>` so a fenced ```xml example or inline
  // backtick mention of `<agent-input-form>` survives instead of being
  // eaten as a real form.
  let out = _replaceOuterTagBlocks(buf, 'agent-input-form', placeholder);
  // Legacy fenced-block branch — kept for old-protocol compatibility.
  // No prose/code guard here: the legacy fence IS itself a code fence,
  // and outer fenced quoting of legacy form blocks is implausible.
  if (/```\s*agent[\s\-]*input[\s\-]*form/.test(out)) {
    out = out.replace(
      /(?:^|\n)```\s*agent[\s\-]*input[\s\-]*form[ \t]*\r?\n[\s\S]*?\n```(?=\n|$)/g,
      placeholder,
    );
    out = out.replace(/(?:^|\n)```\s*agent[\s\-]*input[\s\-]*form[\s\S]*$/, placeholder);
  }
  return out;
}

function _stripDashboardBlocksForStream(buf) {
  if (!buf || typeof _replaceUnclosedDashboardBlocks !== 'function') return buf;
  return _replaceUnclosedDashboardBlocks(
    buf,
    _streamPlaceholderHtml('chat.dashboard_streaming_placeholder'),
  );
}

// Progressive renderer — append an assistant text delta into the final
// bubble and re-render markdown. The first delta reveals the `[data-role=final]`
// container; the "thinking" row stays visible BELOW the body until the terminal
// `final` / error / aborted event lands (so the user sees "partial reply +
// still typing" instead of "partial reply + nothing happening"; the row is
// rendered after `.stream-final` in `_createStreamingAssistantMessage`).
// `_streamingSetFinal` is still called at the terminal `final` event to
// guarantee a clean final render.
//
// Render throttling: deltas accumulate into `dataset.streamBuf`
// synchronously; only the `renderMarkdownFull` + DOM swap is gated.
//
// Each delta used to schedule a full `renderMarkdownFull` + subtree replace on
// the next animation frame. A 3.4k-char reply arrives as ~1.4k deltas, i.e.
// ~260 full pipeline runs over a growing buffer (O(n²) overall) on the main
// thread — competing with the delta reader loop for the same frames.
//
// Two rules keep the text live without the churn:
//   - a newline (paragraph / list / fence edge) paints on the next frame
//   - anything else waits out STREAM_PAINT_MIN_INTERVAL_MS, with a trailing
//     timer so a tail that stops mid-line still gets painted
//
// The terminal `final` event still calls `_streamingSetFinal`, which performs
// a clean full render, so the settled frame is always exact.
const STREAM_PAINT_MIN_INTERVAL_MS = 80;

function _flushStreamingFinalPaint(msg, finalEl) {
  msg._streamRafScheduled = false;
  msg._streamRafHandle = null;
  msg._streamLastPaintAt = Date.now();
  const buf = msg.dataset.streamBuf || '';
  const display = _stripSkillCreateBlocksForStream(
    _stripAgentCreateBlocksForStream(
      _stripAutoTaskBlocksForStream(
        _stripAgentFormBlockForStream(
          _stripDashboardBlocksForStream(
            _stripSkillFileBlocksForStream(buf),
          ),
        ),
      ),
    ),
  );
  msg.dataset.streamDisplay = display;
  _paintStreamingFinalMarkdown(msg, finalEl, display, { stickBottom: true });
}

function _scheduleStreamingFinalPaint(msg, finalEl) {
  if (msg._streamRafScheduled) return;
  msg._streamRafScheduled = true;
  if (typeof requestAnimationFrame === 'function') {
    msg._streamRafHandle = requestAnimationFrame(() => _flushStreamingFinalPaint(msg, finalEl));
  } else {
    setTimeout(() => _flushStreamingFinalPaint(msg, finalEl), 0);
  }
}

function _streamingAppendFinalDelta(msg, piece) {
  if (!piece) return;
  const finalEl = msg.querySelector('[data-role="final"]');
  if (!finalEl) return;
  const prev = msg.dataset.streamBuf || '';
  const next = prev + piece;
  msg.dataset.streamBuf = next;
  msg.dataset.finalText = next;
  if (finalEl.style.display === 'none') finalEl.style.display = '';

  const sinceLastPaint = Date.now() - (msg._streamLastPaintAt || 0);
  const atBoundary = piece.indexOf('\n') >= 0;
  if (!atBoundary && sinceLastPaint < STREAM_PAINT_MIN_INTERVAL_MS) {
    if (!msg._streamTrailTimer) {
      msg._streamTrailTimer = setTimeout(() => {
        msg._streamTrailTimer = null;
        if (msg.isConnected === false) return;
        _scheduleStreamingFinalPaint(msg, finalEl);
      }, Math.max(16, STREAM_PAINT_MIN_INTERVAL_MS - sinceLastPaint));
    }
    return;
  }
  if (msg._streamTrailTimer) {
    clearTimeout(msg._streamTrailTimer);
    msg._streamTrailTimer = null;
  }
  _scheduleStreamingFinalPaint(msg, finalEl);
}

// Format a raw openclaw event into one process-pane line. Returns null for
// events that shouldn't have their own line (assistant deltas — handled by
// the live-generating row; tool/function/message items — redundant with
// their dedicated streams).
//
// Icon palette (Unicode Geometric Shapes per CLAUDE.md §8). Each glyph has
// exactly one semantic role — stick to this table when adding new streams:
//
//   ▶   reasoning start      ●   reasoning done
// Process-pane text is plain content; _eventProcessKind maps events to SVG
// icons and semantic CSS classes.
function _formatEventLine(evt) {
  if (!evt || typeof evt !== 'object') return null;
  const { stream, data } = evt;
  if (!stream || stream === 'assistant') return null;
  if (stream === 'usage') return null;

  const phaseCn = (p) => (
    p === 'start' ? t('chat.stream.phase_start')
      : p === 'end' ? t('chat.stream.phase_end')
        : p === 'progress' ? t('chat.stream.phase_progress')
        : (p || '')
  );

  if (stream === 'lifecycle') {
    const p = data?.phase;
    if (p === 'start') return t('chat.stream.reasoning_start');
    if (p === 'end') return t('chat.stream.reasoning_done');
    if (p === 'error') {
      const errObj = data?.error;
      const msg = typeof errObj === 'string' ? errObj
                : (errObj?.message || data?.message || '');
      return msg ? t('chat.stream.reasoning_error_with', { msg }) : t('chat.stream.reasoning_error');
    }
    return t('chat.stream.lifecycle', { p: p || '' }).trim();
  }

  if (stream === 'item') {
    const itemType = String(data?.itemType || data?.type || '').toLowerCase();
    // Tool / function / message items duplicate what the dedicated streams
    // emit with much richer detail — skip them here to keep the log scannable.
    if (itemType.includes('tool') || itemType.includes('function') ||
        itemType.includes('message')) return null;
    const prefix = itemType.includes('reasoning') ? t('chat.stream.thinking') :
                   (itemType || t('chat.stream.thinking'));
    const detail = data?.text || data?.summary || data?.name || '';
    const detailStr = detail ? ` — ${String(detail).replace(/\s+/g, ' ')}` : '';
    return `${prefix} ${phaseCn(data?.phase)}${detailStr}`.trim();
  }

  if (stream === 'plan') {
    const steps = data?.steps;
    if (Array.isArray(steps) && steps.length) {
      const titles = steps.map(s => s?.title || s?.description || '').filter(Boolean);
      return t('chat.stream.plan_with_steps', { n: steps.length, titles: titles.join(' → ') });
    }
    return t('chat.stream.plan', { p: phaseCn(data?.phase) }).trim();
  }

  if (stream === 'context') {
    const phase = String(data?.phase || '');
    if (phase === 'history_summary_start') return t('chat.stream.context_history_start');
    if (phase === 'history_summary_done') return t('chat.stream.context_history_done');
    if (phase === 'active_process_compaction_start') return t('chat.stream.context_active_start');
    if (phase === 'active_process_compaction_done') return t('chat.stream.context_active_done');
    return t('chat.stream.context_update');
  }

  if (stream === 'compaction') {
    const before = Number(data?.tokensBefore);
    const after = Number(data?.tokensAfter);
    if (Number.isFinite(before) && Number.isFinite(after)) {
      return t('chat.stream.compaction_tokens', { before, after });
    }
    return t('chat.stream.compaction');
  }

  // Native event identity belongs to the envelope (legacy) or data.kind
  // (canonical), never to an arbitrary field in a legacy payload.
  const nativeKind = stream === 'runtime' ? data?.kind
    : (String(stream).startsWith('task.') ? stream : null);
  if (typeof nativeKind === 'string') {
    const labels = {
      'task.started': 'chat.stream.native_started',
      'task.completed': 'chat.stream.native_completed',
      'task.failed': 'chat.stream.native_failed',
      'task.cancelled': 'chat.stream.native_cancelled',
      'task.waiting_user': 'chat.stream.native_waiting_user',
      'task.recoverable': 'chat.stream.native_recoverable',
    };
    const label = t(labels[nativeKind] || 'chat.stream.native_updated');
    // Duration pulses keep the established total/breakdown formatting below.
    if (stream !== 'runtime' || _runtimeDurationMsFromEvent(evt) === null) {
      const detail = nativeKind === 'task.failed' && typeof data?.error === 'string'
        ? data.error.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
      return detail ? `${label} · ${detail}` : label;
    }
  }

  if (stream === 'runtime') {
    const duration = _runtimeDurationMsFromEvent(evt);
    if (duration === null) return null;
    const parts = [t('chat.stream.runtime_total', { duration: _formatProcessDuration(duration) })];
    const timingParts = [
      ['provider_ms', 'chat.stream.runtime_model'],
      ['tool_ms', 'chat.stream.runtime_tools'],
      ['compaction_ms', 'chat.stream.runtime_context'],
      ['retry_wait_ms', 'chat.stream.runtime_retry'],
    ];
    for (const [key, label] of timingParts) {
      const value = Number(data?.[key]);
      if (Number.isFinite(value) && value > 0) {
        parts.push(t(label, { duration: _formatProcessDuration(value) }));
      }
    }
    return parts.join(' · ');
  }

  if (stream === 'tool') {
    const name = data?.name || data?.toolName || 'tool';
    const phase = data?.phase || data?.status;
    const p = phaseCn(phase);
    const duration = phase === 'end' && Number.isFinite(Number(data?.duration_ms))
      ? _formatToolDuration(data.duration_ms)
      : '';
    const isError = !!data?.isError;
    const args = data?.arguments || data?.args;
    // On start → show arguments (bash command / file path / JSON fallback).
    // On end   → prefer result_preview so users see what the call returned.
    let detail = name === 'read_file' ? _formatReadFileResourceDetail(data, args) : '';
    if (phase === 'progress' && data?.message) {
      detail = String(data.message);
    }
    if (phase === 'end') {
      const rp = data?.result_preview;
      if (!detail && rp) detail = typeof rp === 'string' ? rp : JSON.stringify(rp);
    }
    if (!detail) {
      if (args != null) {
        if (typeof args === 'string') {
          detail = args;
        } else if (typeof args === 'object') {
          detail = args.command || args.path || '';
          if (!detail) { try { detail = JSON.stringify(args); } catch { detail = ''; } }
        } else {
          detail = String(args);
        }
      }
    }
    detail = detail.replace(/\s+/g, ' ').trim();
    if (detail.length > 160) detail = detail.slice(0, 160) + '…';
    const detailStr = detail ? ' · ' + detail : '';
    return `${name}${p ? ' · ' + p : ''}${duration ? ' · ' + duration : ''}${detailStr}`;
  }

  if (stream === 'command_output') {
    // Distinguish stderr from stdout so CLI agents (claude code / codex /
    // openclaw / opencode / hermes) don't render their entire spool in a
    // single muted slate. Stderr maps to kind-warn; stdout maps to kind-out.
    // Falls back to stdout styling if the event doesn't disambiguate via
    // separate stdout/stderr fields.
    const stdout = data?.stdout;
    const stderr = data?.stderr;
    const text = data?.text || stdout || stderr || '';
    if (!text) return t('chat.stream.command_empty');
    return String(text);
  }

  if (stream === 'patch') {
    const p = data?.path || data?.file || '';
    const summary = data?.summary || data?.action || '';
    return `${t('chat.stream.patch')}${p ? ' ' + p : ''}${summary ? '（' + summary + '）' : ''}`.trim();
  }

  if (stream === 'approval') {
    const prompt = data?.prompt || data?.message;
    return prompt ? t('chat.stream.approval_with', { p: String(prompt) }) : t('chat.stream.approval');
  }

  if (stream === 'error') {
    return t('chat.stream.error', { msg: data?.message || data?.text || JSON.stringify(data || {}) });
  }

  if (stream === 'attachment') {
    if (data?.phase === 'skipped') {
      const items = Array.isArray(data?.items) ? data.items : [];
      if (!items.length) return null;
      const detail = items.map((it) => {
        const nm = it?.name || '';
        const reason = it?.reason || '';
        return reason ? `${nm} — ${reason}` : nm;
      }).filter(Boolean).join('; ');
      return detail ? t('chat.stream.attachment_skipped', { items: detail }) : null;
    }
    return null;
  }

  // CLI-backed agents (claude code / codex / openclaw / opencode / hermes)
  // emit `LocalEvent`s that bus.ts wraps verbatim as `{stream:'cli', data:e}`.
  // Without this branch the catch-all below dumped them as
  // `cli {json}` which is (a) unreadable JSON and (b) lands in
  // kind-meta — exactly the "all gray" symptom users see for CLI runs.
  // Field shapes mirror `local_agents/backends/base.ts::LocalEvent`.
  if (stream === 'cli') {
    const cliType = String(data?.type || '').toLowerCase();
    if (cliType === 'tool-event') {
      const name = String(data?.tool || 'tool');
      const isResult = data?.phase === 'result';
      const phase = phaseCn(isResult ? 'end' : 'start');
      let detail = '';
      if (isResult && data?.output != null) {
        detail = typeof data.output === 'string' ? data.output : JSON.stringify(data.output);
      } else if (data?.input != null) {
        detail = typeof data.input === 'string' ? data.input : JSON.stringify(data.input);
      }
      detail = detail.replace(/\s+/g, ' ').trim();
      if (detail.length > 160) detail = detail.slice(0, 160) + '…';
      const detailStr = detail ? ' · ' + detail : '';
      return `${name}${phase ? ' · ' + phase : ''}${detailStr}`;
    }
    if (cliType === 'process-info') {
      // Fired once at CLI spawn; surface as a milestone so the user sees
      // the run starting. cmd/args is enough — full cwd is noisy.
      const cmd = String(data?.cmd || '').trim();
      return cmd || null;
    }
    if (cliType === 'status') {
      // Bucket statuses into milestone, warn and error so they pick up the
      // right kind class downstream.
      const st = String(data?.status || '').toLowerCase();
      if (!st) return null;
      if (st === 'usage') {
        // Usage events stay in persisted/debug streams, but process
        // information should not render token/cost counters inline.
        return null;
      }
      if (st === 'session_ready' || st === 'running') return st;
      if (st === 'result' || st === 'completed') return st;
      if (st === 'error' || st === 'failed' || st === 'timeout') return st;
      if (st === 'cancelled' || st === 'aborted') return st;
      return st;
    }
    if (cliType === 'stderr-line') {
      // CLIs route progress + diagnostics to stderr — treat as soft warn
      // rather than a hard error, matching the heuristic we use for
      // `command_output` stderr above.
      const line = String(data?.line || '').replace(/\s+/g, ' ').trim();
      if (!line) return null;
      const trimmed = line.length > 160 ? line.slice(0, 160) + '…' : line;
      return trimmed;
    }
    if (cliType === 'log') {
      // Structured CLI log records. claude --verbose / codex unknown
      // notifications / opencode step_finish / acp commands_update all
      // funnel here. Level decides the kind class so warn lands amber,
      // error red, debug/info gray.
      const level = String(data?.level || 'info').toLowerCase();
      const msg = String(data?.message || '').replace(/\s+/g, ' ').trim();
      if (!msg) return null;
      const trimmed = msg.length > 200 ? msg.slice(0, 200) + '…' : msg;
      return `[${level}] ${trimmed}`;
    }
    if (cliType === 'raw-line') {
      // Non-JSON stdout that the backend couldn't parse as its protocol
      // (banner, debug noise, mid-run print). Render as kind-meta so it
      // doesn't pretend to be a structured event.
      const line = String(data?.line || '').replace(/\s+/g, ' ').trim();
      if (!line) return null;
      const trimmed = line.length > 200 ? line.slice(0, 200) + '…' : line;
      return trimmed;
    }
    if (cliType === 'permission-request') {
      // Auto-approved tool-use request the CLI gated through
      // control_request. Surface as kind-info so users can audit
      // which tools the daemon allowed without prompting.
      const tool = String(data?.tool || '').trim() || 'tool';
      const decision = data?.autoDecided === 'deny' ? 'denied' : 'allowed';
      let inputSummary = '';
      if (data?.input != null) {
        const s = typeof data.input === 'string' ? data.input : JSON.stringify(data.input);
        inputSummary = s.replace(/\s+/g, ' ').trim();
        if (inputSummary.length > 120) inputSummary = inputSummary.slice(0, 120) + '…';
      }
      return `${decision}: ${tool}${inputSummary ? ' · ' + inputSummary : ''}`;
    }
    if (cliType === 'idle') {
      // Runner-emitted heartbeat on prolonged silence — kind-warn so the
      // user sees the row stand out from the regular stderr noise.
      const ms = Number(data?.stalledMs || 0);
      const secs = Math.max(1, Math.round(ms / 1000));
      return `no output for ${secs}s`;
    }
    // Unknown CLI event types: hide rather than dump JSON. Devtools archive
    // still records them verbatim under `<uid>/local/test/` for debugging.
    return null;
  }

  return `${stream} ${JSON.stringify(data || {})}`;
}

// Render a live openclaw agent event into the streaming bubble. Assistant
// text deltas update the single "live" line; everything else becomes a new
// process-pane line (via _formatEventLine).
function _renderAgentEvent(msg, evt) {
  if (!evt || typeof evt !== 'object') return;
  const { stream, data } = evt;
  if (!stream) return;
  if (stream === 'runtime') _setProcessSummaryRuntimeFromEvent(msg, evt);

  if (stream === 'assistant') {
    const text = data?.text;
    const delta = data?.delta;
    if (typeof text === 'string' && text.length) {
      _streamingUpdateLive(msg, t('chat.stream_generating'), text);
    } else if (typeof delta === 'string' && delta.length) {
      _streamingUpdateLive(msg, t('chat.stream_generating'), (msg._liveBuf || '') + delta, true);
    }
    return;
  }

  // CLI status:'usage' pulses are intentionally hidden from process
  // information. The raw events are still persisted for devtools/debug.
  if (stream === 'cli'
      && String(data?.type || '').toLowerCase() === 'status'
      && String(data?.status || '').toLowerCase() === 'usage') {
    return;
  }

  const line = _formatEventLine(evt);
  if (!line) return;
  const lineKind = _eventProcessKind(evt, line);
  const evName = _processEventName(evt);
  // All tool result rows — CLI-backed AND in-process — are
  // click-to-expand. Two storage paths for the full body, decided per
  // event shape:
  //   path present     → spilled to disk (≥50 KB); click reads via
  //                      localAgents.readToolResult IPC.
  //   output present   → live event already carries the complete body
  //                      (<50 KB); stash on the row's JS prop and the
  //                      click handler renders directly without IO.
  // Renderer-side memory cost is bounded by the in-process tool-result
  // cap (50 KB worst-case per row, swept with the bubble on conv close).
  //
  // Two event shapes flow through here:
  //   stream='cli'  + data.type='tool-event' phase='result'   (CLI backends)
  //                  → outputPath / output
  //   stream='tool' + data.phase='end'                         (in-process tools)
  //                  → result_path / output
  // Same UI affordance for both — the "symmetry is the entire point"
  // call-out in cli-richer-output plan.
  const cliResult = stream === 'cli'
      && String(data?.type || '').toLowerCase() === 'tool-event'
      && data?.phase === 'result';
  const toolResult = stream === 'tool' && data?.phase === 'end';
  if (toolResult) {
    // 普通会话的认知写入成败卡片（见 _mountCognitionWriteFeedback 头注释）。
    const cognitionOutcome = _cognitionWriteOutcomeFromToolEnd(data);
    if (cognitionOutcome) {
      _mountCognitionWriteFeedback(msg, cognitionOutcome.ok
        ? { receipts: _receiptsFromCognitionApplied(cognitionOutcome.result), failures: [] }
        : { receipts: [], failures: [{ reason: cognitionOutcome.reason, ...(cognitionOutcome.detail ? { detail: cognitionOutcome.detail } : {}) }] });
    }
  }
  if (cliResult || toolResult) {
    const path = cliResult
      ? (typeof data?.outputPath === 'string' && data.outputPath ? data.outputPath : '')
      : (typeof data?.result_path === 'string' && data.result_path ? data.result_path : '');
    const fullOutput = typeof data?.output === 'string' ? data.output : '';
    // Only offer expand when there's actually more than what the
    // preview already shows (avoids a click that reveals the same
    // text). 160 mirrors _formatEventLine's `detailStr` cap on the
    // CLI side; in-process side uses 300 (`resultPreview` default)
    // but a single shared 160 threshold is fine — anything larger
    // reads better expanded anyway.
    const truncated = path || (fullOutput && fullOutput.replace(/\s+/g, ' ').trim().length > 160);
    if (truncated) {
      _streamingAppendToolResultRow(msg, line, path, fullOutput, lineKind, evName);
      return;
    }
  }
  _streamingAppendProgress(msg, line, lineKind, evName);
}

/** Append a tool-event result row that can expand its full output. Two
 *  storage paths for the full body, decided at append time:
 *    - `outputPath` (string)   → runner spilled to disk; click reads via IPC.
 *    - `fullOutput` (string)   → live event body (<50KB), stash on the
 *                                 row's JS prop; click renders directly.
 *  Exactly one of the two is required — caller (_renderAgentEvent) gates.
 *
 *  Path is stored in a data attribute; the in-memory fullOutput hangs
 *  off `row._fullOutput` (raw JS prop, not dataset — dataset stringifies
 *  and would double the memory). A delegated click handler set up once
 *  per bubble does the lookup so we don't bind a closure per row.
 */
function _streamingAppendToolResultRow(msg, previewText, outputPath, fullOutput, kindHint, eventName) {
  const container = msg.querySelector('[data-role="process-container"]');
  if (container) container.style.display = '';
  const body = msg.querySelector('[data-role="process"]');
  if (!body) return;
  const innerWasAtBottom = _isNearBottom(body, 10);

  const line = document.createElement('div');
  const kind = kindHint || _processKindOf(previewText);
  line.className = 'stream-process-line is-expandable' + (kind ? ' kind-' + kind : '');
  _setProcessLineContent(line, previewText, kind);
  if (eventName) line.dataset.eventName = eventName;
  if (outputPath) line.dataset.toolResultPath = outputPath;
  if (fullOutput) line._fullOutput = fullOutput;
  line.title = t('chat.tool_result_expand_hint');
  body.appendChild(line);

  // One delegated handler per bubble — cheaper than binding per row.
  if (!body._toolResultClickBound) {
    body._toolResultClickBound = true;
    body.addEventListener('click', _onToolResultRowClick);
  }

  if (innerWasAtBottom) body.scrollTop = body.scrollHeight;
  _stickBottomFromMsg(msg);
}

async function _onToolResultRowClick(ev) {
  const row = ev.target.closest('.stream-process-line.is-expandable');
  if (!row) return;
  // Toggle existing expansion.
  const next = row.nextElementSibling;
  if (next && next.classList.contains('stream-process-line-full')) {
    next.remove();
    return;
  }
  const path = row.dataset.toolResultPath;
  const inline = row._fullOutput;
  const pre = document.createElement('pre');
  pre.className = 'stream-process-line-full';

  if (path) {
    // window.cogseed.invoke is the canonical IPC entry (matches every
    // other feature's pattern — saved-apps / chat-artifact / workspace).
    const inv = window.cogseed && window.cogseed.invoke;
    if (typeof inv !== 'function') return;
    let res;
    try {
      res = await inv('localAgents.readToolResult', { path });
    } catch (err) {
      res = { ok: false, error: String(err?.message || err) };
    }
    if (res && res.ok) {
      pre.textContent = res.content + (res.truncated ? '\n\n[…truncated for display, open file for full content]' : '');
    } else {
      pre.textContent = '[failed to read: ' + (res?.error || 'unknown') + ']';
    }
  } else if (typeof inline === 'string' && inline) {
    pre.textContent = inline;
  } else {
    pre.textContent = '[no content recorded for this row]';
  }
  row.insertAdjacentElement('afterend', pre);
}

// Update or create a single "live" line in the process pane.
// Used for streaming text (assistant deltas) that grows over time.
function _streamingUpdateLive(msg, prefix, text, appendDelta) {
  // Assistant deltas are still "in progress" from the user's perspective —
  // leave the "thinking" row alone; it's cleared by _streamingSetFinal.
  const container = msg.querySelector('[data-role="process-container"]');
  if (container) container.style.display = '';
  const body = msg.querySelector('[data-role="process"]');
  if (!body) return;

  // Decide auto-scroll BEFORE mutating the live row — text growth changes
  // scrollHeight and would otherwise misread "near bottom" as false even
  // when the user was tracking the latest output. 10 px tolerance treats
  // any manual scroll-up as "user wants to read older entries".
  const innerWasAtBottom = _isNearBottom(body, 10);
  let line = body.querySelector('.stream-process-live');
  if (!line) {
    line = document.createElement('div');
    line.className = 'stream-process-line stream-process-live kind-live';
    body.appendChild(line);
    msg._liveBuf = '';
  }
  if (appendDelta) msg._liveBuf = text; // already concatenated outside
  else msg._liveBuf = text;
  // Show last ~200 chars to keep the row compact
  const preview = msg._liveBuf.length > 200 ? '…' + msg._liveBuf.slice(-200) : msg._liveBuf;
  _setProcessLineContent(line, prefix + preview, 'live');
  if (innerWasAtBottom) body.scrollTop = body.scrollHeight;
  _stickBottomFromMsg(msg);
}

// Update the loading element (wherever it currently lives in DOM) with the reply.
function _resolveConvReply(cid, text, isError) {
  const state = pendingConvs.get(cid);
  _stopRuntimeActorRecovery(cid);
  pendingConvs.delete(cid);
  setGroupConversationBusy(cid, false);
  if (unconfirmedConversationStops.has(cid)) startPolling(cid);
  else stopPolling(cid);
  _updateConvSidebarBadge(cid, false);

  const el = state?.loadingEl;
  if (el && el.isConnected) {
    if (isError) el.dataset.failed = '1';
    el.querySelector('.chat-bubble').innerHTML = isError
      ? `<span style="color:var(--danger)">${escapeHtml(t('chat.send_failed', { msg: text }))}</span>`
      : `<div class="markdown-body">${renderMarkdown(text)}</div>`;
    const metaTime = el.querySelector('.chat-meta-time');
    if (metaTime) metaTime.textContent = formatTime(new Date().toISOString());
    if (!isError) {
      _attachBubbleArchiveBtn(el, () => text);
      if (typeof typesetMath === 'function') {
        const md = el.querySelector('.chat-bubble .markdown-body');
        if (md) typesetMath(md);
      }
      if (typeof window.decorateChatPathCodes === 'function') {
        void window.decorateChatPathCodes(el.querySelector('.chat-bubble .markdown-body'), { fresh: true, cid });
      }
    } else {
      _attachFailedAssistantActions(el, () => _messageTextForActions(el, text));
      _handleModelOutputErrorForUi(cid, el, text, {
        stage: 'pending_reply',
        error_type: 'model_output',
      });
    }
  } else if (cid === currentCid) {
    // loadingEl was replaced (user navigated away and back); reload history to show result
    loadConversationHistory(cid, { preserveScroll: true });
  }

  if (cid === currentCid) _updateConvSendUI(cid);
}

// Toggle send/stop button appearance. While a reply is streaming the button
// shows the stop icon and a click aborts — regardless of the queue. New
// messages typed in during the stream go to the queue via plain Enter.
function _updateConvSendUI(cid) {
  if (cid !== currentCid) return;
  const sendBtn = document.getElementById('chat-send-btn');
  const input = document.getElementById('chat-input');
  if (!sendBtn) return;
  const pending = isConvPending(cid);
  _ensureConvCreateAgentInline();
  if (conversationStopRequests.has(cid)) {
    sendBtn.classList.remove('streaming');
    sendBtn.classList.add('aborting');
    sendBtn.dataset.abortingCid = cid;
    sendBtn.disabled = true;
    sendBtn.title = t('chat.stopping');
    return;
  }
  // While `.aborting` is set, pin the button as send-style + disabled. The
  // class self-clears once the stream truly terminates (pending flips false).
  if (sendBtn.classList.contains('aborting')) {
    const local = pendingConvs.get(cid);
    if (pending && sendBtn.dataset.abortingCid === cid && local?.aborted && local.controller) return;
    sendBtn.classList.remove('aborting');
    delete sendBtn.dataset.abortingCid;
  }
  // Conv-bound agent disabled → input + send button locked. Backend also
  // refuses the send (defense-in-depth), but we lock the UI so the user
  // can't even queue a message that's guaranteed to fail.
  const agentEnabled = convAgentEnabledByCid.get(cid) !== false;
  if (!agentEnabled) {
    sendBtn.classList.remove('streaming');
    sendBtn.disabled = true;
    sendBtn.title = t('component.send_blocked_disabled');
    if (input) {
      input.disabled = true;
      input.placeholder = t('component.send_blocked_disabled');
    }
    return;
  }
  if (input) input.disabled = false;
  sendBtn.classList.toggle('streaming', pending);
  sendBtn.disabled = false;
  sendBtn.title = pending ? t('chat.stop_reply') : t('chat.send_title');
  if (input) {
    const placeholder = window.isPersonalBotConversation?.(cid) ? 'personal_bot.composer_hint' : 'chat.input_placeholder';
    input.placeholder = pending ? t('chat.input_placeholder_queue') : t(placeholder);
  }
  if (!pending) input?.focus();
}

/** Show / hide a banner above the chat input warning the user that the
 *  bound agent is disabled. Idempotent — can be called on every history load. */
function _renderConvDisabledBanner(cid) {
  const wrap = document.querySelector('#panel-conversation .chat-input-wrapper');
  if (!wrap) return;
  const existing = wrap.querySelector('.detail-disabled-banner');
  const enabled = convAgentEnabledByCid.get(cid) !== false;
  if (enabled) {
    if (existing) existing.remove();
    return;
  }
  if (!existing) {
    const banner = document.createElement('div');
    banner.className = 'detail-disabled-banner';
    banner.textContent = t('component.conv_agent_disabled_banner');
    wrap.insertBefore(banner, wrap.firstChild);
  }
  // Always re-call _updateConvSendUI so the input lock is in sync with the banner.
  if (cid === currentCid) _updateConvSendUI(cid);
}

function _refreshTaskSurfacesAfterAbort(cid) {
  if (!cid) return;
  // 用户中止 → 该 run 的 pending 唤醒会被判死/执行，标记必须立刻重算。
  void _syncWaitingApprovalFlags();
  try {
    if (window.ConversationInfo) window.ConversationInfo.refreshFiles(cid, { silent: true });
  } catch (_) {}
}

function abortConvStream(cid, options = {}) {
  if (!cid) return Promise.resolve(false);
  const originScope = _captureSlowSwitchEventScope();
  const composerFence = cid === currentCid ? window.composerDraftState?.captureMessage('conversation') : null;
  const ownerController = _convChatCtrls.get(cid);
  const existing = conversationStopRequests.get(cid);
  if (existing && _slowSwitchEventScopeCurrent(existing.slowSwitchScope)) return existing;
  // Actual resource references, not CID/null equivalence. Only an explicit
  // release by this exact stop's cleanup can advance an expected slot to absent.
  const resources = { pending: pendingConvs.get(cid), observer: _groupObserverCtrls.get(cid), controller: ownerController };
  let retired = false;
  let requestReleased = false;
  const ownerCurrent = () => {
    if (!retired && _slowSwitchEventScopeCurrent(originScope)
        && pendingConvs.get(cid) === resources.pending
        && _groupObserverCtrls.get(cid) === resources.observer
        && _convChatCtrls.get(cid) === resources.controller) return true;
    retired = true; // A replaced owner cannot become current again after B settles.
    return false;
  };
  const sourceCurrent = () => ownerCurrent() && conversationStopRequests.get(cid) === stop;
  const settlementCurrent = () => ownerCurrent() && (conversationStopRequests.get(cid) === stop
    || (requestReleased && !conversationStopRequests.has(cid)));
  // Register before aborting the local stream: its synchronous callbacks may
  // settle the controller or try to drain queued work on the same stack.
  const stop = Promise.resolve().then(async () => {
    let acknowledged = false;
    try {
      if (!sourceCurrent()) return false;
      const response = await apiFetch(`/api/conversations/${encodeURIComponent(cid)}/abort`, { method: 'POST' });
      const result = await response.json();
      if (!sourceCurrent()) return false;
      if (!response.ok || result?.ok !== true) throw new Error('conversation stop was not acknowledged');
      acknowledged = true;
      // Only the acknowledged cid may lose its mounted pending continuations.
      // Latest-page reconciliation cannot reach forms loaded on older pages.
      if (cid === currentCid) {
        document.getElementById('chat-history')?.querySelectorAll(
          '.chat-input-form[data-form-continuation-pending="1"]',
        ).forEach(host => host._clearPendingContinuationAfterAbort?.(composerFence));
      }
      unconfirmedConversationStops.delete(cid);
      setGroupConversationBusy(cid, false);
      // A stopped passive observer no longer owns its subscription registry.
      // Settle only the exact pending resource captured by this stop.
      if (state && pendingConvs.get(cid) === state && state.controller !== _convChatCtrls.get(cid)) _finishStreamingMsg(cid);
    } catch (_) {
      if (!sourceCurrent()) return false;
      // The host can reject while a worker still runs. Keep the stop action
      // retryable and use authoritative history polling to recover its state.
      unconfirmedConversationStops.add(cid);
      setGroupConversationBusy(cid, true);
      startPolling(cid);
      _convLog.warn('conversation stop was not acknowledged');
      try { uiToast(t('chat.stop_failed'), { variant: 'error' }); } catch (_) {}
    } finally {
      const ownsSettlement = sourceCurrent();
      if (conversationStopRequests.get(cid) === stop) {
        conversationStopRequests.delete(cid);
        requestReleased = true;
      }
      if (ownsSettlement && settlementCurrent()) {
        if (acknowledged) _slowSwitchStopScopes.delete(cid);
        if (!acknowledged && cid === currentCid) {
          const button = document.getElementById('chat-send-btn');
          if (button) {
            button.classList.remove('aborting');
            delete button.dataset.abortingCid;
          }
        }
        _refreshTaskSurfacesAfterAbort(cid);
        _scheduleHistoryReconcileAfterStream(cid, { force: true });
        _updateConvSidebarBadge(cid, false);
        if (cid === currentCid) _updateConvSendUI(cid);
      }
    }
    // Preserve existing FIFO semantics, but never admit the next request
    // while the host is still cancelling the preceding task.
    const accepted = acknowledged && settlementCurrent();
    if (accepted) Promise.resolve(_dispatchNextQueued(cid)).catch(() => {});
    return accepted;
  });
  stop.slowSwitchScope = _captureSlowSwitchEventScope(ownerCurrent);
  stop.releaseResource = (kind, resource) => {
    if (!resource || !sourceCurrent() || resources[kind] !== resource) return false;
    resources[kind] = undefined;
    return true;
  };
  conversationStopRequests.set(cid, stop);
  _slowSwitchStopScopes.set(cid, stop.slowSwitchScope);
  _cleanupSlowSwitchForCid(cid, options);
  const pendingState = pendingConvs.get(cid);
  const state = _slowSwitchEventScopeCurrent(pendingState?.slowSwitchScope) ? pendingState : null;
  if (pendingState && !state) {
    _releaseConversationStopResource(cid, 'pending', pendingState);
    pendingConvs.delete(cid);
  }
  if (ownerController && !_slowSwitchEventScopeCurrent(ownerController.slowSwitchScope)) {
    _releaseConversationStopResource(cid, 'controller', ownerController);
    _convChatCtrls.delete(cid);
  }
  _stopRuntimeActorRecovery(cid);
  _stopGroupEventObserver(cid);
  _clearBackgroundGroupEvents(cid);
  setGroupConversationBusy(cid, false);
  if (!state) {
    _updateConvSidebarBadge(cid, false);
    _refreshTaskSurfacesAfterAbort(cid);
    if (cid === currentCid) _updateConvSendUI(cid);
    return stop;
  }
  // No-controller case: the pendingConvs entry was minted by
  // `loadConversationHistory`'s polling-rescue branch (user opened a conv
  // whose worker was started from outside this renderer — scheduled-task
  // fire, or a refresh mid-turn). There's no in-process stream to cancel;
  // the host stop request does the actual work. Drop the orphan placeholder,
  // but keep admission closed through conversationStopRequests until ack.
  if (!state.controller) {
    _releaseConversationStopResource(cid, 'pending', state);
    pendingConvs.delete(cid);
    stopPolling(cid);
    if (state.loadingEl && state.loadingEl.isConnected) state.loadingEl.remove();
    _updateConvSidebarBadge(cid, false);
    _refreshTaskSurfacesAfterAbort(cid);
    if (cid === currentCid) _updateConvSendUI(cid);
    return stop;
  }
  state.aborted = true;
  try { state.controller.abort(); } catch (_) {}
  // Repaint the sidebar badge now — `_updateConvSidebarBadge` reads
  // `state.aborted` and drops the streaming indicator immediately, rather
  // than waiting for _finishStreamingMsg (which runs only when main emits
  // `done`, often seconds later).
  _updateConvSidebarBadge(cid, false);
  if (cid === currentCid) {
    _updateConvSendUI(cid);
  }
  return stop;
}

// Release notifications come only from actual registry/pending cleanup, before
// deleting that exact resource. Registration checks latch a replacement even if
// it later leaves all slots empty before the old host acknowledgement arrives.
function _releaseConversationStopResource(cid, kind, resource) {
  if (typeof conversationStopRequests === 'undefined') return;
  conversationStopRequests.get(cid)?.releaseResource?.(kind, resource);
}

function _checkConversationStopOwner(cid) {
  if (typeof conversationStopRequests === 'undefined') return;
  const stop = conversationStopRequests.get(cid);
  if (stop) _slowSwitchEventScopeCurrent(stop.slowSwitchScope);
}

// Refresh the existing row's runtime indicator and the global running count.
// The second argument remains ignored for call-site compatibility.
function _updateConvSidebarBadge(cid, _unused) {
  _refreshConvTaskLine(cid);
  _refreshCommanderRunningChip();
  if (cid === currentCid) {
    try { _refreshChatHeader(); } catch (_) { /* not yet bound */ }
  }
}

// Rebuilt rows already render their cached runtime indicators. Refresh the
// global count/header once, avoiding repeated pendingConvs traversal.
function _refreshAllConvBadges() {
  _refreshCommanderRunningChip();
  if (currentCid) {
    try { _refreshChatHeader(); } catch (_) { /* not yet bound */ }
  }
}

// 正在执行的会话（cid 列表，COGSEED-496）。pendingConvs 是唯一数据源：侧栏行
// 流式点、左轨计数、跳转入口都读它，不另算一套。
function _runningConversationIds() {
  const ids = [];
  pendingConvs.forEach((state, cid) => {
    if (state && state.aborted) return;
    if (typeof cid === 'string' && cid) ids.push(cid);
  });
  return ids;
}

function _runningConversationTitle(cid) {
  const list = Array.isArray(conversations) ? conversations : [];
  const conv = list.find((c) => c && c.conversation_id === cid);
  const title = conv && conv.title;
  return title || t('chat.new_conv_title');
}

// 执行计数入口的点击行为（COGSEED-496）：单个任务直接进入会话，多个任务弹任务
// 列表让用户选。菜单复用共享的 showContextMenu，不新造浮层。
function _openRunningConversationMenu(ev) {
  const ids = _runningConversationIds();
  if (!ids.length) return;
  if (ids.length === 1) {
    if (typeof setView === 'function') setView('conversation', ids[0]);
    return;
  }
  if (typeof showContextMenu !== 'function') return;
  showContextMenu(ev, ids.map((cid) => ({
    label: _runningConversationTitle(cid),
    icon: 'activity',
    onClick: () => {
      if (typeof setView === 'function') setView('conversation', cid);
    },
  })));
}

// Count badge on the rail "任务" entry (specs/008-shell-rail-layout) that
// surfaces how many conversations are in flight. Source = pendingConvs Map
// (same backing store the conv-item streaming dot reads), so badge + dot stay
// in sync without a separate event channel. The full "N running" sentence is
// appended to the rail button's accessible name.
// 徽标同时是执行入口（COGSEED-496）：单个任务直接进入，多个任务弹列表；按钮渲染
// 在徽标挂载点里，样式由 .app-rail-badge 收窄成胶囊本身。
function _refreshCommanderRunningChip() {
  const mount = document.getElementById('commander-running-chip');
  if (!mount) return;
  const ids = _runningConversationIds();
  // 完整句子只进无障碍名与 title：左轨按钮只有 36px 宽，徽标里放数字。
  const spoken = t('sidebar.commander_running', { n: ids.length });
  // t() returns the raw key on miss — fall back to a neutral English form.
  const sentence = (spoken && spoken !== 'sidebar.commander_running') ? spoken : `${ids.length} running`;
  const railBtn = document.getElementById('task-nav-btn');
  const railBase = t('rail.task');
  if (!ids.length) {
    mount.hidden = true;
    if (railBtn) railBtn.setAttribute('aria-label', railBase);
    return;
  }
  if (railBtn) railBtn.setAttribute('aria-label', `${railBase} · ${sentence}`);
  const text = ids.length > 99 ? '99+' : String(ids.length);
  let btn = mount.querySelector('button');
  if (!btn) {
    mount.innerHTML = uiButton({
      label: text,
      role: 'ghost',
      size: 'sm',
      className: 'sidebar-btn-running-chip',
      attrs: { 'data-running-chip': '1', title: sentence, 'aria-label': sentence },
    });
    btn = mount.querySelector('button');
    if (btn) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        _openRunningConversationMenu(e);
      });
    }
  } else {
    const labelEl = btn.querySelector('.ui-button__label');
    if (labelEl) labelEl.textContent = text;
    else btn.textContent = text;
    if (typeof btn.setAttribute === 'function') {
      btn.setAttribute('title', sentence);
      btn.setAttribute('aria-label', sentence);
    }
  }
  mount.hidden = false;
}

if (typeof window !== 'undefined') {
  // T6: an authoritative contacts refresh has already updated persisted names
  // under the state lock. Refresh the visible roster through its normal read
  // seam; identities, routing and historical message snapshots stay unchanged.
  window.addEventListener('contacts-changed', event => {
    if (event.detail?.namesChanged && currentView === 'conversation' && currentCid) {
      void _refreshGroupMembers(currentCid, { addMissingMembers: false });
    }
  });
  const initConversationComposerControls = () => {
    _bindPermissionModeSelect();
    // 权限选择器常驻底部栏，先按安全默认值「请求批准」填好；历史加载后
    // 再由 _renderPermissionModeSelect(convMeta) 精确回填当前会话状态。
    _renderPermissionModeSelect(null);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initConversationComposerControls, { once: true });
  } else {
    initConversationComposerControls();
  }
}
