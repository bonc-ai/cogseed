// ─── chat-stream: 结构化会话事件的过程活动流（conv-core M1） ────────────────
//
// 消费主进程 conversations.sendStream 并行下发的 stream:'chat' 事件
// （chat.turn.started/completed、chat.item 五种 kind），渲染为当前回合的
// 「过程活动流」：没有外框卡片，每个动作就是一行轻量条目（图标 + 动词 +
// 目标 + 增删统计），与正文文字段按真实发生顺序交错，视觉对齐 CLI 活动
// 时间线。正文文本仍走老 delta 通道收尾渲染，本模块跳过 kind:text 的
// 最终渲染、仅在流中承接。
//
// 契约见 design/conv-core/spec.md；事件形状的事实源在主进程
// src/main/features/chat_events/schema.ts。
//
// 接入点：conversation.js `_handleStreamEvent` 的 stream:'chat' 分支调用
// window.chatStreamHandleEvent(cid, anchorEl, chatEvent, { actorId, actorName })。
// 锚点是**该 actor 自己的**消息元素（conversation.js 按 turnId 解析），
// 因此一枚徽章 / 一条活动流只属于一个 actor。

const _csLog = typeof createLogger === 'function'
  ? createLogger('chat-stream')
  : { info() {}, warn() {}, error() {} };

/** renderer i18n：本模块历史上是字面量文案，新文案走 t()，i18n 未加载
 *  （单测/极端启动序）时退回字面量，不让文案变成 key。 */
function _csT(key, fallback, vars) {
  try {
    if (typeof t === 'function') {
      const out = t(key, vars);
      if (out && out !== key) return out;
    }
  } catch (_) { /* i18n 不可用时用兜底文案 */ }
  const text = String(fallback == null ? '' : fallback);
  if (!vars || typeof vars !== 'object') return text;
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

function _csEscapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** cid+turnId → 活动流根元素。流式回合切换/视图切换时由 GC 惰性清理。 */
const _csPanels = new Map();
/** 历史重放深度：重放内部借道 chatStreamHandleEvent 喂条目，这不是 live
 *  事件——重放期间禁止运行形态升级（否则历史消息会被误标成「工作中」）。 */
let _csReplayDepth = 0;

function _csPanelKey(cid, turnId) { return `${cid}::${turnId}`; }

// ── 工具名 → 图标/动词/目标样式映射（视觉对齐 CLI：读取/编辑/运行/MCP…） ──
const _CS_TOOL_STYLES = [
  [['read_file', 'stat_file', 'ocr_file', 'read_mate_kb', 'kb_read', 'chat_read', 'office_read',
    'tool_result_read_chunk', 'kb_context', 'background_output',
    'read_cognition_status', 'cognition_ontology_query', 'ontology_graph_read', 'list_ontology_graph',
    'ontology_query', 'personal_ontology_fields', 'personal_fields_check', 'transcript_corrections_query'], 'search', '读取', 'path'],
  [['list_files', 'list_visible_files'], 'folder', '列目录', 'path'],
  [['search_files', 'grep_files', 'kb_search', 'chat_search', 'web_search',
    'tool_result_search', 'material_search', 'ask_materials', 'research_rerank', 'transcript_glossary_scan'], 'search', '搜索', 'text'],
  [['web_fetch'], 'globe', '抓取', 'text'],
  [['write_file', 'office_create', 'create_artifact', 'create_docx', 'create_pptx', 'create_xlsx', 'markdown_to_pdf', 'html_to_pdf', 'generate_image',
    'create_cognition', 'transcript_glossary_upsert', 'publish_outputs'], 'edit-pencil', '写入', 'path'],
  [['edit_file', 'office_edit', 'patch_apply',
    'edit_cognition', 'edit_cognition_skill', 'propose_skill_tree_update', 'transcript_glossary_apply'], 'edit-pencil', '编辑', 'path'],
  [['office_render'], 'globe', '渲染', 'path'],
  [['delete_file'], 'trash-2', '删除', 'path'],
  [['bash', 'exec_command', 'interactive_cli_start', 'interactive_cli_send', 'interactive_cli_read', 'interactive_cli_close'], 'terminal', '运行', 'text'],
  [['browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_screenshot'], 'globe', '浏览', 'text'],
  [['run_skill'], 'zap', '技能', 'text'],
  [['skill_search', 'skill_list'], 'zap', '技能', 'text'],
  [['call_connector_tool', 'list_connector_tools'], 'plug', 'MCP', 'mcp'],
  [['messaging_send', 'p3394_send'], 'send', '发送', 'message'],
  [['cogseed_delegate'], 'send', '派单', 'message'],
  [['cogseed_tasks', 'auto_tasks_list', 'kstar_task', 'kstar_forecast'], 'list', '任务', 'text'],
  [['p3394_peers'], 'users', '对端', 'text'],
  [['kb_list'], 'book-open', '知识库', 'text'],
  [['material_list'], 'database', '素材', 'text'],
  [['search_ability_assets'], 'search', '能力', 'text'],
  [['manage_execution_plan'], 'list-ordered', '计划', 'text'],
  [['cross_session_memory'], 'book-open', '记忆', 'text'],
  [['background_list', 'background_stop'], 'list', '后台', 'text'],
];

function _csStyleForTool(toolName) {
  const name = String(toolName || '');
  for (const [names, icon, verb, targetKind] of _CS_TOOL_STYLES) {
    if (names.includes(name)) return { icon, verb, targetKind };
  }
  return { icon: 'box', verb: '工具', targetKind: 'text', raw: true };
}

const _CS_STATE_ACTION_VERBS = new Set(['读取', '列出', '列目录', '搜索', '抓取', '写入', '编辑', '删除', '运行', '浏览', '发送', '派单', '渲染']);

function _csToolVerbLabel(verb, status, raw) {
  const label = String(verb || '工具');
  if (status === 'failed') return label;
  const action = !raw && _CS_STATE_ACTION_VERBS.has(label);
  if (status === 'inProgress') return action ? `${label}中` : `${label} 进行中`;
  return action ? `已${label}` : `${label} 已完成`;
}

function _csPlainTarget(rawSummary) {
  const text = String(rawSummary || '').trim();
  return /^[{["]/.test(text) ? '' : text;
}

/** 图标渲染委托共享 icons.js；模块单测环境缺依赖时回退为空（不阻塞渲染）。 */
function _csIco(name) {
  return typeof window !== 'undefined' && typeof window.uiIconHtml === 'function'
    ? window.uiIconHtml(name, 'cs-ico-svg') : '';
}

function _csFileIco(fileName) {
  return typeof window !== 'undefined' && typeof window.fileKindIconHtml === 'function'
    ? window.fileKindIconHtml(fileName) : '';
}

/** argsSummary（JSON 摘要字符串，可能被截断）宽松还原为参数对象。 */
function _csParseArgs(argsSummary) {
  const raw = String(argsSummary || '').trim();
  if (!raw.startsWith('{')) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : null;
  } catch { /* 截断/非完整 JSON → 字段扫描 */ }
  // 截断的 JSON 解不动：按字段名直接抠字符串值（截断的命令也能显示前段）。
  const extracted = {};
  for (const field of ['command', 'query', 'pattern', 'path', 'file_path', 'url', 'skill_id', 'peer', 'to', 'target', 'message', 'text', 'content', 'task', 'connector', 'server', 'tool']) {
    const value = _csPartialJsonField(raw, field);
    if (value) extracted[field] = value;
  }
  return Object.keys(extracted).length ? extracted : null;
}

/** 从可能被截断的 JSON 文本里抠出某个字符串字段的值。
 *  手写字符扫描 + 固定转义表（不动态拼正则/执行串）。field 调用方传白名单。 */
function _csPartialJsonField(source, field) {
  const text = String(source || '');
  const key = `"${field}"`;
  let at = text.indexOf(key);
  while (at !== -1) {
    let i = at + key.length;
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i += 1;
    if (text[i] === ':') {
      i += 1;
      while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i += 1;
      if (text[i] === '"') {
        i += 1;
        let raw = '';
        while (i < text.length && text[i] !== '"') {
          if (text[i] === '\\' && i + 1 < text.length) {
            raw += text[i] + text[i + 1];
            i += 2;
          } else {
            raw += text[i];
            i += 1;
          }
        }
        return _csUnescapeJson(raw);
      }
    }
    at = text.indexOf(key, at + key.length);
  }
  return '';
}

const _CS_ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

function _csUnescapeJson(raw) {
  if (raw.indexOf('\\') === -1) return raw;
  return raw.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/g, (m, g) => {
    if (g[0] === 'u') return String.fromCharCode(parseInt(g.slice(1), 16));
    return _CS_ESCAPES[g] || g;
  });
}

function _csFirstArg(args, keys) {
  if (!args || typeof args !== 'object') return undefined;
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

function _csFmtDur(ms) {
  // 亚秒级显示毫秒（2026-09-11：本地 CLI 工具普遍几十毫秒完成，整秒
  // 取整把真实耗时吞成"0 秒"，看起来像计时坏了——真机两轮误报）。
  const v = Math.max(0, Number(ms) || 0);
  if (v < 1000) return `${Math.round(v)}ms`;
  const total = Math.floor(v / 1000);
  if (total < 60) return `${total} 秒`;
  return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
}

/** 任务总耗时格式（交互设计 2026-09-09 修订）：整秒计数（「1 秒」「2 秒」，
 *  不带小数位）——本地发送时刻到本地收尾时刻的纯本地差值；分位为 0 时
 *  省略分。发送瞬间即显示「0 秒」起跳。 */
function _csFmtTaskDur(ms) {
  const v = Math.max(0, Number(ms) || 0);
  const sec = Math.floor(v / 1000);
  if (sec < 60) return `${sec} 秒`;
  return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
}

// ── 过程段：一段过程（思考+工具）自带摘要行与开合；模型发言到达时自动收起 ──

function _csSegmentBodyOf(seg) {
  return seg && seg.querySelector ? seg.querySelector('.cs-segment-body') : null;
}

function _csSegmentHeadOf(seg) {
  return seg && seg.querySelector ? seg.querySelector('.cs-segment-head') : null;
}

function _csSegmentLabelOf(seg) {
  return seg && seg.querySelector ? seg.querySelector('.cs-seg-label') : null;
}

function _csSetSegmentLabel(seg, text) {
  const label = _csSegmentLabelOf(seg);
  if (label) label.textContent = String(text || '');
}

function _csSegmentToolCount(seg) {
  return seg && seg.querySelectorAll ? seg.querySelectorAll('.cs-toolExecution').length : 0;
}

function _csPaintSegmentTools(seg) {
  const tools = seg && seg.querySelector ? seg.querySelector('.cs-seg-tools') : null;
  if (!tools) return;
  const count = _csSegmentToolCount(seg);
  tools.textContent = count > 0 ? `${count} 次工具调用` : '';
}

function _csSetSegmentLive(seg, live) {
  const head = _csSegmentHeadOf(seg);
  if (!head) return;
  const existing = head.querySelector('.cs-seg-live');
  if (!live) {
    if (existing) existing.remove();
    return;
  }
  if (existing) return;
  const el = document.createElement('span');
  el.className = 'cs-seg-live';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = `<span class="cs-loading-spinner">${_csIco('loader')}</span>`;
  head.insertBefore(el, head.firstChild);
}

function _csSetSegmentCollapsed(seg, collapsed) {
  const rows = _csSegmentBodyOf(seg);
  if (!seg || !rows) return;
  rows.style.display = collapsed ? 'none' : '';
  seg.dataset.csCollapsed = collapsed ? '1' : '0';
  const head = _csSegmentHeadOf(seg);
  if (head) head.setAttribute('aria-expanded', String(!collapsed));
}

function _csToggleSegment(seg) {
  if (!seg) return;
  seg.dataset.csUserToggled = '1';
  _csSetSegmentCollapsed(seg, seg.dataset.csCollapsed !== '1');
}

function _csStartSegmentTicker(seg) {
  const elapsed = seg && seg.querySelector ? seg.querySelector('.cs-seg-elapsed') : null;
  if (!elapsed) return;
  const t0 = Number(seg.dataset.csT0) || Date.now();
  seg.dataset.csT0 = String(t0);
  const paint = () => { elapsed.textContent = `用时 ${_csFmtTaskDur(Date.now() - t0)}`; };
  paint();
  if (seg._csTicker) clearInterval(seg._csTicker);
  seg._csTicker = setInterval(() => {
    if (!seg.isConnected) { clearInterval(seg._csTicker); seg._csTicker = null; return; }
    paint();
  }, 1000);
}

function _csStopSegmentTicker(seg, freeze) {
  if (!seg) return;
  if (seg._csTicker) { clearInterval(seg._csTicker); seg._csTicker = null; }
  if (!freeze) return;
  const elapsed = seg.querySelector ? seg.querySelector('.cs-seg-elapsed') : null;
  const t0 = Number(seg.dataset.csT0);
  if (elapsed && t0) elapsed.textContent = `用时 ${_csFmtTaskDur(Math.max(0, Date.now() - t0))}`;
}

function _csStopFlowTickers(flow) {
  if (!flow || typeof flow.querySelectorAll !== 'function') return;
  for (const seg of flow.querySelectorAll('.cs-segment')) _csStopSegmentTicker(seg, true);
}

// ── 回合总摘要：完成后整段过程收进一行「已完成 3m28s」开关 ─────────────────

function _csSummaryOf(flow) {
  if (!flow) return null;
  if (flow._csSummaryHead) return flow._csSummaryHead;
  return flow.querySelector ? flow.querySelector('.cs-flow-summary') : null;
}

function _csFmtSummaryDur(ms) {
  const sec = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
  if (sec < 60) return `${sec}s`;
  const rest = sec % 60;
  return rest ? `${Math.floor(sec / 60)}m${rest}s` : `${Math.floor(sec / 60)}m`;
}

function _csSetSummaryCollapsed(flow, collapsed) {
  const body = flow.querySelector('.cs-flow-body');
  if (body) body.style.display = collapsed ? 'none' : '';
  flow.dataset.csSummaryCollapsed = collapsed ? '1' : '0';
  const head = _csSummaryOf(flow);
  if (!head) return;
  head.setAttribute('aria-expanded', String(!collapsed));
  head.dataset.csCollapsed = collapsed ? '1' : '0';
}

function _csToggleSummary(flow) {
  _csSetSummaryCollapsed(flow, flow.dataset.csSummaryCollapsed !== '1');
}

function _csSetLiveCollapsed(flow, collapsed) {
  if (!flow) return;
  flow.dataset.csLiveCollapsed = collapsed ? '1' : '0';
  const body = flow.querySelector('.cs-flow-body');
  if (body) body.style.display = collapsed ? 'none' : '';
  const anchor = flow._csAnchor || flow.parentNode;
  const timer = anchor && anchor.querySelector ? anchor.querySelector('[data-role="msg-timer"]') : null;
  if (timer && timer.dataset) {
    timer.dataset.csFlowCollapsed = collapsed ? '1' : '0';
    if (timer.setAttribute) timer.setAttribute('aria-expanded', String(!collapsed));
  }
}

function _csEnterSummaryMode(flow, status, error, durationMs) {
  let head = _csSummaryOf(flow);
  if (!head) {
    head = document.createElement('div');
    head.className = 'cs-flow-summary';
    head.setAttribute('role', 'button');
    head.setAttribute('tabindex', '0');
    head.setAttribute('title', _csT('chat.stream.toggle_process', '展开/收起执行过程'));
    const label = document.createElement('span');
    label.className = 'cs-summary-label';
    const dur = document.createElement('span');
    dur.className = 'cs-summary-dur';
    head.appendChild(label);
    head.appendChild(dur);
    head.addEventListener('click', () => _csToggleSummary(flow));
    head.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      _csToggleSummary(flow);
    });
    const anchor = flow._csAnchor || flow.parentNode;
    const header = anchor && anchor.querySelector ? anchor.querySelector('.chat-msg-header') : null;
    if (header) {
      const nameEl = header.querySelector ? header.querySelector('.chat-msg-from') : null;
      const kids = Array.prototype.slice.call(header.children || []);
      const nameIdx = nameEl ? kids.indexOf(nameEl) : -1;
      header.insertBefore(head, nameIdx >= 0 ? (kids[nameIdx + 1] || null) : null);
    } else {
      flow.insertBefore(head, flow.children[0] || null);
    }
    flow._csSummaryHead = head;
  }
  const text = status === 'completed' ? _csT('chat.stream.completed', '已完成')
    : status === 'cancelled' ? _csT('chat.stream.cancelled', '已取消')
      : error ? _csT('chat.stream.failed_with', '失败：{error}', { error }) : _csT('chat.stream.failed', '失败');
  const label = head.querySelector('.cs-summary-label');
  if (label) { label.textContent = text; label.title = text; }
  const dur = head.querySelector('.cs-summary-dur');
  if (dur) dur.textContent = Number.isFinite(durationMs) ? _csFmtSummaryDur(durationMs) : '';
  head.dataset.csStatus = status;
  flow.dataset.csSummaryMode = '1';
  delete flow.dataset.csLiveCollapsed;
  _csSetSummaryCollapsed(flow, status !== 'failed');
}

function _csLeaveSummaryMode(flow) {
  if (!flow || !flow.dataset || flow.dataset.csSummaryMode !== '1') return;
  delete flow.dataset.csSummaryMode;
  const head = _csSummaryOf(flow);
  if (head) head.remove();
  delete flow._csSummaryHead;
  delete flow.dataset.csSummaryCollapsed;
  _csSetLiveCollapsed(flow, false);
  for (const seg of flow.querySelectorAll('.cs-segment')) {
    if (_csSegmentHeadOf(seg)) _csSetSegmentCollapsed(seg, true);
  }
}

function _csActiveSegment(body) {
  const seg = body && body._csActiveSegment;
  return seg && seg.parentNode === body ? seg : null;
}

function _csFollowSegment(seg) {
  const rows = _csSegmentBodyOf(seg);
  if (!rows || rows.dataset.csFollow === '0') return;
  rows._csFollowGraceUntil = Date.now() + 160;
  rows.scrollTop = rows.scrollHeight;
}

function _csFollowActiveSegment(body) {
  const active = _csActiveSegment(body);
  if (active) _csFollowSegment(active);
}

function _csBuildSegmentHead(seg, body) {
  const head = document.createElement('div');
  head.className = 'cs-segment-head';
  head.setAttribute('role', 'button');
  head.setAttribute('tabindex', '0');
  head.setAttribute('aria-expanded', 'true');
  head.setAttribute('title', _csT('chat.stream.toggle_segment', '展开/收起这段过程'));
  head.addEventListener('click', () => _csToggleSegment(seg));
  head.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    _csToggleSegment(seg);
  });
  body._csSegments = (Number(body._csSegments) || 0) + 1;
  if (body._csSegments === 1 && body._csOwner) {
    const owner = document.createElement('span');
    owner.className = 'cs-seg-owner';
    owner.textContent = _csT('chat.stream.process_owner', `${body._csOwner} 的执行过程`, { name: body._csOwner });
    head.appendChild(owner);
  }
  const label = document.createElement('span');
  label.className = 'cs-seg-label';
  label.textContent = _csT('chat.stream.processing', '正在执行中');
  head.appendChild(label);
  const tools = document.createElement('span');
  tools.className = 'cs-seg-tools';
  head.appendChild(tools);
  const elapsed = document.createElement('span');
  elapsed.className = 'cs-seg-elapsed';
  head.appendChild(elapsed);
  return head;
}

function _csCreateSegment(body) {
  const seg = document.createElement('div');
  seg.className = 'cs-segment running';
  seg.dataset.csCollapsed = '0';

  const head = _csBuildSegmentHead(seg, body);

  const rows = document.createElement('div');
  rows.className = 'cs-segment-body';
  rows.dataset.csFollow = '1';
  rows.addEventListener('scroll', () => {
    const bottom = Number(rows.scrollTop || 0) + Number(rows.clientHeight || 0)
      >= Number(rows.scrollHeight || 0) - 4;
    if (bottom) {
      rows.dataset.csFollow = '1';
      return;
    }
    if (Number(rows._csFollowGraceUntil || 0) >= Date.now()) return;
    rows.dataset.csFollow = '0';
  });

  seg.appendChild(head);
  seg.appendChild(rows);
  seg.dataset.csT0 = String(Date.now());
  body.appendChild(seg);
  if (body._csClosed === '1') {
    seg.classList.remove('running');
    seg.classList.add('done');
    _csSetSegmentLabel(seg, _csT('chat.stream.processed', '已处理'));
    return { seg, rows };
  }
  body._csActiveSegment = seg;
  _csSetSegmentLive(seg, true);
  _csStartSegmentTicker(seg);
  if (body._csCollapseByDefault === '1') _csSetSegmentCollapsed(seg, true);
  return { seg, rows };
}

function _csEnsureSegmentRows(body) {
  const active = _csActiveSegment(body);
  if (active) {
    const rows = _csSegmentBodyOf(active);
    if (rows) return { seg: active, rows };
  }
  return _csCreateSegment(body);
}

function _csIsSingleThinkSegment(seg) {
  const rows = _csSegmentBodyOf(seg);
  if (!rows || rows.children.length !== 1) return false;
  const only = rows.children[0];
  return !!(only && only.classList && only.classList.contains('cs-row-think'));
}

function _csDropHeadIfSingleThink(seg) {
  if (!seg || !_csIsSingleThinkSegment(seg)) return;
  const head = _csSegmentHeadOf(seg);
  if (head) head.remove();
  _csSetSegmentCollapsed(seg, false);
}

function _csCloseActiveSegment(body, label) {
  const seg = _csActiveSegment(body);
  if (!seg) return;
  _csStopSegmentTicker(seg, true);
  _csSetSegmentLive(seg, false);
  seg.classList.remove('running');
  seg.classList.add('done');
  _csSetSegmentLabel(seg, label || _csT('chat.stream.processed', '已处理'));
  if (seg.dataset.csUserToggled !== '1') _csSetSegmentCollapsed(seg, true);
  _csDropHeadIfSingleThink(seg);
  body._csActiveSegment = null;
  body._csActiveToolGroup = null;
}

function _csExpandActiveSegment(flow) {
  if (!flow || !flow.dataset) return;
  if (flow.dataset.csLiveCollapsed === '1') _csSetLiveCollapsed(flow, false);
  if (flow.dataset.csSummaryMode === '1') {
    _csSetSummaryCollapsed(flow, false);
    return;
  }
  const body = flow && flow.querySelector ? flow.querySelector('.cs-flow-body') : null;
  const seg = body && _csActiveSegment(body);
  if (seg && seg.dataset.csCollapsed === '1') _csSetSegmentCollapsed(seg, false);
}

function _csUpdateRunningLabel(flow, label) {
  const body = flow && flow.querySelector ? flow.querySelector('.cs-flow-body') : null;
  const seg = body && _csActiveSegment(body);
  if (!seg || !label) return;
  _csSetSegmentLabel(seg, String(label));
}

function _csUpgradeFlowForLive(flow) {
  if (!flow) return;
  if (_csReplayDepth > 0) return;
  if (flow.dataset.csTerminal === '1') return;
  if (flow.dataset.csHandedOff === '1') return;
  _csLeaveSummaryMode(flow);
  delete flow.dataset.csStatus;
  if (!flow.classList.contains('running')) {
    flow.classList.remove('done', 'failed', 'cancelled');
    flow.classList.add('running');
  }
  const flowBody = flow.querySelector('.cs-flow-body');
  if (flowBody) delete flowBody._csClosed;
  if (flow.dataset.csLiveUpgraded === '1') return;
  flow.dataset.csLiveUpgraded = '1';
  const body = flow.querySelector('.cs-flow-body');
  const segs = body && typeof body.querySelectorAll === 'function'
    ? body.querySelectorAll('.cs-segment') : [];
  const last = segs[segs.length - 1];
  if (!last || last.dataset.csUserToggled === '1') return;
  if (last.dataset.csCollapsed !== '1' && _csSegmentHeadOf(last)) return;
  delete last.dataset.csStatus;
  last.classList.remove('done');
  last.classList.add('running');
  if (!_csSegmentHeadOf(last)) {
    const restored = _csBuildSegmentHead(last, body);
    last.insertBefore(restored, last.firstChild || null);
    _csPaintSegmentTools(last);
  }
  _csSetSegmentCollapsed(last, false);
  _csSetSegmentLabel(last, _csT('chat.stream.processing', '正在执行中'));
  _csSetSegmentLive(last, true);
  _csStartSegmentTicker(last);
  body._csActiveSegment = last;
}

function _csSpeechAppend(body, node) {
  body.appendChild(node);
  return node;
}

function _csSpeechLast(body) {
  const nodes = Array.from(body.children || []);
  return nodes[nodes.length - 1] || null;
}

function _csProcessLast(body) {
  const seg = _csActiveSegment(body);
  const rows = seg ? _csSegmentBodyOf(seg) : null;
  const nodes = Array.from(rows ? rows.children : []);
  return nodes[nodes.length - 1] || null;
}

function _csCreateFlow(cid, turnId, opts) {
  const flow = document.createElement('div');
  flow.className = 'cs-flow running';
  flow.dataset.csTurn = turnId;
  if (cid) flow.dataset.csCid = cid;
  if (opts && opts.actorId) flow.dataset.csActor = String(opts.actorId);
  if (opts && opts.anchor) flow._csAnchor = opts.anchor;

  const body = document.createElement('div');
  body.className = 'cs-flow-body';
  body._csOwner = (opts && opts.actorName) ? String(opts.actorName).trim() : '';
  body._csCollapseByDefault = (opts && opts.collapseByDefault) ? '1' : '0';
  flow.appendChild(body);

  if (!(opts && opts.noStatus)) {
    const loading = document.createElement('div');
    loading.className = 'cs-loading';
    loading.innerHTML = `<span class="cs-loading-spinner">${_csIco('loader')}</span>`;
    body.appendChild(loading);
  }
  return flow;
}

function _csRemoveFlow(flow) {
  if (!flow) return;
  _csStopFlowTickers(flow);
  const head = flow._csSummaryHead;
  if (head) head.remove();
  flow.remove();
}

function _csBubbleLooksEmpty(bubble) {
  if (!bubble) return false;
  if (String(bubble.textContent || '').trim()) return false;
  // 有可见媒体/结构块不算空（避免误伤带隐藏骨架的消息）。
  return !bubble.querySelector('img, video, audio, iframe, canvas, svg, pre, code, blockquote, table, ul, ol, hr, .chat-attachments, .chat-artifacts, .chat-plan-announce, .chat-reference-bundle, .recall-citations');
}

function _csEnsureFlow(cid, anchor, turnId, opts) {
  const key = _csPanelKey(cid, turnId);
  let flow = _csPanels.get(key);
  // 复用判定（真机踩坑 2026-09-08 两轮）：仅判 isConnected 不够——历史渲染
  // 在尚未挂入文档的 msgDiv 上重放，首轮建的流未 connected，后续每条
  // chatItem 都被判「流不在」而各自新建（12:12 一条消息 14 个幽灵面板事故）。
  // 「connected 或就在本 anchor 消息树内」都算活着：同一消息树里已注册的流
  // 就是可复用的那条，与它在不在文档无关。
  if (flow && (flow.isConnected || !!(anchor && anchor.contains && anchor.contains(flow)))) {
    return { flow, body: flow.querySelector('.cs-flow-body') };
  }
  // 发送即起计的 pending 流接管（交互设计 2026-09-09 需求：计时器在发送
  // 那一刻出现，不等模型首事件）：prewarm 建的流挂在同一 anchor 消息树
  // 内、以占位 turnId 注册——真 turnId 的首条事件到达时迁移 key 并转正。
  if (!flow && anchor) {
    for (const [pendingKey, pendingFlow] of _csPanels.entries()) {
      if (pendingFlow.dataset.csPending !== '1') continue;
      if (!(anchor.contains && anchor.contains(pendingFlow))) continue;
      _csPanels.delete(pendingKey);
      pendingFlow.dataset.csPending = '';
      pendingFlow.dataset.csTurn = turnId;
      _csPanels.set(key, pendingFlow);
      return { flow: pendingFlow, body: pendingFlow.querySelector('.cs-flow-body') };
    }
  }
  // 注册表残留清理（真机踩坑 2026-09-08）：同 key 的 disconnected 旧流
  // 先从注册表移除，防止 size 膀胀与惰性清理误删活跃流；不调用
  // _csRemoveFlow（旧 DOM 已销毁，重复 remove 无害但多余）。
  if (flow) _csPanels.delete(key);
  flow = _csCreateFlow(cid, turnId, { ...opts, anchor });
  // 活动流挂在消息元素内部：消息头（cogseed 图标/名字）之后、正文容器
  // 之前——过程是消息的组成部分（图标下、正文上），执行中与完成态
  // 同位，收尾无需再移动。流式占位与历史渲染的消息结构都取
  // .chat-bubble（正文容器）为锚；查不到时退到消息末尾。
  const bubble = anchor && anchor.querySelector
    ? anchor.querySelector('.chat-bubble, [data-role="final"]') : null;
  if (bubble) anchor.insertBefore(flow, bubble);
  else if (anchor && anchor.appendChild) anchor.appendChild(flow);
  // 老 liveness strip（执行中…+计时+三点动画）与头部徽章职责重复：flow
  // 一出现就让它退场——activityDone 让它的计时器自清、后续更新早退。
  const legacyActivity = anchor.querySelector
    ? anchor.querySelector('[data-role="activity"]') : null;
  if (legacyActivity) {
    legacyActivity.style.display = 'none';
    anchor.dataset.activityDone = '1';
  }
  // 占位气泡里的三点打字动画同理（flow 已在跑，三点是重复活性指示）。
  const legacyThinking = bubble && bubble.querySelector
    ? bubble.querySelector('.stream-thinking') : null;
  if (legacyThinking) legacyThinking.style.display = 'none';
  // 运行中正文都在时间线里：气泡此时是空的，把空底条藏掉（视觉对齐 CLI：
  // 运行中没有空泡壳），收尾交回正文时恢复。
  if (bubble && _csBubbleLooksEmpty(bubble)) {
    bubble.style.display = 'none';
    flow.dataset.csBubbleHidden = '1';
  }
  _csPanels.set(key, flow);
  // 惰性清理：超过 40 个流时丢最老的已完成流，防长会话 DOM 无界。
  if (_csPanels.size > 40) {
    const firstKey = _csPanels.keys().next().value;
    const oldest = _csPanels.get(firstKey);
    if (oldest && !oldest.classList.contains('running')) {
      _csRemoveFlow(oldest);
      _csPanels.delete(firstKey);
    }
  }
  return { flow, body: flow.querySelector('.cs-flow-body') };
}

/** 回合终态：徽章定格为「已完成 总时长」（历史无数据只显示已完成），
 *  停止按钮撤除，计时器停止；收起开关保留（点击可开合时间线）。
 *  opts.replay：历史重放收尾的"按持久化数据看已完成"——不设 csTerminal，
 *  因为该回合可能其实仍在运行（切回运行中会话），live 事件到达要能复活；
 *  只有收到过 live 终态事件（turn.completed 等）的流才永久挡复活。 */
function _csSetFlowState(flow, status, error, endedAtMs, opts) {
  if (!(opts && opts.replay)) flow.dataset.csTerminal = '1';
  flow.classList.remove('running', 'done', 'failed', 'cancelled');
  if (status === 'completed' || status === 'failed' || status === 'cancelled') {
    delete flow.dataset.csStatus;
    flow.classList.add(status === 'completed' ? 'done' : status);
  } else {
    flow.dataset.csStatus = status;
  }
  _csStopFlowTickers(flow);
  const loading = flow.querySelector('.cs-loading');
  if (loading) loading.remove();
  const body = flow.querySelector('.cs-flow-body');
  if (body) body._csClosed = '1';
  const active = body && _csActiveSegment(body);
  if (active) {
    _csSetSegmentLive(active, false);
    active.classList.remove('running');
    if (status === 'completed') {
      active.classList.add('done');
      _csSetSegmentLabel(active, _csT('chat.stream.processed', '已处理'));
      if (active.dataset.csUserToggled !== '1') _csSetSegmentCollapsed(active, true);
      _csDropHeadIfSingleThink(active);
      body._csActiveSegment = null;
    } else if (status === 'failed') {
      active.classList.add('failed');
      _csSetSegmentLabel(active, error ? _csT('chat.stream.failed_with', '失败：{error}', { error }) : _csT('chat.stream.failed', '失败'));
      body._csActiveSegment = null;
    } else if (status === 'cancelled') {
      active.classList.add('cancelled');
      _csSetSegmentLabel(active, _csT('chat.stream.cancelled', '已取消'));
      body._csActiveSegment = null;
    } else {
      active.dataset.csStatus = 'waiting_input';
      _csSetSegmentLabel(active, _csT('chat.stream_waiting_input', '等待确认'));
    }
  }
  if (opts && (opts.replay || opts.collapse)) {
    for (const seg of flow.querySelectorAll('.cs-segment')) {
      if (_csSegmentHeadOf(seg)) _csSetSegmentCollapsed(seg, true);
      const elapsed = seg.querySelector('.cs-seg-elapsed');
      if (elapsed) elapsed.textContent = '';
      delete seg.dataset.csT0;
    }
  }
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') return;
  if (status === 'completed' && (!body || !body.children.length)) {
    for (const [key, mapped] of Array.from(_csPanels.entries())) {
      if (mapped === flow) _csPanels.delete(key);
    }
    _csRemoveFlow(flow);
    return;
  }
  const t0 = Number(flow.dataset.csT0);
  let endMs = Number.isFinite(endedAtMs) ? Number(endedAtMs) : NaN;
  if (!Number.isFinite(endMs) && !(opts && (opts.replay || opts.collapse))) endMs = Date.now();
  const durationMs = Number.isFinite(t0) && Number.isFinite(endMs) ? Math.max(0, endMs - t0) : NaN;
  _csEnterSummaryMode(flow, status, error, durationMs);
}

function _csApplyFlowOwner(flow, opts) {
  if (!flow) return;
  if (opts && opts.actorId && !flow.dataset.csActor) flow.dataset.csActor = String(opts.actorId);
  const body = flow.querySelector ? flow.querySelector('.cs-flow-body') : null;
  if (!body) return;
  const owner = (opts && opts.actorName) ? String(opts.actorName).trim() : '';
  if (!owner || body._csOwner) return;
  body._csOwner = owner;
  const first = body.querySelector ? body.querySelector('.cs-segment') : null;
  const head = first ? _csSegmentHeadOf(first) : null;
  if (!head || head.querySelector('.cs-seg-owner')) return;
  const ownerEl = document.createElement('span');
  ownerEl.className = 'cs-seg-owner';
  ownerEl.textContent = _csT('chat.stream.process_owner', `${owner} 的执行过程`, { name: owner });
  head.insertBefore(ownerEl, head.firstChild);
}

/** 交出话权（2026-10-13 需求 A）：commander 把 floor 交给某个 agent 后，它的
 *  回合还没结束（R-11 等齐汇报），但此刻它没有在跑——必须立刻终态化，否则
 *  主 Agent 与 worker 同时显示运行态，看起来像两个执行。
 *  只冻结「运行中且不是新 floor」的流：新 floor 的 actor 自己不动。
 *  「运行指示 = 当前持有 floor」——话权回到该 actor 时由
 *  `_csResumeFromHandoff` 复活，所以这里不写 csTerminal（那是真终态）。 */
function _csMarkHandedOff(flow) {
  if (!flow || flow.dataset.csTerminal === '1' || flow.dataset.csHandedOff === '1') return;
  flow.dataset.csHandedOff = '1';
  flow.classList.remove('running', 'failed', 'cancelled');
  flow.classList.add('done');
  _csStopFlowTickers(flow);
  const loading = flow.querySelector('.cs-loading');
  if (loading) loading.remove();
  const body = flow.querySelector('.cs-flow-body');
  if (body) body._csClosed = '1';
  const active = body && _csActiveSegment(body);
  if (active) {
    _csSetSegmentLive(active, false);
    active.classList.remove('running');
    active.classList.add('done');
    _csSetSegmentLabel(active, _csT('chat.stream.handed_off', '已移交'));
    _csSetSegmentCollapsed(active, true);
    body._csActiveSegment = null;
  }
}

function _csResumeFromHandoff(flow) {
  if (!flow || flow.dataset.csHandedOff !== '1') return;
  if (flow.dataset.csTerminal === '1') return;
  delete flow.dataset.csHandedOff;
  const body = flow.querySelector('.cs-flow-body');
  if (body) delete body._csClosed;
  if (!flow.classList.contains('running')) {
    flow.classList.remove('done', 'failed', 'cancelled');
    flow.classList.add('running');
  }
}

window.chatStreamYieldFloor = function chatStreamYieldFloor(cid, floorActorId) {
  const floor = String(floorActorId || '');
  if (!cid || !floor) return;
  for (const [key, flow] of Array.from(_csPanels.entries())) {
    if (!key.startsWith(`${cid}::`)) continue;
    const actor = String(flow.dataset.csActor || '');
    if (actor && actor === floor) {
      _csResumeFromHandoff(flow);
      continue;
    }
    if (!flow.classList.contains('running')) continue;
    _csMarkHandedOff(flow);
  }
};

// ── 行渲染（无边框：一行一动作） ──────────────────────────────────────────

function _csActiveToolGroup(body) {
  const group = body && body._csActiveToolGroup;
  if (!group || group.dataset.csToolGroupOpen !== '1' || !body.contains(group)) return null;
  return group;
}

/** 非工具条目（思考/正文/文件变更/usage）一到，工具组就结束：
 *  下一批工具必须另起一组，不能跨模型步合并。 */
function _csCloseToolGroup(body) {
  const group = body && body._csActiveToolGroup;
  if (!group) return;
  group.dataset.csToolGroupOpen = '0';
  body._csActiveToolGroup = null;
}

/** 组头只在一批里出现多个工具时显示「并行 N 个工具」；单工具保持原样。
 *  所有工具都结束后关闭本组，之后开始的工具另起一组。 */
function _csRefreshToolGroup(group) {
  if (!group) return;
  const rows = group.querySelectorAll('.cs-toolExecution');
  const head = group.querySelector('.cs-tool-group-head');
  if (head) head.textContent = rows.length > 1 ? `并行 ${rows.length} 个工具` : '';
  // NodeList 没有 Array.prototype.some；真机（非测试 stub）必须转数组。
  const active = Array.from(rows).some((row) => row.dataset.csToolStatus !== 'completed' && row.dataset.csToolStatus !== 'failed');
  if (!active) {
    group.dataset.csToolGroupOpen = '0';
    const body = group._csOwnerBody;
    if (body && body._csActiveToolGroup === group) body._csActiveToolGroup = null;
  }
}

function _csEnsureItemRow(body, itemId, kind) {
  let row = body.querySelector(`[data-cs-item="${CSS.escape(itemId)}"]`);
  if (row) return row;
  if (kind !== 'toolExecution') _csCloseToolGroup(body);
  let host = body;
  let seg = null;
  let rows = null;
  if (kind === 'toolExecution') {
    const ensured = _csEnsureSegmentRows(body);
    seg = ensured.seg;
    rows = ensured.rows;
    let group = _csActiveToolGroup(body);
    if (!group) {
      group = document.createElement('div');
      group.className = 'cs-tool-group';
      group.dataset.csToolGroupOpen = '1';
      group._csOwnerBody = body;
      const head = document.createElement('div');
      head.className = 'cs-tool-group-head';
      const groupRows = document.createElement('div');
      groupRows.className = 'cs-tool-group-body';
      group.appendChild(head);
      group.appendChild(groupRows);
      rows.appendChild(group);
      body._csActiveToolGroup = group;
    }
    host = group.querySelector('.cs-tool-group-body') || group;
  } else if (kind === 'fileChange') {
    const ensured = _csEnsureSegmentRows(body);
    seg = ensured.seg;
    host = ensured.rows;
  }
  // cs-row 提供行布局基座（flex/间距/hover）；cs-{kind} 供测试与定制区分。
  row = document.createElement('div');
  row.className = `cs-row cs-item cs-${kind}`;
  row.dataset.csItem = itemId;
  if (host === body) _csSpeechAppend(body, row);
  else host.appendChild(row);
  if (kind === 'toolExecution') {
    _csRefreshToolGroup(host.parentNode);
    if (seg) _csPaintSegmentTools(seg);
  }
  return row;
}

/** 彩色文件类型图标（icons.js 的文件族），外包一层定位 span；无依赖时省略。 */
function _csFileIcoSpan(fileName) {
  const svg = _csFileIco(fileName);
  return svg ? `<span class="cs-file-ico">${svg}</span>` : '';
}

/** 目标片段：路径类 → 彩色文件图标 + 文件名 + 目录（均等宽、可截断）；
 *  MCP → 服务名 · 工具名；发送类 → 对端：消息摘要；其余 → 单行等宽摘要。 */
function _csTargetHtml(targetKind, args, rawSummary) {
  if (targetKind === 'mcp') {
    const server = _csFirstArg(args, ['connector', 'server', 'server_name', 'name'])
      || _csPlainTarget(rawSummary);
    const tool = _csFirstArg(args, ['tool', 'tool_name', 'method']);
    return `<span class="cs-file-name">${_csEscapeHtml(server)}</span>`
      + (tool ? `<span class="cs-row-dim">· ${_csEscapeHtml(tool)}</span>` : '');
  }
  if (targetKind === 'message') {
    // 发送/派单：给"用户视角"的目标感——→ 对端：消息前段（而非原始 JSON）。
    const peer = _csFirstArg(args, ['peer', 'to', 'target', 'agent', 'agent_name', 'agent_id', 'recipient']);
    const text = _csFirstArg(args, ['message', 'text', 'content', 'task', 'prompt']);
    const peerPart = peer ? `<span class="cs-file-name">→ ${_csEscapeHtml(peer)}</span>` : '';
    const fallback = _csPlainTarget(rawSummary);
    const bodyPart = text
      ? `<span class="cs-target">${_csEscapeHtml(text)}</span>`
      : (fallback ? `<span class="cs-target">${_csEscapeHtml(fallback)}</span>` : '');
    return peerPart + bodyPart;
  }
  const path = _csFirstArg(args, ['path', 'file_path', 'filePath', 'file']);
  if (path && (targetKind === 'path' || /[\\/]/.test(path))) {
    const sep = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    const base = sep >= 0 ? path.slice(sep + 1) : path;
    const dir = sep >= 0 ? path.slice(0, sep) : '';
    return `${_csFileIcoSpan(base)}`
      + `<span class="cs-file-name" title="${_csEscapeHtml(path)}">${_csEscapeHtml(base)}</span>`
      + (dir ? `<span class="cs-file-dir">${_csEscapeHtml(dir)}</span>` : '');
  }
  const text = _csFirstArg(args, ['command', 'query', 'pattern', 'url', 'skill_id', 'subject', 'requirementId', 'ref', 'topic', 'keyword', 'goal']);
  const shown = text || _csPlainTarget(rawSummary);
  return shown ? `<span class="cs-target" title="${_csEscapeHtml(shown)}">${_csEscapeHtml(shown)}</span>` : '';
}

/** fileChange diff → +N/−N 统计（与行内统计同源：行前缀计数）。 */
function _csDiffStats(diff) {
  let adds = 0;
  let dels = 0;
  for (const line of String(diff || '').split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) adds += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) dels += 1;
  }
  return { adds, dels };
}

function _csRenderToolRow(row, payload, status) {
  const p = payload || {};
  // 事件按相位增量到达：start 带参数、progress 带 message、end 带输出/错误
  // （end 不带 arguments！）。dataset 累积已见字段——后到相位重绘时不得把
  // start 的目标抹掉，否则行会退化成光秃秃的动词（真机踩过的坑）。
  if (p.argsSummary) row.dataset.csArgs = String(p.argsSummary);
  if (p.output) row.dataset.csOut = String(p.output);
  const argsSummary = p.argsSummary || row.dataset.csArgs || '';
  const output = p.output || row.dataset.csOut || '';
  const args = _csParseArgs(argsSummary);
  const style = _csStyleForTool(p.toolName);
  const failed = status === 'failed';
  const target = _csTargetHtml(style.targetKind, args, argsSummary);
  const hover = [p.toolName, argsSummary].filter(Boolean).join(' ');
  // 工具耗时不再显示（2026-09-11 需求变更）：本地 CLI 工具普遍毫秒级完成，
  // 数字信息量低还占行宽；timing 数据仍随条目保留，需要时悬停/调试可查。
  // 行 = 一行内联摘要（cs-row-line）+ 块级展开区（错误/输出，点行开合）。
  const verbText = _csToolVerbLabel(style.verb, status, !!style.raw);
  const line = [
    `<span class="cs-ico${failed ? ' failed' : ''}">${_csIco(style.icon)}</span>`,
    `<span class="cs-verb${failed ? ' failed' : ''}${style.raw ? ' raw' : ''}">${_csEscapeHtml(verbText)}</span>`,
    target,
  ];
  const blocks = [];
  if (p.error) blocks.push(`<div class="cs-row-error">${_csEscapeHtml(p.error)}</div>`);
  if (output) blocks.push(`<div class="cs-row-out"><pre>${_csEscapeHtml(output)}</pre></div>`);
  row.innerHTML = `<div class="cs-row-line">${line.join('')}</div>${blocks.join('')}`;
  if (hover) row.title = hover;
  if (!row.dataset.csClickBound) {
    row.dataset.csClickBound = '1';
    row.addEventListener('click', () => {
      row.classList.toggle('cs-open');
    });
  }
  row.dataset.csToolStatus = String(status || '');
  const group = row.closest ? row.closest('.cs-tool-group') : null;
  if (group) _csRefreshToolGroup(group);
}

function _csRenderDiffRow(row, payload) {
  const p = payload || {};
  const diff = String(p.diff || '');
  const { adds, dels } = _csDiffStats(diff);
  const sep = Math.max(String(p.filePath || '').lastIndexOf('/'), String(p.filePath || '').lastIndexOf('\\'));
  const base = sep >= 0 ? String(p.filePath).slice(sep + 1) : String(p.filePath || '');
  const dir = sep >= 0 ? String(p.filePath).slice(0, sep) : '';
  const lines = diff.split('\n').slice(0, 400).map((line) => {
    const cls = line.startsWith('+') && !line.startsWith('+++') ? 'add'
      : line.startsWith('-') && !line.startsWith('---') ? 'del' : 'ctx';
    return `<span class="cs-diff-line ${cls}">${_csEscapeHtml(line)}</span>`;
  }).join('');
  row.innerHTML = `
    <div class="cs-row-line">
      <span class="cs-ico">${_csIco('edit-pencil')}</span>
      <span class="cs-verb">编辑</span>
      ${_csFileIcoSpan(base)}
      <span class="cs-file-name" title="${_csEscapeHtml(p.filePath || '')}">${_csEscapeHtml(base)}</span>
      ${dir ? `<span class="cs-file-dir">${_csEscapeHtml(dir)}</span>` : ''}
      ${adds ? `<span class="cs-add">+${adds}</span>` : ''}
      ${dels ? `<span class="cs-del">−${dels}</span>` : ''}
    </div>
    ${diff ? `<div class="cs-diff-body">${lines}</div>` : ''}`;
  if (!row.dataset.csClickBound) {
    row.dataset.csClickBound = '1';
    row.addEventListener('click', () => {
      row.classList.toggle('cs-open');
    });
  }
}

// ── 思考行（合并连续片段为一行，收行时结算时长） ──────────────────────────

function _csThinkDurText(row) {
  // 运行中：实时秒数推进（PRD FR-5「进行中显示 …s」）；结束时定格实测值。
  // 无 t0（历史重放无计时锚点）运行中只显示省略号——不编造时长。
  if (row.dataset.csClosed !== '1') {
    const t0 = Number(row.dataset.csT0);
    return t0 ? `· ${_csFmtDur(Date.now() - t0)}` : '…';
  }
  const t0 = Number(row.dataset.csT0);
  if (!t0 || !row.dataset.csDur) return '';
  return `· ${_csFmtDur(Number(row.dataset.csDur))}`;
}
// 注：重放推导计时（历史思考行时长）在 chatItem 重放循环里按
// 「上一锚点→下一锚点」窗口写回 csT0/csDur——见该处的推导注释。

/** 思考行摘要（对齐 DeepSeek Harness 的 reasoning disclosure）：
 *  收起时只留一行——运行中取最后一个非空行（当前想到哪），收行取首行
 *  （「这段在想什么」，而不是结尾）；去掉 ** 标记，截断交给 CSS 省略号。 */
function _csThinkSummary(text, running) {
  const plain = String(text || '').replaceAll('**', '');
  const lines = plain.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  return running ? lines[lines.length - 1] : lines[0];
}

/** 开合思考全文：行本身是 disclosure 开关（点击 / Enter / Space）。 */
function _csToggleThinkRow(row) {
  row.classList.toggle('cs-open');
  const open = row.classList.contains('cs-open');
  const line = row._csThink && row._csThink.line;
  if (line) line.setAttribute('aria-expanded', open ? 'true' : 'false');
}

/** 建一次结构，之后只改文本节点：增量到达时重建 innerHTML 会把扫光
 *  动画每帧重置，表现为一直闪在左端。 */
function _csBuildThinkRow(row) {
  const line = document.createElement('div');
  line.className = 'cs-row-line cs-think-head';
  line.setAttribute('role', 'button');
  line.setAttribute('tabindex', '0');
  line.setAttribute('aria-expanded', 'false');

  // 悬停把思考图标换成开合箭头（DSH 的 leading 行为）。
  const ico = document.createElement('span');
  ico.className = 'cs-ico cs-think-ico';
  ico.innerHTML = `<span class="cs-think-ico-idle">${_csIco('brain-circuit')}</span>`
    + `<span class="cs-think-ico-chevron">${_csIco('chevron-down')}</span>`;

  const verb = document.createElement('span');
  verb.className = 'cs-verb';
  verb.textContent = '思考';

  const dur = document.createElement('span');
  dur.className = 'cs-row-dim cs-think-dur';

  const sep = document.createElement('span');
  sep.className = 'cs-think-sep';
  sep.setAttribute('aria-hidden', 'true');

  const live = document.createElement('span');
  live.className = 'cs-think-live';
  const liveText = document.createElement('span');
  liveText.className = 'cs-think-live-text';
  // 扫光层：同一段摘要用亮色再画一遍，mask 只露出扫过的一条带（DSH 同款）。
  const shimmer = document.createElement('span');
  shimmer.className = 'cs-think-shimmer';
  shimmer.setAttribute('aria-hidden', 'true');
  const sweep = document.createElement('span');
  sweep.className = 'cs-think-shimmer-sweep';
  const sweepText = document.createElement('span');
  sweepText.className = 'cs-think-sweep-text';
  sweep.appendChild(sweepText);
  shimmer.appendChild(sweep);
  live.appendChild(liveText);
  live.appendChild(shimmer);

  line.appendChild(ico);
  line.appendChild(verb);
  line.appendChild(dur);
  line.appendChild(sep);
  line.appendChild(live);

  const body = document.createElement('div');
  body.className = 'cs-think-full';

  row.appendChild(line);
  row.appendChild(body);
  return { line, dur, verb, live, liveText, sweepText, body };
}

/** 多段思考按发生顺序标号；只有一段时保持「思考」。整轮耗时在徽章上，
 *  避免把第一段思考的时长误读成整轮时长。 */
function _csRefreshThinkLabels(body) {
  const rows = body && typeof body.querySelectorAll === 'function'
    ? body.querySelectorAll('.cs-row-think')
    : [];
  rows.forEach((row, index) => {
    const verb = row._csThink && row._csThink.verb;
    if (!verb) return;
    const base = row.dataset.csClosed === '1' ? '已思考' : '思考中';
    verb.textContent = rows.length > 1 ? `${base} ${index + 1}` : base;
  });
}

function _csRenderThinkRow(row) {
  const full = String(row.dataset.csFull || '');
  const running = row.dataset.csClosed !== '1';
  if (!row._csThink) row._csThink = _csBuildThinkRow(row);
  const parts = row._csThink;
  const summary = _csThinkSummary(full, running);
  parts.dur.textContent = _csThinkDurText(row);
  parts.liveText.textContent = summary;
  parts.sweepText.textContent = summary;
  parts.body.textContent = full;
  if (running) {
    parts.live.dataset.streaming = '1';
    // 当前正在流式的思考行：标记给高亮/扫光使用。
    row.dataset.csLive = '1';
  } else {
    delete parts.live.dataset.streaming;
    delete row.dataset.csLive;
  }
}

/** 文字段实时 markdown 渲染（交互设计 2026-09-08：流式期间 # ** 等符号裸露）。
 *  rAF 节流逐段渲染；renderer 不可用（测试 stub）退化为纯文本。渲染失败
 *  静默回退 textContent，正文永不丢。 */
function _csPaintTextSeg(seg) {
  const paint = () => {
    // 帧内读最新文本，不在调度前抓快照（真机 09-12 截断事故：窗口遮挡/
    // 后台节流时 rAF 不跑，一段叙述的增量全落在同一待刷帧里——快照读在
    // 调度前只会画出第一个增量那一刻的前缀（如「我先」），后续增量被
    // _csSegRaf 吞掉且帧内不重读，中间叙述就永久停在旧前缀）。
    const raw = seg.dataset.csSeg || '';
    if (typeof renderMarkdownFull === 'function') {
      try {
        seg.innerHTML = `<div class="markdown-body">${renderMarkdownFull(raw)}</div>`;
        return;
      } catch (_) { /* 回退纯文本 */ }
    }
    seg.textContent = raw;
  };
  if (typeof requestAnimationFrame === 'function') {
    if (seg._csSegRaf) return;
    seg._csSegRaf = true;
    requestAnimationFrame(() => { seg._csSegRaf = false; paint(); });
  } else {
    paint();
  }
}

/** 旧回合曾把历史压缩状态写进 reasoning（投影缺陷，已修）；重放时剥掉
 *  这些宿主状态短语，折叠摘要才显示模型真实思考而不是“正在整理历史上下文”。 */
let _csHostStatusRe = null;
function _csStripHostStatus(text) {
  if (!_csHostStatusRe) {
    const phrases = [
      _csT('chat.stream.context_history_start', '正在整理历史上下文'),
      _csT('chat.stream.context_history_done', '历史上下文整理完成'),
      // 旧数据可能来自其它界面语言，固定中文原文一并剥除。
      '正在整理历史上下文',
      '历史上下文整理完成',
    ];
    const escaped = Array.from(new Set(phrases)).filter(Boolean)
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    _csHostStatusRe = new RegExp(
      `(?:${escaped.join('|')}|compacted\\s+\\d+→\\d+\\s+tokens)\\.{0,3}`,
      'g',
    );
  }
  return String(text || '').replace(_csHostStatusRe, '');
}

/** 追加思考片段：最近一行思考行仍开着就续写，否则新开一行。 */
function _csAppendReasoning(body, text) {
  const clean = _csStripHostStatus(text);
  if (!clean) return null;
  let row = null;
  const last = _csProcessLast(body);
  if (last && String(last.className || '').includes('cs-row-think') && last.dataset.csClosed !== '1') {
    row = last;
  } else {
    row = document.createElement('div');
    row.className = 'cs-row cs-row-think';
    row.dataset.csT0 = String(Date.now());
    // 行即 disclosure：点击/Enter/Space 开合全文；正文里点（选词）不收起。
    row.addEventListener('click', (e) => {
      const bodyEl = row._csThink && row._csThink.body;
      if (bodyEl && e && e.target && (e.target === bodyEl
        || (typeof bodyEl.contains === 'function' && bodyEl.contains(e.target)))) return;
      _csToggleThinkRow(row);
    });
    row.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      _csToggleThinkRow(row);
    });
    const ensured = _csEnsureSegmentRows(body);
    ensured.rows.appendChild(row);
  }
  row.dataset.csFull = (row.dataset.csFull || '') + clean;
  _csRenderThinkRow(row);
  _csRefreshThinkLabels(body);
  const seg = row.closest ? row.closest('.cs-segment') : null;
  if (seg) _csFollowSegment(seg);
  return row;
}

/** 收思考行：结算时长。endAtMs 提供时（重放推导：下一带时间条目/回合
 *  终点的权威时刻）优先用它——重放行的 csT0 是加载墙钟而非真实起点，
 *  墙钟差是假时长；真实起点 = 终点 - 推导窗。无任何计时数据只定稿。 */
function _csCloseThinkRow(body, silent, endAtMs) {
  const last = _csProcessLast(body);
  if (!last || !String(last.className || '').includes('cs-row-think') || last.dataset.csClosed === '1') return;
  last.dataset.csClosed = '1';
  if (Number.isFinite(endAtMs)) {
    // 重放推导：写入真实终点 + 标记起点待回填（csDur 由调用处根据推导窗写）。
    last.dataset.csTEnd = String(endAtMs);
  } else if (!silent && last.dataset.csT0) {
    last.dataset.csDur = String(Math.max(0, Date.now() - Number(last.dataset.csT0)));
  }
  _csRenderThinkRow(last);
  _csRefreshThinkLabels(body);
}

// ── 交互卡（M2：审批/提问——需要按钮/输入，保留轻边框卡） ──────────────────

function _csReplyInteraction(interactionId, payload) {
  const invoke = window.cogseed && typeof window.cogseed.invoke === 'function'
    ? window.cogseed.invoke
    : null;
  if (!invoke) return;
  invoke('chat.interaction.reply', { interaction_id: interactionId, ...payload })
    .catch((err) => _csLog.warn('interaction reply failed', {
      interactionId,
      error: String(err && err.message || err),
    }));
}

function _csRenderInteractionCard(body, ev) {
  let card = body.querySelector(`[data-cs-interaction="${CSS.escape(ev.interactionId)}"]`);
  if (card) return card;
  card = document.createElement('div');
  card.className = `cs-card cs-interaction ${ev.kind}`;
  card.dataset.csInteraction = ev.interactionId;

  const head = document.createElement('div');
  head.className = 'cs-card-head';
  const ico = document.createElement('span');
  ico.className = 'cs-card-ico inProgress';
  ico.innerHTML = _csIco('shield');
  const promptEl = document.createElement('span');
  promptEl.className = 'cs-interaction-prompt';
  promptEl.textContent = ev.prompt;
  head.appendChild(ico);
  head.appendChild(promptEl);
  card.appendChild(head);

  if (ev.detail) {
    const detail = document.createElement('pre');
    detail.className = 'cs-interaction-detail';
    detail.textContent = ev.detail;
    card.appendChild(detail);
  }

  if (ev.kind === 'approval') {
    const actions = document.createElement('div');
    actions.className = 'cs-interaction-actions';
    const decisions = [
      ['allow', '允许', 'ok'],
      ...(ev.allowAlways === false ? [] : [['allowAlways', '总是允许', '']]),
      ['deny', '拒绝', 'danger'],
    ];
    for (const [decision, label, tone] of decisions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cs-btn ${tone}`;
      btn.textContent = label;
      btn.addEventListener('click', () => {
        _csReplyInteraction(ev.interactionId, { decision });
      });
      actions.appendChild(btn);
    }
    card.appendChild(actions);
  } else {
    const row = document.createElement('div');
    row.className = 'cs-interactions-input-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cs-interaction-input';
    input.placeholder = '输入回复…';
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        _csReplyInteraction(ev.interactionId, { answer: input.value });
        input.disabled = true;
      }
    });
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cs-btn ok';
    btn.textContent = '回答';
    btn.addEventListener('click', () => {
      _csReplyInteraction(ev.interactionId, { answer: input.value });
      input.disabled = true;
    });
    row.appendChild(input);
    row.appendChild(btn);
    card.appendChild(row);
  }

  _csSpeechAppend(body, card);
  return card;
}

/** 回合收尾：时间线「开放段」（最终正文）交回 conversation 原管道
 *  （markdown/结构块保留），流内文字段只移除开放段——已关闭段
 *  （cs-closed=被工具/思考截断的中间叙述）保留在时间线里按原时序
 *  展示（实机反馈 2026-09-09：展开执行过程只见工具调用，AI 的中间
 *  叙述无处可见）。流宿主=消息元素。 */
function _csFinalizePanelText(flow) {
  // 开放段（无 cs-closed 标记）= 回合收尾时仍未被截断的最后一段 =
  // 最终正文；已关闭段是中间叙述，留在过程时间线。
  const openSegs = [];
  let openText = '';
  for (const seg of Array.from(flow.querySelectorAll('.cs-text'))) {
    if (seg.dataset.csClosed === '1') continue;
    openText += String(seg.dataset.csSeg || '');
    openSegs.push(seg);
  }
  const anchor = flow.parentNode;
  // 收尾无开放段（最后动作是工具/思考、无最终叙述）时，对齐 bus 的
  // 回退语义（final 分支：segmentText 空则正文取全文）——交回全部文字
  // 段聚合并清空：实时与重放一致、正文与过程区不重复（否则实时气泡
  // 空占位、重放却按 GroupMessage.text 显示全文，刷新即跳变）。
  let handBack = openText;
  let removeSegs = openSegs;
  if (!openText) {
    const all = Array.from(flow.querySelectorAll('.cs-text'));
    if (all.length) {
      handBack = all.map((s) => String(s.dataset.csSeg || '')).join('');
      removeSegs = all;
    }
  }
  if (handBack && anchor && anchor.dataset.finalized !== '1') {
    try {
      if (typeof _streamingAppendFinalDelta === 'function') {
        _streamingAppendFinalDelta(anchor, handBack);
      } else {
        const finalEl = anchor.querySelector('[data-role="final"]');
        if (finalEl) finalEl.textContent = handBack;
      }
    } catch (err) {
      _csLog.warn('timeline text hand-back failed', { error: String(err && err.message || err) });
    }
  }
  for (const seg of removeSegs) seg.remove();
  // 恢复运行时隐藏的空气泡（正文已交回，气泡重新有内容）。
  if (flow.dataset.csBubbleHidden === '1') {
    const bubble = anchor && anchor.querySelector
      ? anchor.querySelector('.chat-bubble, [data-role="final"]') : null;
    if (bubble) bubble.style.display = '';
    delete flow.dataset.csBubbleHidden;
  }
}

/** 流结束兜底（conversation 在 reader 循环收尾时调用）：中断/断流时
 *  running 流的正文也要交回，防止文字困在流里。 */
window.chatStreamFinalize = function chatStreamFinalize(cid) {
  for (const [key, flow] of Array.from(_csPanels.entries())) {
    if (cid && !key.startsWith(`${cid}::`)) continue;
    if (flow.classList.contains('running')) {
      _csCloseThinkRow(flow.querySelector('.cs-flow-body') || flow);
      _csFinalizePanelText(flow);
      _csSetFlowState(flow, 'cancelled');
    }
  }
};

window.chatStreamToggleFlowCollapsed = function chatStreamToggleFlowCollapsed(anchor) {
  if (!anchor || typeof anchor.querySelector !== 'function') return null;
  const flow = anchor.querySelector('.cs-flow');
  if (!flow || flow.dataset.csSummaryMode === '1') return null;
  const collapsed = flow.dataset.csLiveCollapsed !== '1';
  _csSetLiveCollapsed(flow, collapsed);
  return collapsed;
};

// ── 事件入口（conversation.js 调用） ───────────────────────────────────────

/** Keep provider retries visible on the always-present badge even when the
 * detailed process timeline is collapsed. Partial text is never cleared. */
window.chatStreamSetRuntimeStatus = function chatStreamSetRuntimeStatus(cid, anchor, status) {
  let flow = anchor && typeof anchor.querySelector === 'function'
    ? anchor.querySelector('.cs-flow') : null;
  if (!flow && anchor && anchor.parentNode && anchor.parentNode.children) {
    flow = Array.from(anchor.parentNode.children)
      .find((child) => String(child.className || '').includes('cs-flow')) || null;
  }
  if (!flow) {
    const running = [];
    for (const [key, candidate] of _csPanels.entries()) {
      if (!key.startsWith(`${cid}::`) || !candidate.isConnected || !candidate.classList.contains('running')) continue;
      running.push(candidate);
    }
    flow = running.length === 1 ? running[0] : null;
  }
  if (!flow) return;
  if (status && status.type === 'retry') {
    const attempt = Math.max(1, Math.round(Number(status.attempt) || 1));
    _csUpdateRunningLabel(flow, attempt > 1
      ? `模型连接中断，正在重试（第 ${attempt} 次）`
      : '模型连接中断，正在重试');
  }
};

window.chatStreamHandleEvent = function chatStreamHandleEvent(cid, anchor, chatEvent, opts) {
  if (!chatEvent || typeof chatEvent !== 'object') return;
  const streamOpts = (opts && typeof opts === 'object') ? opts : {};
  try {
    // 注意：不要在这里按 anchor.isConnected 拦截——历史渲染在尚未挂入
    // 文档的 msgDiv 上重放（detached 是合法中间态），拦截会把全部条目
    // 吞掉、面板永久空壳（2026-09-08 点击徽章无反应事故）。断链竞态由
    // _csEnsureFlow 的复用判定（connected 或在本 anchor 树内）吸收。
    if (chatEvent.type === 'chat.turn.started') {
      // 任务耗时本地计时（交互设计 2026-09-08）：优先用渲染进程捕获的
      // 「用户点击发送」墙钟（anchor.dataset.localSendMs，sendInConversation
      // 在 onAssistantStart 挂载）——本地发送→本地收尾，全程不依赖模型
      // 侧时间数据（模型收到时刻/开始思考/吞吐）。缺省回退事件时间戳。
      const localSend = Number(anchor && anchor.dataset && anchor.dataset.localSendMs);
      const startedAtMs = (Number.isFinite(localSend) && localSend > 0)
        ? localSend
        : (chatEvent.startedAt ? Date.parse(chatEvent.startedAt) : Date.now());
      const actorId = String(streamOpts.actorId || chatEvent.actorId || '');
      const flowOpts = { startedAtMs, actorId, actorName: streamOpts.actorName, collapseByDefault: streamOpts.collapseByDefault };
      const { flow } = _csEnsureFlow(cid, anchor, chatEvent.turnId, flowOpts);
      // 复用历史态流（切换会话后重放先建流）时升级回运行形态并启动计时。
      _csUpgradeFlowForLive(flow);
      if (!Number.isFinite(Number(flow.dataset.csT0))) flow.dataset.csT0 = String(startedAtMs);
      // 归属标题（折叠条写明是谁的执行过程）。
      _csApplyFlowOwner(flow, flowOpts);
      // 工人回合的过程默认折叠（2026-10-13 需求）：页面高度不因别人的执行
      // 过程增长，点徽章才展开；主 Agent 的运行过程保持展开可跟踪。
      // 由调用方决定（群聊里非 commander 的 actor），单聊/技能编辑器不传。
      return;
    }
    if (chatEvent.type === 'chat.item') {
      const { kind, status, itemId, payload, turnId } = chatEvent;
      const { flow, body } = _csEnsureFlow(cid, anchor, turnId);
      // 工具组只覆盖同一批并行调用；任何非工具条目到达即结束本组。
      if (kind !== 'toolExecution') _csCloseToolGroup(body);
      // 话权回到该 actor（它又开始产出）→ 撤掉「已移交」冻结，恢复运行态。
      const floorNow = String(streamOpts.floorActor || '');
      if (floorNow && floorNow === String((flow && flow.dataset.csActor) || '')) _csResumeFromHandoff(flow);
      // 事件仍在到达 = 回合仍活跃：历史态流补上计时位并启动（终态流不升级）。
      _csUpgradeFlowForLive(flow);
      if (kind === 'text') {
        // 时间线接管正文（边思考边说边执行的真实交错）：delta 追加到当前
        // 文字段，遇其它 item 关段；回合收尾只把「开放段」（最终正文）
        // 交回 conversation 原管道渲染（markdown/结构块不损失），已关闭
        // 段（中间叙述）留在时间线按原时序展示。
        _csCloseThinkRow(body, _csReplayDepth > 0);
        const piece = String((payload && payload.delta) || '');
        const last = _csSpeechLast(body);
        let seg = (last && last.className && String(last.className).includes('cs-text')
          && last.dataset.csClosed !== '1') ? last : null;
        if (!seg) {
          // 投影器在工具行后会补发 '\n\n' 分隔 delta（供 markdown 段落分隔）；
          // 时间线段剥掉段首空白（行间距已分隔），否则渲染出一块空行。
          const lead = piece.replace(/^[ \t\r\n]+/, '');
          if (!lead && !piece.trim()) return;
          _csCloseActiveSegment(body);
          seg = document.createElement('div');
          seg.className = 'cs-text';
          _csSpeechAppend(body, seg);
          seg.dataset.csSeg = lead;
          _csPaintTextSeg(seg);
          return;
        }
        seg.dataset.csSeg = (seg.dataset.csSeg || '') + piece;
        _csPaintTextSeg(seg);
        return;
      }
      // 非文字 item：关闭当前文字段与思考行（下次各自新开段，保持交错）。
      // 例外：usage 等收尾行不截断正文——与 bus flushTextSegmentForPersist
      // 的截断语义对齐（只有工具/思考 flush；usage 后的叙述仍是最终段的
      // 一部分）。否则最终段被 usage 关掉后收尾交不回气泡、正文困在过程区。
      const cutsText = kind !== 'usage';
      const openSeg = _csSpeechLast(body);
      if (cutsText && openSeg && String(openSeg.className || '').includes('cs-text')) openSeg.dataset.csClosed = '1';
      if (kind === 'reasoning') {
        const rDelta = String((payload && payload.delta) || '');
        const rFull = String((payload && payload.text) || '');
        if (status === 'inProgress') {
          // 思考实时流式：增量逐段落入思考行。默认折叠（2026-09-11 需求
          // 变更：交互过程不再自动展开全文）——行内 cs-think-live 保留单行
          // 实时预览，用户点击行才展开 cs-think-full 全文。
          if (rDelta) {
            _csAppendReasoning(body, rDelta);
          }
          return;
        }
        // completed：与思考行已画内容做前缀去重——实时流此前已按 delta
        // 画过（整段=已画前缀+尾部差额），只补差额防重复；重放无前置
        // 增量，整段落入新行（历史 completed 条目无 inProgress 落盘）。
        const openThink = _csProcessLast(body);
        const liveThink = openThink && String(openThink.className || '').includes('cs-row-think')
          && openThink.dataset.csClosed !== '1' ? openThink : null;
        if (liveThink && rFull && rFull.startsWith(String(liveThink.dataset.csFull || ''))) {
          const tail = rFull.slice(String(liveThink.dataset.csFull || '').length);
          if (tail) _csAppendReasoning(body, tail);
        } else {
          _csAppendReasoning(body, rFull);
        }
        return;
      }
      _csCloseThinkRow(body, _csReplayDepth > 0);
      // 单条回复不再展示用量行：用量只保留在底栏会话统计里。
      if (kind === 'usage') return;
      const row = _csEnsureItemRow(body, itemId, kind);
      if (kind === 'toolExecution') {
        _csRenderToolRow(row, payload, status);
      }
      else if (kind === 'fileChange') _csRenderDiffRow(row, payload);
      _csFollowActiveSegment(body);
      return;
    }
    if (chatEvent.type === 'chat.turn.completed') {
      const flow = _csPanels.get(_csPanelKey(cid, chatEvent.turnId));
      if (flow) {
        _csCloseToolGroup(flow.querySelector('.cs-flow-body') || flow);
        _csCloseThinkRow(flow.querySelector('.cs-flow-body') || flow, _csReplayDepth > 0);
        _csFinalizePanelText(flow);
        _csSetFlowState(flow, chatEvent.status, chatEvent.error,
          chatEvent.endedAt ? Date.parse(chatEvent.endedAt) : undefined);
      }
      return;
    }
    if (chatEvent.type === 'chat.interaction.requested') {
      const { flow, body } = _csEnsureFlow(cid, anchor, chatEvent.turnId);
      _csRenderInteractionCard(body, chatEvent);
      // 收起状态下到达的审批/提问卡自动展开（唯一入口，不能藏在折叠区）。
      _csExpandActiveSegment(flow);
      return;
    }
    if (chatEvent.type === 'chat.interaction.closed') {
      for (const flow of _csPanels.values()) {
        const card = flow.querySelector(`[data-cs-interaction="${CSS.escape(chatEvent.interactionId)}"]`);
        if (card) {
          card.classList.add('closed');
          card.querySelectorAll('button, input').forEach((el) => { el.disabled = true; });
          return;
        }
      }
      return;
    }
  } catch (err) {
    _csLog.warn('chat-stream render failed', { error: String(err && err.message || err) });
  }
};

// ── bash 审批桥接（M2.1：敏感操作审批进入消息流上下文） ────────────────────
//
// bash:permission 弹窗（bash_permission.js）照常工作；本桥接把同一请求
// 镜像成当前会话活动流里的审批卡——用户在消息流上下文里看到"哪一步
// 在等什么批准"，点卡上按钮与点弹窗等效（同走 bash.permission_response，
// 主进程幂等：先到者生效）。无活跃流（不在聊天视图）时静默跳过。

function _csReplyBashPermission(requestId, decision) {
  const invoke = window.cogseed && typeof window.cogseed.invoke === 'function'
    ? window.cogseed.invoke
    : null;
  if (!invoke) return;
  invoke('bash.permission_response', { request_id: requestId, decision })
    .catch((err) => _csLog.warn('bash permission reply failed', {
      requestId,
      error: String(err && err.message || err),
    }));
}

function _csReplyBridgePermission(requestId, decision) {
  const invoke = window.cogseed && typeof window.cogseed.invoke === 'function'
    ? window.cogseed.invoke
    : null;
  if (!invoke) return;
  invoke('bridge.permission_response', {
    request_id: requestId,
    allow: decision !== 'deny',
    always: decision === 'allow_always',
  })
    .catch((err) => _csLog.warn('bridge permission reply failed', {
      requestId,
      error: String(err && err.message || err),
    }));
}

/** 审批卡摘要：单行化 + 截断。
 *  命令正文可能包含长 URL、多行 shell/Python 脚本；整条塞进摘要行会让卡片的
 *  min-content 宽度超过对话区宽度（COGSEED-486）。全文留在下方 detail 块里
 *  可滚动查看，摘要行只负责「这是一条什么命令」。 */
const _CS_APPROVAL_SUMMARY_MAX = 80;
function _csApprovalSummary(raw) {
  const text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > _CS_APPROVAL_SUMMARY_MAX
    ? `${text.slice(0, _CS_APPROVAL_SUMMARY_MAX)}…`
    : text;
}

/** 风险原因码走与全屏审批弹窗同一套 i18n 键（bash.permission.reason.*），
 *  取不到翻译时退回原始码——宁可显示 network_egress，也不能吞掉风险信息。 */
function _csApprovalReasonText(reasons) {
  const list = Array.isArray(reasons) ? reasons : [];
  return list
    .map((r) => _csT(`bash.permission.reason.${r}`, String(r)))
    .filter(Boolean)
    .join(_csT('bash.permission.reason_sep', '、'));
}

window.chatStreamBridgeBashPermission = function chatStreamBridgeBashPermission(info, opts) {
  const source = opts && opts.source === 'bridge' ? 'bridge' : 'bash';
  if (!info || typeof info !== 'object' || !info.request_id) return;
  try {
    // cid 匹配的最近流（审批发生在该会话的执行中）；bridge 请求的 info
    // 无 cid 时挂最近活跃流。
    let target = null;
    for (const [key, flow] of _csPanels.entries()) {
      if (!flow.isConnected) continue;
      if (info.cid ? key.startsWith(`${info.cid}::`) : true) target = flow;
    }
    if (!target) return;
    const body = target.querySelector('.cs-flow-body');
    if (!body) return;

    let card = body.querySelector(`[data-cs-interaction="${CSS.escape(info.request_id)}"]`);
    if (card) return;
    card = document.createElement('div');
    card.className = 'cs-card cs-interaction approval';
    card.dataset.csInteraction = info.request_id;

    const head = document.createElement('div');
    head.className = 'cs-card-head';
    const ico = document.createElement('span');
    ico.className = 'cs-card-ico inProgress';
    ico.innerHTML = _csIco('shield');
    const promptEl = document.createElement('span');
    promptEl.className = 'cs-interaction-prompt';
    // 摘要只取单行截断版本；完整命令（含长 URL / 多行脚本）由下方 detail 承载。
    const what = _csApprovalSummary(info.command || info.operation) || '敏感操作';
    promptEl.textContent = `${info.agent_name || info.agent_id || 'agent'} 请求：${what}`;
    head.appendChild(ico);
    head.appendChild(promptEl);
    card.appendChild(head);

    if (info.command || info.subject) {
      const detail = document.createElement('pre');
      detail.className = 'cs-interaction-detail';
      detail.textContent = String(info.command || info.subject);
      card.appendChild(detail);
    }
    if (Array.isArray(info.reasons) && info.reasons.length) {
      const reasons = document.createElement('div');
      reasons.className = 'cs-interaction-reasons';
      reasons.textContent = `风险：${_csApprovalReasonText(info.reasons)}`;
      card.appendChild(reasons);
    }

    const actions = document.createElement('div');
    actions.className = 'cs-interaction-actions';
    const reply = source === 'bridge' ? _csReplyBridgePermission : _csReplyBashPermission;
    const buttonSet = source === 'bridge'
      ? [['allow_once', '允许一次', 'ok'], ['allow_always', '总是允许', ''], ['deny', '拒绝', 'danger']]
      : [['allow_once', '允许一次', 'ok'], ['allow_run', '本任务内允许', ''], ['deny', '拒绝', 'danger']];
    for (const [decision, label, tone] of buttonSet) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cs-btn ${tone}`;
      btn.textContent = label;
      btn.addEventListener('click', () => {
        reply(info.request_id, decision);
      });
      actions.appendChild(btn);
    }
    card.appendChild(actions);
    _csSpeechAppend(body, card);
    // 镜像审批同样不能困在收起的时间线里（弹窗兜底只在 bash 侧存在）。
    _csExpandActiveSegment(target);
  } catch (err) {
    _csLog.warn('bash permission bridge failed', { error: String(err && err.message || err) });
  }
};

window.chatStreamDismissBashPermission = function chatStreamDismissBashPermission(requestId) {
  for (const flow of _csPanels.values()) {
    const card = flow.querySelector(`[data-cs-interaction="${CSS.escape(requestId)}"]`);
    if (card) {
      card.classList.add('closed');
      card.querySelectorAll('button, input').forEach((el) => { el.disabled = true; });
      return;
    }
  }
};

/** 该会话是否存在活跃流——conversation.js 据此停画老过程 rail（去重）。 */
window.chatStreamHasPanel = function chatStreamHasPanel(cid) {
  for (const [key, flow] of _csPanels.entries()) {
    if (flow.isConnected && key.startsWith(`${cid}::`)) return true;
  }
  return false;
};

/** 发送即起计（交互设计 2026-09-09 需求：计时器在用户点击发送那一刻立即
 *  出现，不等模型首事件——首 token 前有数秒空窗）。以占位 turnId 建
 *  pending 流（徽章+计时+loading 全套挂载），真 turnId 的首条事件到达
 *  时由 _csEnsureFlow 迁移接管；发送失败无事件时 chatStreamFinalize
 *  的 cid 兜底把它收尾为 cancelled，不泄漏。 */
window.chatStreamPrewarm = function chatStreamPrewarm(cid, anchor, startedAtMs) {
  if (!anchor) return;
  const pendingTurnId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { flow } = _csEnsureFlow(cid, anchor, pendingTurnId, {
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : Date.now(),
  });
  if (flow) flow.dataset.csPending = '1';
};

/**
 * 完成/历史态重建：从消息持久化的 process items 重建活动流，插在消息元素
 * 内部（消息头之后、正文之前）。conv-core 统一过程 UI——_renderPersistedProcess
 * 检测到本函数可用时全部委托过来，老 details 折叠卡退役（chat-stream.js 加载
 * 失败的极端场景仍走老路径兜底）。历史流没有运行行：动作行全部可见（与实时
 * 完成态一致）。
 *
 * 双格式：process 字段自存储补差起与 chat_events 结构化条目双写——
 *   {type:'chatItem', item} / {type:'turn', turn}（含权威 timing 与总耗时）
 * 有新条目时优先走事件重放（复用实时 handleEvent 全部渲染语义，含计时徽章
 * 与自动收束），重放异常或老消息回退下方老格式路径（无计时不编造）。
 */
window.chatStreamRenderPersisted = function chatStreamRenderPersisted(cid, msgDiv, items, opts) {
  if (!Array.isArray(items) || !items.length || !msgDiv || !msgDiv.parentNode) return false;
  const chatEntries = items.filter(function (it) {
    return it && (it.type === 'chatItem' || it.type === 'turn');
  });
  if (chatEntries.length) {
    try {
      // 幻影回合收编：多回合条目统一重放进一条规范时间线——
      // turn.started/completed 不再逐回合建流/定格（那会各自发徽章
      // 且幻影永不终态），消息头只留一枚终态徽章，总耗时取末终态。
      // turnId 选取（真机踩坑 2026-09-08）：条目时间序首个真实 turnId 优先
      // 于 opts.turnId——历史 API 的消息对象常缺 turn_id，调用方只能传
      // m:<msgId> 兜底；用兜底 key 建流后，恢复/观察管线按真实 turnId 喂
      // 事件会另起 live 流，同屏两条（徽章收编一条、行在另一条，点徽章
      // 收起的永远是空的那条）。多回合条目仍收编进首回合 key（幻影收编
      // 约定不变）。
      let turnId = '';
      let startedAtMs = NaN; let endedAtMs = NaN;
      let lastStatus = 'completed'; let lastError;
      let lastDurMs = NaN;
      let sawTerminal = false;
      for (const entry of chatEntries) {
        const ev = entry.type === 'chatItem' ? entry.item : entry.turn;
        if (!ev || typeof ev !== 'object') continue;
        if (!turnId && typeof ev.turnId === 'string' && ev.turnId) turnId = ev.turnId;
        if (ev.type === 'chat.turn.started') {
          const t = ev.startedAt ? Date.parse(ev.startedAt) : NaN;
          if (!Number.isFinite(startedAtMs) && Number.isFinite(t)) startedAtMs = t;
        } else if (ev.type === 'chat.turn.completed') {
          sawTerminal = true;
          lastStatus = ev.status || lastStatus;
          if (ev.error) lastError = ev.error;
          const t = ev.endedAt ? Date.parse(ev.endedAt) : NaN;
          if (Number.isFinite(t)) endedAtMs = Number.isFinite(endedAtMs) ? Math.max(endedAtMs, t) : t;
          const d = ev.durationMs;
          if (Number.isFinite(d)) lastDurMs = d;
        }
      }
      const msgStatus = (opts && typeof opts.status === 'string') ? String(opts.status) : '';
      if (!sawTerminal && (msgStatus === 'completed' || msgStatus === 'failed' || msgStatus === 'cancelled')) {
        lastStatus = msgStatus;
      }
      // 老/新历史条目都可能只落 process、不带 turn.completed；消息自己的
      // metrics 就是权威时长来源（usage 行也用它）。只补时长，不伪造状态。
      const messageMetrics = opts && opts.metrics;
      if (messageMetrics && typeof messageMetrics === 'object') {
        if (!Number.isFinite(startedAtMs) && Number.isFinite(messageMetrics.startedAt)) {
          startedAtMs = messageMetrics.startedAt;
        }
        if (!Number.isFinite(endedAtMs) && Number.isFinite(messageMetrics.completedAt)) {
          endedAtMs = messageMetrics.completedAt;
        }
        if (!Number.isFinite(lastDurMs) && Number.isFinite(messageMetrics.startedAt) && Number.isFinite(messageMetrics.completedAt)) {
          lastDurMs = Math.max(0, messageMetrics.completedAt - messageMetrics.startedAt);
        }
      }
      if (!turnId) turnId = (opts && opts.turnId) || '';
      if (!turnId) turnId = (msgDiv.dataset && msgDiv.dataset.msgId) || ('hist-' + Date.now());
      const replayKey = _csPanelKey(cid, turnId);
      const old = _csPanels.get(replayKey);
      if (old) _csRemoveFlow(old);
      // 同消息可能残留旧回合的孤儿流（会话切换 container.innerHTML=''
      // 销毁后注册表未清）：重放前一并清扫，防止幽灵面板叠加（真机踩坑
      // 2026-09-08 中午）。判定必须加 parentElement——历史加载本身就在
      // detached fragment 上逐条重放（晚 17:40 踩坑：只判 isConnected 会把
      // fragment 里前一条消息刚建的合法流当孤儿清掉，最终只有最新一条
      // 回合保得住面板）。innerHTML='' 销毁的节点 parentElement 为 null，
      // fragment 内的流挂在各自 msgDiv 下——以此区分孤儿与在树流。
      for (const [k, stale] of Array.from(_csPanels.entries())) {
        if (k.startsWith(cid + '::') && !stale.isConnected && !stale.parentElement) {
          _csPanels.delete(k);
          _csRemoveFlow(stale);
        }
      }
      // 规范流：noStatus（无 loading/停止/计时器），ensure 负责挂载+注册。
      _csEnsureFlow(cid, msgDiv, turnId, { noStatus: true });
      const flow = _csPanels.get(replayKey);
      if (!flow) return false;
      if (Number.isFinite(startedAtMs)) flow.dataset.csT0 = String(startedAtMs);
      else if (Number.isFinite(endedAtMs) && Number.isFinite(lastDurMs)) flow.dataset.csT0 = String(endedAtMs - lastDurMs);
      // 思考行推导计时（交互设计 2026-09-08 PRD A1：历史思考块旁也显示实测
      // 耗时）。reasoning 条目无 timing，但相邻条目有权威时间锚：
      //   锚点序列 = turn.startedAt / 工具 timing.startedAtMs / 回合 endedAtMs
      // 思考行 i 的时长 = [前一锚点, 后一锚点] 窗口（思考被下一动作截断）。
      // 重放是瞬时的：先按序喂条目建行（csT0 为加载墙钟，不可信），再按
      // 锚点窗口回填真实 csT0/csDur。首锚缺失（老数据）不回填——不编造。
      const _anchors = [];
      for (const entry of chatEntries) {
        if (entry.type !== 'chatItem') continue;
        const ev = entry.item;
        if (!ev || typeof ev !== 'object') continue;
        if (ev.type === 'chat.turn.started' && ev.startedAt) {
          const t = Date.parse(ev.startedAt);
          if (Number.isFinite(t)) _anchors.push(t);
        } else if (ev.type === 'chat.item') {
          const tm = (ev.payload && ev.payload.timing) || {};
          if (Number.isFinite(tm.startedAtMs)) _anchors.push(tm.startedAtMs);
        } else if (ev.type === 'chat.turn.completed' && ev.endedAt) {
          const t = Date.parse(ev.endedAt);
          if (Number.isFinite(t)) _anchors.push(t);
        }
      }
      _csReplayDepth += 1;
      try {
        for (const entry of chatEntries) {
          if (entry.type !== 'chatItem') continue;
          const ev = entry.item;
          if (!ev || typeof ev !== 'object' || ev.type !== 'chat.item') continue;
          // 文本段（交互设计 2026-09-08：展开缺 AI 中间输出）：completed 的整段
          // 条目是「被后续工具/思考截断的中间正文」——消息体只有最终段，这些
          // 不落面板就永远丢了；inProgress 增量条目（CLI 逐 token 旧格式）
          // 与最终段跳过，防与消息体重复。
          if (ev.kind === 'text' && ev.status !== 'completed') continue;
          // 兜底（真机踩坑 2026-09-08 16:20）：含 ::: 结构指令（dashboard/
          // chart-bar 等组件源码）的段落属于最终稿内容——面板以纯文本显示
          // 就是"源码外露"，且与正文渲染好的可视化面板重复。过程面板只收
          // 人读中间叙述，结构化成品留给正文管道。
          if (ev.kind === 'text' && /(^|\n):::/.test(String((ev.payload && ev.payload.delta) || ''))) continue;
          // 重放期间消息行若被并发 reconcile 重建（anchor 换节点），feed 会
          // 落进旧树里的流（不可见，无害）；规范流仍收尾。
          window.chatStreamHandleEvent(cid, msgDiv, Object.assign({}, ev, { turnId }));
        }
      } finally {
        _csReplayDepth -= 1;
      }
      // 思考行回填：按锚点窗口逐行写真实 t0/dur（行序 = 建行序 = 条目序）。
      {
        // 尾锚兜底：条目缺 turn.completed（重试中断等）时，用下方推导的
        // endMs（metrics.completedAt 链）补——思考行被回合终点截断。
        const anchors = _anchors.slice();
        if (Number.isFinite(endedAtMs) && (anchors.length < 2 || anchors[anchors.length - 1] < endedAtMs)) {
          anchors.push(endedAtMs);
        }
        const thinkRows = Array.from(flow.querySelectorAll('.cs-row-think'));
        let prevEnd = anchors.length ? anchors[0] : NaN;
        for (let i = 0; i < thinkRows.length; i++) {
          // 该行的截断锚 = 其后首个更大锚点（多行共享同一窗口时后续行
          // 窗口为 0——真实情况是并行重试叙述，显示 0 优于假时长）。
          const nextAnchor = anchors.find((a) => a > prevEnd);
          if (!Number.isFinite(prevEnd) || !Number.isFinite(nextAnchor) || nextAnchor < prevEnd) continue;
          const row = thinkRows[i];
          row.dataset.csClosed = '1';
          row.dataset.csT0 = String(prevEnd);
          row.dataset.csDur = String(Math.max(0, nextAnchor - prevEnd));
          prevEnd = nextAnchor;
          _csRenderThinkRow(row);
        }
        _csRefreshThinkLabels(flow.querySelector('.cs-flow-body') || flow);
      }
      let endMs = endedAtMs;
      if (!Number.isFinite(endMs) && Number.isFinite(lastDurMs)) {
        const t0 = Number(flow.dataset.csT0);
        endMs = Number.isFinite(t0) ? t0 + lastDurMs : Date.now();
      }
      // 无权威终态时刻（缺 turn.completed 条目）不编造时长：清掉 csT0，
      // 否则 _csSetFlowState 会拿 Date.now() 当终点，把「回合开始至今」
      // 算成假耗时（真机踩坑：29 秒的回合显示 47 分钟）。
      if (!Number.isFinite(endMs)) delete flow.dataset.csT0;
      // 终态兜底（真机踩坑 2026-09-08）：重放目标是历史消息——无论条目里
      // 有没有 turn 终态，面板必须离开 running。detached 重放（历史渲染
      // 先建树后挂文档）同样定格：DOM 操作不依赖 connected，跳过只会留下
      // running 残壳。replay 标记：这是"按持久化数据看已完成"，不封锁 live
      // 复活（切回运行中会话时该回合其实仍在跑）。
      _csSetFlowState(flow, lastStatus, lastError, Number.isFinite(endMs) ? endMs : undefined, { replay: true });
      // 重放循环可能经 ensure 新建过中间流（同 key 断链重建），确保注册
      // 表里最终态就是这个 flow。
      _csPanels.set(replayKey, flow);
      return true;
    } catch (err) {
      _csLog.warn('chat entries replay failed, falling back to legacy items', { error: (err && err.message) || String(err) });
    }
  }
  try {
    const turnKey = _csPanelKey(cid, (opts && opts.turnId) || (msgDiv.dataset && msgDiv.dataset.msgId) || `hist-${Date.now()}`);
    // 同一消息重复重建（刷新/回滚重放）幂等：先移除旧流。
    const existing = _csPanels.get(turnKey);
    if (existing) _csRemoveFlow(existing);

    const flow = _csCreateFlow(cid, turnKey, { noStatus: true, anchor: msgDiv });
    const body = flow.querySelector('.cs-flow-body');
    const optStatus = (opts && typeof opts.status === 'string') ? String(opts.status) : '';
    let terminalStatus = msgDiv.dataset.failureCode ? 'failed'
      : (optStatus === 'completed' || optStatus === 'failed' || optStatus === 'cancelled') ? optStatus
        : 'completed';
    // Older native sessions persisted visible chunks before the protocol
    // filter existed. Join adjacent chunks before stripping control markers.
    const replayItems = [];
    for (const item of items) {
      const previous = replayItems[replayItems.length - 1];
      if (item && item.type === 'progress' && previous && previous.type === 'progress') previous.text += item.text || '';
      else replayItems.push(item && item.type === 'progress' ? { ...item } : item);
    }
    const lastProgress = replayItems.filter(item => item && item.type === 'progress').pop();
    for (const item of replayItems) {
      const evt = item && (item.event || null);
      // Native Runtime process records carry task terminal events, not the
      // chat.turn.completed envelope used by the SDK replay path.
      if (evt && evt.stream === 'task.failed') terminalStatus = 'failed';
      if (evt && evt.stream === 'task.cancelled') terminalStatus = 'cancelled';
      if (evt && evt.stream === 'task.waiting_user') terminalStatus = 'waiting_input';
      if (evt && /^task\./.test(evt.stream || '')) continue;
      const data = evt && evt.stream === 'tool' ? (evt.data || {}) : null;
      if (data && typeof data === 'object') {
        // 工具到达 = 当前思考行结束（历史无计时数据，silent 只定稿不留空时长）。
        _csCloseThinkRow(body, true);
        const toolId = String(data.id || '');
        const itemId = `${turnKey}:tool:${toolId || Math.random().toString(36).slice(2, 8)}`;
        const payload = {
          toolName: String(data.name || 'tool'),
          ...(typeof data.arguments === 'object' && data.arguments
            ? { argsSummary: JSON.stringify(data.arguments).slice(0, 300) }
            : (typeof data.arguments === 'string' ? { argsSummary: data.arguments.slice(0, 300) } : {})),
          ...(typeof data.output === 'string' ? { output: data.output.slice(0, 4000) } : {}),
          ...(typeof data.result_preview === 'string' && !data.output
            ? { output: data.result_preview.slice(0, 4000) } : {}),
          ...(data.isError === true
            ? { error: typeof data.errorCode === 'string' ? data.errorCode : 'tool_error' } : {}),
        };
        const status = data.phase === 'end'
          ? (data.isError === true ? 'failed' : 'completed')
          : 'inProgress';
        const row = _csEnsureItemRow(body, itemId, 'toolExecution');
        _csRenderToolRow(row, payload, status);
        continue;
      }
      // 状态事件（context/compaction/runtime/provider…）只走老过程轨，
      // 不进思考行；模型思考的 progress 没有 event 附件。
      if (evt) continue;
      // progress 纯文本 → 思考行。
      const rawText = (item && typeof item.text === 'string' && item.text) || '';
      const text = rawText.replace(/<context-patch>[\s\S]*?(?:<\/context-patch>|$)/gi, '')
        .replace(/<\/?(?:agent|commander)-result\b[^>]*(?:>|$)/gi, '').trim();
      if (!text) continue;
      // Native content deltas also end in the final reply. Do not replay that
      // same trailing text as a second answer inside the thinking row.
      if (item === lastProgress && opts && typeof opts.finalText === 'string' && opts.finalText.includes(text)) continue;
      _csAppendReasoning(body, text);
    }
    if (!body.children.length && !items.some(item => /^task\.(failed|cancelled|completed|waiting_user)$/.test(item?.event?.stream || ''))) { _csRemoveFlow(flow); return false; }
    // 思考行时长（交互设计 2026-09-08 PRD A1）：legacy progress 落盘无逐条
    // timing，但多数消息带权威 metrics 窗（msgDiv._msgMetrics.startedAt →
    // completedAt，由 appendChatMessage 在重放前挂载）。纯思考回合整段
    // 思考落在一个窗口内；窗口缺失（极老数据）仍只定稿不编造。
    _csCloseThinkRow(body, true);
    {
      const mt = msgDiv._msgMetrics || null;
      const ms = mt && Number(mt.startedAt);
      const me = mt && Number(mt.completedAt);
      if (Number.isFinite(ms) && Number.isFinite(me) && me > ms) {
        for (const row of Array.from(flow.querySelectorAll('.cs-row-think'))) {
          row.dataset.csClosed = '1';
          row.dataset.csT0 = String(ms);
          row.dataset.csDur = String(me - ms);
          _csRenderThinkRow(row);
        }
        _csRefreshThinkLabels(body);
      }
    }
    _csSetFlowState(flow, terminalStatus, undefined, undefined, { collapse: true });
    // 历史重建流同样挂在消息内部（消息头之后、正文容器之前），与
    // 实时路径同位。
    const bubble = msgDiv.querySelector('.chat-bubble, [data-role="final"]');
    if (bubble) msgDiv.insertBefore(flow, bubble);
    else msgDiv.appendChild(flow);
    _csPanels.set(turnKey, flow);
    return true;
  } catch (err) {
    _csLog.warn('persisted process rebuild failed', { error: String(err && err.message || err) });
    return false;
  }
};

/** 视图切换/历史重建时丢弃全部流（conversation.js 重建消息列表后调用）。 */
window.chatStreamReset = function chatStreamReset() {
  for (const flow of _csPanels.values()) _csRemoveFlow(flow);
  _csPanels.clear();
};

_csLog.info('chat-stream module loaded');
