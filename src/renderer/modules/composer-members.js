// Composer 多 Agent 选择：会话成员名单、正文 `@` 点名标记、按来源的模型配置。
//
// 三条互相独立的规则（PRD FR-002/FR-007/FR-016）：
//   1. 底部 `@` 入口管理「会话成员」——有序名单，勾选即往草稿插入绿色点名标记；
//      手动删掉某成员在草稿里的最后一个标记＝主动取消该成员（发送后的自动清空不算）。
//   2. 正文 `@` 点名标记绑定稳定身份，整块删除；标记只由选择动作产生，
//      普通文字/邮箱/未知名不会自动成为执行者。
//   3. 模型配置按来源分组：CogSeed 与 Task Agent 共用一套，每个外接实例独立一套。
//
// 纯函数集中在文件上半部并通过 guarded CommonJS bridge 暴露给单测；DOM 与
// localStorage 读写留在同一 IIFE 内，不再拆层（渲染层经典脚本约束）。

(function initComposerMembers(root) {
  'use strict';

  const MEMBERS_LS_KEY = 'chat.membersByCid';
  const SOURCE_CONFIG_LS_KEY = 'chat.sourceConfigByCid';
  const MENTION_SIDECAR_LS_KEY = 'chat.mentionSidecarByCid';
  const INTERNAL_SOURCE = 'internal';
  const COMMANDER_ID = 'commander';
  // 与 bus/router 的 mention 字符集保持一致（ASCII 词字符 + CJK 汉字 + 连字符）。
  const TOKEN_CHAR_RE = /[A-Za-z0-9_\u4e00-\u9fff-]/;
  const EFFORT_VALUES = ['off', 'low', 'high'];

  function tr(key, fallback, vars) {
    if (typeof t === 'function') {
      const out = t(key, vars || {});
      if (out && out !== key) return out;
    }
    return fallback === undefined ? key : fallback;
  }

  // ─── 纯函数：成员 / 来源 / 摘要 ────────────────────────────────────────────

  function commanderName() {
    return tr('composer.members.commander_name', 'CogSeed');
  }

  function commanderMember() {
    return { kind: 'commander', id: COMMANDER_ID, name: commanderName() };
  }

  /** 成员稳定键：commander 统一成 `commander`，agent 用 agent_id。 */
  function memberKeyOf(member) {
    if (!member) return '';
    if (member.kind === 'agent' && member.id) return String(member.id);
    if (member.kind === 'contact' && member.id) return String(member.id);
    return COMMANDER_ID;
  }

  function normalizeMember(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.kind === 'agent' && raw.id) {
      return { kind: 'agent', id: String(raw.id), name: String(raw.name || raw.id) };
    }
    // 联系人（A2A）：点名联系人＝点名其助理；身份用对方账号 id，不进入 agent 成员。
    if (raw.kind === 'contact' && (raw.user_id || raw.id)) {
      const id = String(raw.user_id || raw.id);
      return { kind: 'contact', id, name: String(raw.name || id) };
    }
    if (raw.kind === 'commander' || raw.id === COMMANDER_ID) return commanderMember();
    return null;
  }

  function normalizeMembers(list) {
    const out = [];
    const seen = new Set();
    for (const raw of (Array.isArray(list) ? list : [])) {
      const member = normalizeMember(raw);
      const key = memberKeyOf(member);
      if (!member || !key || seen.has(key)) continue;
      seen.add(key);
      out.push(member);
    }
    return out;
  }

  /** 未显式选择时由 CogSeed 接收（FR-003）。 */
  function effectiveMembers(members) {
    const list = normalizeMembers(members);
    return list.length ? list : [commanderMember()];
  }

  /** CLI / P3394 外接实例：独立配置、不能与内部成员合并来源。 */
  function isExternalAgentRecord(agent) {
    const kind = agent && agent.runtime && agent.runtime.kind;
    return kind === 'cli' || kind === 'p3394-gateway';
  }

  function isExternalMember(member, agentIndex) {
    const key = memberKeyOf(member);
    if (!key || key === COMMANDER_ID) return false;
    return isExternalAgentRecord(agentIndex && agentIndex.get ? agentIndex.get(key) : null);
  }

  /**
   * 配置来源分组：内部一套（CogSeed + 全部 Task Agent 共享）+ 每个外接实例一套。
   * 套数只随会话成员变化，不随本条 @ 数量变化（FR-008）。
   */
  function configGroupsFrom(members, agentIndex) {
    const effective = effectiveMembers(members);
    const internal = [];
    const externals = [];
    for (const member of effective) {
      const key = memberKeyOf(member);
      if (isExternalMember(member, agentIndex)) {
        externals.push({
          id: key,
          name: member.name || key,
          external: true,
          members: [key],
        });
      } else {
        internal.push(member);
      }
    }
    const groups = [];
    if (internal.length) {
      groups.push({
        id: INTERNAL_SOURCE,
        name: tr('composer.model.source_internal', '内置运行底座（原 CogSeed / Task Agent）'),
        external: false,
        members: internal.map(memberKeyOf),
      });
    }
    return groups.concat(externals);
  }

  /** 成员里的执行者 id（不含协调者）：主进程只按 agent 校验这份名单。 */
  function agentMemberIds(members) {
    return normalizeMembers(members)
      .map(memberKeyOf)
      .filter((key) => key && key !== COMMANDER_ID);
  }

  /** 底部入口摘要：首位成员名 + 其余人数（一位不显示 +0）。 */
  function memberSummary(members) {
    const effective = effectiveMembers(members);
    const first = effective[0];
    return {
      key: memberKeyOf(first),
      name: first.name || commanderName(),
      total: effective.length,
      extra: Math.max(0, effective.length - 1),
    };
  }

  // ─── 纯函数：正文点名标记 ─────────────────────────────────────────────────

  /** 名称表：CogSeed（含内建别名）+ 当前可用 Agent，长名优先匹配。 */
  function mentionTableFrom(agents, contacts) {
    const table = [{
      id: COMMANDER_ID,
      name: commanderName(),
      aliases: ['commander', 'cogseed', '指挥官'],
    }];
    const sorted = (Array.isArray(agents) ? agents : [])
      .filter((a) => a && a.agent_id && a.name)
      .sort((a, b) => String(b.name).length - String(a.name).length);
    for (const a of sorted) {
      table.push({ id: String(a.agent_id), name: String(a.name), aliases: [], kind: 'agent' });
    }
    // 联系人（A2A）：点名联系人＝点名其助理（D-01），令牌用对方账号 id 作为身份。
    // 与 Agent 同名时 Agent 优先——本地成员已经排在前面的位置，后者不会覆盖。
    const contactRows = (Array.isArray(contacts) ? contacts : [])
      .filter((c) => c && c.user_id && c.name)
      .sort((a, b) => String(b.name).length - String(a.name).length);
    const taken = new Set(table.map((row) => String(row.name).toLowerCase()));
    for (const c of contactRows) {
      const name = String(c.name);
      if (taken.has(name.toLowerCase())) continue;
      table.push({ id: String(c.user_id), name, aliases: [], kind: 'contact' });
    }
    return table;
  }

  function _matchAt(text, index, entry) {
    const candidates = [entry.name].concat(entry.aliases || []);
    for (const candidate of candidates) {
      if (!candidate) continue;
      const seg = text.slice(index + 1, index + 1 + candidate.length);
      if (seg.toLowerCase() !== candidate.toLowerCase()) continue;
      const after = text[index + 1 + candidate.length];
      if (after && TOKEN_CHAR_RE.test(after)) continue;
      return candidate;
    }
    return '';
  }

  /**
   * 扫描正文里的有效点名标记。有效＝@ 前是行首或非词字符（排除邮箱），
   * @ 后是注册过的 Agent 名或 CogSeed 别名，且名字后面不是词字符。
   */
  function mentionTokensIn(text, table) {
    const src = String(text || '');
    const entries = Array.isArray(table) ? table : [];
    const out = [];
    for (let i = 0; i < src.length; i += 1) {
      if (src[i] !== '@') continue;
      if (i > 0 && TOKEN_CHAR_RE.test(src[i - 1])) continue;
      let hit = null;
      let matched = '';
      for (const entry of entries) {
        const candidate = _matchAt(src, i, entry);
        if (!candidate) continue;
        if (!hit || candidate.length > matched.length) {
          hit = entry;
          matched = candidate;
        }
      }
      if (!hit) continue;
      const end = i + 1 + matched.length;
      out.push({ id: hit.id, name: matched, start: i, end, raw: src.slice(i, end) });
      i = end - 1;
    }
    return out;
  }

  function mentionIdsIn(text, table) {
    const seen = new Set();
    for (const token of mentionTokensIn(text, table)) seen.add(token.id);
    return seen;
  }

  /**
   * 草稿编辑后的成员联动（FR-002 / US1-04）。
   *
   * `baseline`：本草稿里「曾经被标记代表过」的成员键集合——它的存在让撤销
   * 恢复标记时能恢复成员，同时保证纯文本不会凭空增员（普通文字不在基线里）。
   * `lastPresent`：上一次同步时仍在正文里的成员键，用来区分「刚被删掉」与
   * 「本来就没有标记」。
   */
  function syncDraftMembers(input) {
    const members = normalizeMembers(input && input.members);
    const baseline = (input && input.baseline) || new Set();
    const lastPresent = (input && input.lastPresent) || new Set();
    const present = (input && input.present) || mentionIdsIn(input && input.text, input && input.table);

    const removed = [];
    const kept = members.filter((member) => {
      const key = memberKeyOf(member);
      if (!baseline.has(key) || !lastPresent.has(key)) return true;
      if (present.has(key)) return true;
      removed.push(key);
      return false;
    });

    const restored = [];
    for (const key of present) {
      if (!baseline.has(key) || kept.some((m) => memberKeyOf(m) === key)) continue;
      restored.push(key);
    }
    return { members: kept, present, removed, restored };
  }

  // ─── 状态与持久化 ─────────────────────────────────────────────────────────

  function loadMap(key) {
    try {
      const raw = root.localStorage && root.localStorage.getItem(key);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function saveMap(key, value) {
    try {
      if (root.localStorage) root.localStorage.setItem(key, JSON.stringify(value));
    } catch (_) { /* quota / private mode — 选择仍在本会话内存里生效 */ }
  }

  let _membersByCid = loadMap(MEMBERS_LS_KEY);
  let _sourceConfigByCid = loadMap(SOURCE_CONFIG_LS_KEY);
  let _mentionSidecarByCid = loadMap(MENTION_SIDECAR_LS_KEY);
  const _baseline = new Map();     // targetKey → Set(memberKey) 本草稿标记基线
  const _lastPresent = new Map();  // targetKey → Set(memberKey) 上次仍在正文里的标记
  // Session-only authorization archive for native undo. Active sidecars stay
  // persisted for draft recovery, but removed identities must not survive a
  // reload where later typed/pasted display text could otherwise revive them.
  const _mentionHistoryByTarget = new Map();

  function currentCidSafe() {
    try {
      if (typeof currentCid === 'string' && currentCid) return currentCid;
    } catch (_) { /* conversation.js 尚未加载 */ }
    return '';
  }

  // Display projection only. The host's binding (or explicitly prepared new
  // assistant draft) owns identity; resource candidates never choose a root.
  function primaryAssistant(target) {
    const tg = target || 'conversation';
    if (tg === 'new-chat') {
      const bot = window.getNewTaskAssistant?.();
      return bot?.agent_id ? { id: bot.agent_id, name: bot.name || bot.agent_id } : window.getDefaultAssistantForTarget?.(tg) || null;
    }
    if (tg !== 'conversation' || !currentCidSafe()) return null;
    const binding = window.getPersonalBotConversationBinding?.(currentCidSafe());
    if (binding?.agentId) return { id: binding.agentId, name: binding.bot?.name || binding.agentId };
    // A stored personal binding remains ownership while its host details load.
    // Never flash the old default receiver during that asynchronous gap.
    const row = typeof conversations === 'undefined' ? null : conversations.find(item => item.conversation_id === currentCidSafe());
    if (row?.personal_bot_agent_id) {
      const id = row.personal_bot_agent_id;
      const bot = candidateAgentList().find(agent => agent.agent_id === id);
      return { id, name: bot?.name || id };
    }
    return window.getDefaultAssistantForTarget?.(tg) || null;
  }

  function displayedMembers(target) {
    const owner = primaryAssistant(target);
    const members = rawMembers(target);
    if (!owner) return effectiveMembers(members);
    return [{ kind: owner.kind || 'agent', ...owner }, ...members.filter(member => member.id !== owner.id && (owner.kind === 'commander' || member.kind !== 'commander'))];
  }

  function targetKeyOf(target) {
    const tg = target || 'conversation';
    if (tg === 'new-chat') return 'new-chat';
    if (tg === 'project') return 'project';
    const cid = currentCidSafe();
    return cid || 'new-chat';
  }

  function inputIdOf(target) {
    const tg = target || 'conversation';
    if (tg === 'new-chat') return 'new-chat-input';
    if (tg === 'auto') return 'auto-task-input';
    return 'chat-input';
  }

  function agentList() {
    try {
      if (typeof window.getComposerAgentList === 'function') return window.getComposerAgentList() || [];
    } catch (_) { /* agents.js 未加载 */ }
    return [];
  }

  /** 候选列表用的 Agent（与既有 Agents 页签同口径：项目绑定时只列绑定的）。 */
  function candidateAgentList() {
    try {
      if (typeof window.getComposerAgentCandidates === 'function') {
        return window.getComposerAgentCandidates() || [];
      }
    } catch (_) { /* agents.js 未加载 */ }
    return agentList();
  }

  /** 联系人（A2A）候选：由 contacts 模块注入；未加载时为空，列表不出现「联系人」
   *  分组。点名联系人＝点名该联系人的助理（PRD D-01/FR-14）。 */
  function candidateContactList() {
    try {
      if (typeof window.getComposerContactCandidates === 'function') {
        return window.getComposerContactCandidates() || [];
      }
    } catch (_) { /* contacts 模块未加载 */ }
    return [];
  }

  /** 被空间作用域排除的内部 Task Agent：仍然出现在列表里并说明原因，
   *  不允许静默消失（PRD AC-04）。外接 Agent 不在此集合内——它们与主进程
   *  派发侧同口径恒可用。 */
  function outOfScopeAgentList() {
    try {
      if (typeof window.getComposerOutOfScopeAgents === 'function') {
        return window.getComposerOutOfScopeAgents() || [];
      }
    } catch (_) { /* agents.js 未加载 */ }
    return [];
  }

  function memberScopeHint() {
    try {
      if (typeof window.getComposerMemberScopeHint === 'function') {
        return String(window.getComposerMemberScopeHint() || '');
      }
    } catch (_) { /* ignore */ }
    return '';
  }

  // ─── 协作可用性（P1-A）：Main 只读宿主事实投影 ───────────────────────────
  // Renderer 只做翻译与受控导航；selectable 不是授权，发送/排队/恢复仍由
  // 原 Main owner 复核。读取中/失败时已配置候选一律视为「未核实」，不能新增
  // 选择；固定 owner 与已选失效成员的移除不受影响。
  // 缓存按「账号代次 + 目标 + 会话 + 空间 + 草稿 owner」隔离：切换会话、空间、
  // 账号或草稿 owner 后，旧响应既不能提交也不能被读取。auto/project 没有本包
  // 可信的上下文接缝，不查询也不写 conversation/new-chat 缓存。
  const _availabilityByScope = new Map();
  const _availabilitySeq = new Map();
  let _availabilityGeneration = 0;
  let _availabilityAccount = '';
  const REASON_FALLBACKS = {
    disabled: '已停用，当前不能参与协作',
    connection_unready: '尚未连接或连接未就绪',
    permission_denied: '当前操作尚未获得所需授权',
    outside_space: '当前空间未包含该助手',
    deleted: '原助手已删除，历史记录保留',
    unknown: '暂时无法核实可用性',
    loading: '正在读取可用性…',
  };
  function availabilityAccount() {
    const uid = typeof currentUserId === 'string' ? currentUserId : '';
    if (uid !== _availabilityAccount) {
      _availabilityAccount = uid;
      _availabilityGeneration += 1;
      _availabilityByScope.clear();
    }
    return uid;
  }
  function availabilityScope(target) {
    const uid = availabilityAccount();
    if (!uid) return null;
    const tg = target || 'conversation';
    if (tg === 'conversation') {
      const cid = currentCidSafe();
      if (!cid) return null;
      // The authoritative conversation record wins: "move to space" updates
      // the conversations array (unbinding deletes space_id), while the
      // personal-bot workbench binding is a cached projection. A present
      // record without a space is an unbind, never a fallback to the old one.
      let spaceId = '';
      let ownerAgentId = '';
      let fromRecord = false;
      try {
        const list = typeof conversations !== 'undefined' && Array.isArray(conversations) ? conversations : null;
        const row = list ? list.find((item) => item && item.conversation_id === cid) : null;
        if (row) {
          fromRecord = true;
          spaceId = typeof row.space_id === 'string' ? row.space_id : '';
          ownerAgentId = typeof row.personal_bot_agent_id === 'string' ? row.personal_bot_agent_id : '';
        }
      } catch (_) { /* 旧环境无该全局 */ }
      if (!fromRecord) {
        const binding = typeof root.getPersonalBotConversationBinding === 'function'
          ? root.getPersonalBotConversationBinding(cid) : null;
        spaceId = String(binding && binding.spaceId ? binding.spaceId : '');
        ownerAgentId = String(binding && binding.agentId ? binding.agentId : '');
      }
      return { key: `${_availabilityGeneration}|conversation|${cid}|${spaceId}|${ownerAgentId}`, target: tg, cid, spaceId, ownerAgentId };
    }
    if (tg === 'new-chat') {
      const spaceId = typeof root.getNewChatSpaceId === 'function' ? String(root.getNewChatSpaceId() || '') : '';
      const ownerAgentId = String(root.getNewTaskAssistant?.()?.agent_id || '');
      return { key: `${_availabilityGeneration}|new-chat|${spaceId}|${ownerAgentId}`, target: tg, cid: '', spaceId, ownerAgentId };
    }
    // auto/project: no trusted context in this package. Keep the original path
    // and never write a conversation/new-chat range.
    return null;
  }
  // Account lifecycle (hub login/logout/switch) invalidates every cached range
  // and in-flight reply. Subscribed through the same push API the account chip
  // uses; the renderer never chooses a recovery/authorization mode.
  function availabilityContextChanged() {
    _availabilityGeneration += 1;
    _availabilityByScope.clear();
    _availabilitySeq.clear();
    try { root.dispatchEvent(new CustomEvent('composer-availability-changed', { detail: { target: '' } })); } catch (_) { /* 非 DOM 环境 */ }
  }
  try {
    const onPush = root.cogseed && root.cogseed.onPushEvent;
    if (typeof onPush === 'function') {
      onPush('hub-account:state-changed', availabilityContextChanged);
      onPush('hub-account:login-result', availabilityContextChanged);
    }
  } catch (_) { /* 推送不可用时保留代次比较 */ }
  function availabilityEntry(target) {
    const scope = availabilityScope(target);
    return scope ? (_availabilityByScope.get(scope.key) || null) : null;
  }
  function availabilityInfo(target, key) {
    const entry = availabilityEntry(target);
    if (!entry || !entry.byAgentId) return null;
    return entry.byAgentId.get(String(key)) || null;
  }
  function availabilityState(target) {
    const entry = availabilityEntry(target);
    return entry ? entry.state : 'idle';
  }
  function reasonText(info) {
    if (!info || !info.primaryReason) return '';
    const key = String(info.primaryReason);
    const base = tr(`composer.members.reason.${key}`, REASON_FALLBACKS[key] || REASON_FALLBACKS.unknown);
    const others = Array.isArray(info.reasons)
      ? info.reasons.filter((reason) => reason && reason !== key)
      : [];
    return others.length
      ? `${base} · ${tr('composer.members.reason_more', '另有 {n} 项限制', { n: others.length })}`
      : base;
  }
  /** A ready host result that omits a configured agent means the host cannot
   *  currently verify it (deleted/unreadable catalog entry): it stays an
   *  unverified row, never an offerable one. */
  function readyMissingInfo(target) {
    if (availabilityState(target) !== 'ready') return null;
    return { primaryReason: 'unknown', reasons: ['unknown'], action: 'retry', selectable: false };
  }
  /** Row state for a configured candidate that the host has not verified yet. */
  function unverifiedInfo(target) {
    const state = availabilityState(target);
    // `idle` = no entry for this scope yet. With a bridge that means the host
    // fact for a supported scope is not read yet (scope switch/unbind) and must
    // not open the range; without any bridge (VM harness) the legacy path is
    // preserved. `loading`/`error` are read gaps and cannot be selected either.
    if (state === 'idle') {
      // No verified fact for this scope (scope switch/unbind/account cycle).
      // Only conversation/new-chat are supported scopes: with the canonical
      // bridge they must not offer anything until their read lands. auto and
      // project never get an availability scope (their own governing rules
      // still apply), and the bridge-less VM harness stays on the legacy path.
      const tg = target || 'conversation';
      const supported = tg === 'conversation' || tg === 'new-chat';
      const bridge = root.cogseed && typeof root.cogseed.invoke === 'function';
      return bridge && supported
        ? { primaryReason: 'loading', reasons: ['loading'], action: '', selectable: false }
        : null;
    }
    if (state === 'error') return { primaryReason: 'unknown', reasons: ['unknown'], action: 'retry', selectable: false };
    if (state !== 'ready') return { primaryReason: 'loading', reasons: ['loading'], action: '', selectable: false };
    return null;
  }
  function notifyAvailability(target) {
    try {
      // Same key the picker owner compares against (`targetKeyOf`), so a repaint
      // only happens for the range that actually finished reading.
      root.dispatchEvent(new CustomEvent('composer-availability-changed', { detail: { target: targetKeyOf(target) } }));
    } catch (_) { /* 非 DOM 环境 */ }
  }
  async function refreshAvailability(target) {
    const bridge = root.cogseed;
    if (!bridge || typeof bridge.invoke !== 'function') return;
    const scope = availabilityScope(target);
    if (!scope) return;
    const generation = _availabilityGeneration;
    const seq = (_availabilitySeq.get(scope.key) || 0) + 1;
    _availabilitySeq.set(scope.key, seq);
    const current = () => generation === _availabilityGeneration
      && _availabilitySeq.get(scope.key) === seq
      && availabilityScope(target)?.key === scope.key;
    // A pending read is not a fact: drop the old map so no stale selectable
    // entry can be used while the fresh context is loading.
    _availabilityByScope.set(scope.key, { state: 'loading', byAgentId: new Map() });
    notifyAvailability(target);
    let next;
    try {
      const payload = scope.target === 'conversation'
        ? { conversationId: scope.cid }
        : {
          ...(scope.spaceId ? { spaceId: scope.spaceId } : {}),
          ...(scope.ownerAgentId ? { ownerAgentId: scope.ownerAgentId } : {}),
        };
      const result = await bridge.invoke('personal_bot.collaboration_availability', payload);
      if (!current()) return;
      // Canonical error envelopes resolve with `{ok:false}`; malformed success
      // shapes must not be treated as "this person does not exist".
      if (!result || result.ok === false || !Array.isArray(result.candidates)) throw new Error('availability read failed');
      const byAgentId = new Map();
      for (const row of result.candidates) {
        if (!row || typeof row !== 'object' || typeof row.agentId !== 'string' || !row.agentId
          || typeof row.selectable !== 'boolean' || !Array.isArray(row.reasons)) {
          throw new Error('malformed availability');
        }
        byAgentId.set(row.agentId, row);
      }
      next = {
        state: 'ready',
        byAgentId,
        ownerAgentId: typeof result.ownerAgentId === 'string' ? result.ownerAgentId : '',
        spaceId: result.spaceId === undefined ? null : result.spaceId,
      };
    } catch (_) {
      if (!current()) return;
      next = { state: 'error', byAgentId: new Map() };
    }
    if (!current()) return;
    _availabilityByScope.set(scope.key, next);
    notifyAvailability(target);
  }

  function agentIndex() {
    const map = new Map();
    for (const agent of agentList()) {
      if (agent && agent.agent_id) map.set(String(agent.agent_id), agent);
    }
    return map;
  }

  function rawMembers(target) {
    return normalizeMembers(_membersByCid[targetKeyOf(target)]);
  }

  function getMembers(target) {
    return rawMembers(target).map((m) => ({ ...m }));
  }

  function normalizeMentionSidecar(list) {
    const out = [];
    for (const raw of (Array.isArray(list) ? list : [])) {
      if (!raw || typeof raw !== 'object' || !raw.id || !raw.name) continue;
      const start = Number(raw.start);
      const text = String(raw.text || `@${raw.name} `);
      if (!Number.isSafeInteger(start) || start < 0 || !text) continue;
      out.push({ id: String(raw.id), name: String(raw.name), start, end: start + text.length, text,
        ...(['contact', 'agent', 'commander'].includes(raw.kind) ? { kind: raw.kind } : {}),
      });
    }
    return out.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  function setMentionSidecar(target, list) {
    const key = targetKeyOf(target);
    const previous = normalizeMentionSidecar(_mentionSidecarByCid[key]);
    const next = normalizeMentionSidecar(list);
    const sameIdentity = (left, right) => left.id === right.id
      && left.name === right.name
      && left.text === right.text;
    const sameExactToken = (left, right) => sameIdentity(left, right)
      && left.start === right.start
      && left.end === right.end;
    const history = normalizeMentionSidecar(_mentionHistoryByTarget.get(key));
    for (const token of previous) {
      if (next.some((candidate) => sameIdentity(token, candidate))) continue;
      if (!history.some((candidate) => sameExactToken(token, candidate))) history.push(token);
    }
    const inactive = history
      .filter((token) => !next.some((candidate) => sameExactToken(token, candidate)))
      .slice(-50);
    if (inactive.length) _mentionHistoryByTarget.set(key, inactive);
    else _mentionHistoryByTarget.delete(key);
    if (next.length) _mentionSidecarByCid[key] = next;
    else delete _mentionSidecarByCid[key];
    saveMap(MENTION_SIDECAR_LS_KEY, _mentionSidecarByCid);
    return next.map((token) => ({ ...token }));
  }

  function mentionSidecarSnapshot(target) {
    return normalizeMentionSidecar(_mentionSidecarByCid[targetKeyOf(target)])
      .map((token) => ({ ...token }));
  }

  /** Authorize mention chips ingested from the rich-editor DOM. Ordinary
   * edits may only move already-active chooser tokens. A browser historyUndo
   * may additionally reactivate one session-archived token, but only when its
   * stable identity, token text, and exact range all match the deleted atom. */
  function syncMentionSidecarFromDom(target, list, opts) {
    const key = targetKeyOf(target);
    const candidates = normalizeMentionSidecar(list);
    const active = mentionSidecarSnapshot(target);
    const history = normalizeMentionSidecar(_mentionHistoryByTarget.get(key));
    const activeUsed = new Set();
    const historyUsed = new Set();
    const isHistoryUndo = opts && opts.inputType === 'historyUndo';
    const authorized = [];
    for (const candidate of candidates) {
      const activeIndex = active.findIndex((token, index) => (
        !activeUsed.has(index)
        && token.id === candidate.id
        && token.name === candidate.name
        && token.text === candidate.text
      ));
      if (activeIndex >= 0) {
        activeUsed.add(activeIndex);
        authorized.push({ ...candidate, kind: active[activeIndex].kind });
        continue;
      }
      if (!isHistoryUndo) continue;
      const historyIndex = history.findIndex((token, index) => (
        !historyUsed.has(index)
        && token.id === candidate.id
        && token.name === candidate.name
        && token.start === candidate.start
        && candidate.text.startsWith(token.text)
        && /^\s*$/.test(candidate.text.slice(token.text.length))
      ));
      if (historyIndex < 0) continue;
      historyUsed.add(historyIndex);
      // Undo may restore extra surrounding whitespace. Authorize only the
      // historical atom at its exact original range, never that extra suffix.
      authorized.push({ ...history[historyIndex] });
    }
    return setMentionSidecar(target, authorized);
  }

  /** Only chooser-created atoms carry identity. Exact atoms can move during
   * ordinary editing/undo, but typed or pasted display names have no sidecar
   * record and therefore never become an Agent mention. */
  function mentionTokensForTarget(target, text) {
    const src = String(text || '');
    const stored = mentionSidecarSnapshot(target);
    const used = new Set();
    const resolved = [];
    for (const token of stored) {
      let start = src.slice(token.start, token.end) === token.text ? token.start : -1;
      if (start < 0) {
        const candidates = [];
        let at = src.indexOf(token.text);
        while (at >= 0) {
          if (!used.has(at)) candidates.push(at);
          at = src.indexOf(token.text, at + 1);
        }
        if (candidates.length) {
          candidates.sort((a, b) => Math.abs(a - token.start) - Math.abs(b - token.start));
          start = candidates[0];
        }
      }
      if (start < 0 || used.has(start)) continue;
      used.add(start);
      resolved.push({ ...token, start, end: start + token.text.length, raw: token.text.trimEnd() });
    }
    const next = resolved.map(({ raw: _raw, ...token }) => token);
    if (JSON.stringify(next) !== JSON.stringify(stored)) setMentionSidecar(target, next);
    return resolved;
  }

  function mentionIdsForTarget(target, text) {
    return Array.from(new Set(mentionTokensForTarget(target, text).map((token) => token.id)));
  }

  /** 列表为空 = 默认由 CogSeed 接收（不落盘空数组以外的语义）。 */
  function setMembers(target, list, opts) {
    const key = targetKeyOf(target);
    const previous = rawMembers(target);
    const next = normalizeMembers(list);
    const nextKeys = new Set(next.map(memberKeyOf));
    const removedAgentIds = previous
      .map(memberKeyOf)
      .filter((id) => id && id !== COMMANDER_ID && !nextKeys.has(id));
    if (next.length) _membersByCid[key] = next;
    else delete _membersByCid[key];
    saveMap(MEMBERS_LS_KEY, _membersByCid);
    if (!opts || opts.silent !== true) {
      emitChange(target, {
        members: next,
        ...(removedAgentIds.length ? { removed_agent_ids: removedAgentIds } : {}),
      });
    }
    return next;
  }

  function isMember(target, memberKey) {
    return rawMembers(target).some((m) => memberKeyOf(m) === memberKey);
  }

  function addMember(target, member, opts) {
    const normalized = normalizeMember(member);
    if (!normalized) return null;
    const list = rawMembers(target);
    const key = memberKeyOf(normalized);
    if (list.some((m) => memberKeyOf(m) === key)) return list;
    list.push(normalized);
    // 重选排到末尾（FR-002）。
    return setMembers(target, list, opts);
  }

  function removeMember(target, memberKey, opts) {
    const list = rawMembers(target).filter((m) => memberKeyOf(m) !== memberKey);
    return setMembers(target, list, opts);
  }

  function clearMembers(target) {
    return setMembers(target, []);
  }

  /** 落地页选择的成员与配置跟随首条消息进入新会话（FR-016）。 */
  function transferTarget(fromTarget, toKey) {
    const from = targetKeyOf(fromTarget);
    const to = String(toKey || '');
    if (!from || !to || from === to) return;
    if (_membersByCid[from]) {
      _membersByCid[to] = normalizeMembers(_membersByCid[from]);
      delete _membersByCid[from];
      saveMap(MEMBERS_LS_KEY, _membersByCid);
    }
    if (_sourceConfigByCid[from]) {
      _sourceConfigByCid[to] = { ..._sourceConfigByCid[from] };
      delete _sourceConfigByCid[from];
      saveMap(SOURCE_CONFIG_LS_KEY, _sourceConfigByCid);
    }
    if (_mentionSidecarByCid[from]) {
      _mentionSidecarByCid[to] = normalizeMentionSidecar(_mentionSidecarByCid[from]);
      delete _mentionSidecarByCid[from];
      saveMap(MENTION_SIDECAR_LS_KEY, _mentionSidecarByCid);
    }
    resetDraftTracking(fromTarget);
    // 入口按新会话的来源重画（迁移发生在新会话挂载之后，不能等下次事件）。
    if (typeof window.refreshExecConfigChip === 'function') {
      try { window.refreshExecConfigChip(); } catch (_) {}
    }
  }

  /** 新建任务等「恢复默认」：清成员、清按来源配置、清标记基线。 */
  function resetTarget(target) {
    const key = targetKeyOf(target);
    delete _membersByCid[key];
    delete _sourceConfigByCid[key];
    delete _mentionSidecarByCid[key];
    saveMap(MEMBERS_LS_KEY, _membersByCid);
    saveMap(SOURCE_CONFIG_LS_KEY, _sourceConfigByCid);
    saveMap(MENTION_SIDECAR_LS_KEY, _mentionSidecarByCid);
    resetDraftTracking(target);
    emitChange(target, { reset: true });
  }

  // ─── 按来源的模型配置 ─────────────────────────────────────────────────────

  function getSourceConfig(target, sourceId) {
    const bucket = _sourceConfigByCid[targetKeyOf(target)];
    const entry = bucket && typeof bucket === 'object' ? bucket[sourceId] : null;
    if (!entry || typeof entry !== 'object') return null;
    const out = {};
    if (typeof entry.model === 'string' && entry.model) out.model = entry.model;
    if (typeof entry.modelLabel === 'string' && entry.modelLabel) out.modelLabel = entry.modelLabel;
    if (typeof entry.provider === 'string' && entry.provider) out.provider = entry.provider;
    if (EFFORT_VALUES.includes(entry.effort)) out.effort = entry.effort;
    return Object.keys(out).length ? out : null;
  }

  function setSourceConfig(target, sourceId, patch) {
    const key = targetKeyOf(target);
    const bucket = (_sourceConfigByCid[key] && typeof _sourceConfigByCid[key] === 'object')
      ? { ..._sourceConfigByCid[key] }
      : {};
    if (patch === null || patch === undefined) delete bucket[sourceId];
    else {
      const next = { ...(bucket[sourceId] || {}) };
      for (const field of ['model', 'modelLabel', 'provider']) {
        if (Object.prototype.hasOwnProperty.call(patch, field)) {
          if (patch[field]) next[field] = String(patch[field]);
          else delete next[field];
        }
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'effort')) {
        if (EFFORT_VALUES.includes(patch.effort)) next.effort = patch.effort;
        else delete next.effort;
      }
      if (Object.keys(next).length) bucket[sourceId] = next;
      else delete bucket[sourceId];
    }
    if (Object.keys(bucket).length) _sourceConfigByCid[key] = bucket;
    else delete _sourceConfigByCid[key];
    saveMap(SOURCE_CONFIG_LS_KEY, _sourceConfigByCid);
    emitChange(target, { sourceId, patch: patch || null });
    return getSourceConfig(target, sourceId);
  }

  /** 某来源的配置套数（入口按套数切换形态，FR-008）。 */
  function configGroups(target) {
    return configGroupsFrom(rawMembers(target), agentIndex());
  }

  /** 会话内提交快照用的按来源配置：{ internal?, [agentId]? }。 */
  function sourceConfigSnapshot(target) {
    const key = targetKeyOf(target);
    const bucket = _sourceConfigByCid[key];
    if (!bucket || typeof bucket !== 'object') return null;
    const live = new Set(configGroups(target).map((g) => g.id));
    const out = {};
    for (const [sourceId, value] of Object.entries(bucket)) {
      if (!live.has(sourceId)) continue;
      if (value && typeof value === 'object' && Object.keys(value).length) out[sourceId] = { ...value };
    }
    return Object.keys(out).length ? out : null;
  }

  function draftSelectionSnapshot(target) {
    return {
      members: getMembers(target),
      sourceConfigs: sourceConfigSnapshot(target),
      mentions: mentionSidecarSnapshot(target),
    };
  }

  function restoreDraftSnapshot(target, snapshot) {
    const key = targetKeyOf(target);
    const value = snapshot && typeof snapshot === 'object' ? snapshot : {};
    const members = normalizeMembers(value.members);
    if (members.length) _membersByCid[key] = members;
    else delete _membersByCid[key];
    const configs = value.sourceConfigs && typeof value.sourceConfigs === 'object'
      ? { ...value.sourceConfigs }
      : null;
    if (configs && Object.keys(configs).length) _sourceConfigByCid[key] = configs;
    else delete _sourceConfigByCid[key];
    saveMap(MEMBERS_LS_KEY, _membersByCid);
    saveMap(SOURCE_CONFIG_LS_KEY, _sourceConfigByCid);
    setMentionSidecar(target, value.mentions || []);
    resetDraftTracking(target);
    emitChange(target, { restored: true, members });
  }

  // ─── 变更广播 ─────────────────────────────────────────────────────────────

  function emitChange(target, detail) {
    try {
      root.dispatchEvent(new CustomEvent('composer-members-change', {
        detail: { target: target || 'conversation', ...(detail || {}) },
      }));
    } catch (_) { /* non-DOM 环境 */ }
    if (typeof window.refreshExecConfigChip === 'function') {
      try { window.refreshExecConfigChip(); } catch (_) {}
    }
  }

  function resetDraftTracking(target) {
    const key = targetKeyOf(target);
    _baseline.delete(key);
    _lastPresent.delete(key);
    _mentionHistoryByTarget.delete(key);
  }

  function seedDraftTracking(target, text) {
    const key = targetKeyOf(target);
    const present = new Set(mentionIdsForTarget(target, text));
    _lastPresent.set(key, present);
    const baseline = new Set(_baseline.get(key) || []);
    const memberIds = new Set(rawMembers(target).filter((member) => member.kind !== 'contact').map(memberKeyOf));
    // Only selected local members can be restored by undo, not draft-only addresses.
    for (const id of present) if (memberIds.has(id)) baseline.add(id);
    _baseline.set(key, baseline);
    return present;
  }

  /**
   * 用户编辑草稿后的同步：删除最后一个标记＝取消成员；撤销恢复标记＝恢复成员。
   * 返回 { changed, removed, restored }。
   */
  function syncFromDraft(target, text) {
    const key = targetKeyOf(target);
    const members = rawMembers(target);
    const baseline = _baseline.get(key) || new Set();
    const lastPresent = _lastPresent.get(key) || new Set();
    const result = syncDraftMembers({
      members,
      text,
      baseline,
      lastPresent,
      table: mentionTableFrom(agentList()),
      present: new Set(mentionIdsForTarget(target, text)),
    });
    const changed = result.removed.length > 0 || result.restored.length > 0;
    if (changed) {
      const next = result.members.slice();
      const index = agentIndex();
      for (const id of result.restored) {
        if (id === COMMANDER_ID) { next.push(commanderMember()); continue; }
        const agent = index.get(id);
        next.push({ kind: 'agent', id, name: (agent && agent.name) || id });
      }
      setMembers(target, next, { silent: true });
    }
    _lastPresent.set(key, result.present);
    const baselineNext = new Set(baseline);
    const memberIds = new Set(rawMembers(target).filter((member) => member.kind !== 'contact').map(memberKeyOf));
    for (const id of result.present) if (memberIds.has(id)) baselineNext.add(id);
    _baseline.set(key, baselineNext);
    if (changed) {
      emitChange(target, {
        members: result.members,
        ...(result.removed.length
          ? { removed_agent_ids: result.removed.filter((id) => id !== COMMANDER_ID) }
          : {}),
      });
    }
    return { changed, removed: result.removed, restored: result.restored };
  }

  // ─── 正文标记插入 / 移除 ──────────────────────────────────────────────────

  function composerTextarea(target) {
    try {
      return document.getElementById(inputIdOf(target));
    } catch (_) {
      return null;
    }
  }

  function refreshComposer(target) {
    const inputId = inputIdOf(target);
    try {
      if (typeof syncChatRichComposerFromTextarea === 'function'
        && syncChatRichComposerFromTextarea(inputId)) return;
    } catch (_) { /* 富编辑器不可用时降级到 textarea */ }
  }

  function dispatchComposerInput(textarea) {
    if (!textarea) return;
    try { textarea.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
  }

  /** 插入点名标记（去重）；`pendingAt` 为刚输入的 `@` 位置，命中即替换。 */
  function insertMention(target, member, opts) {
    const normalized = normalizeMember(member);
    const textarea = composerTextarea(target);
    if (!normalized || !textarea) return false;
    const key = memberKeyOf(normalized);
    const text = String(textarea.value || '');
    const tokens = mentionTokensForTarget(target, text);
    const existing = tokens.find((token) => token.id === key);
    const pendingAt = (opts && typeof opts.pendingAt === 'number') ? opts.pendingAt : null;

    if (existing && pendingAt === null) {
      // 同一成员不重复插入；把光标放到已有标记之后即可。
      setCaret(textarea, existing.end);
      refreshComposer(target);
      return true;
    }
    if (existing && pendingAt !== null
      && pendingAt >= existing.start && pendingAt < existing.end) {
      setCaret(textarea, existing.end);
      refreshComposer(target);
      return true;
    }

    let at = pendingAt === null ? caretIndex(textarea, text) : pendingAt;
    if (pendingAt !== null && text[at] !== '@') at = caretIndex(textarea, text);
    // 光标落在某个标记内部时排到它后面，绝不拆开已有标记（FR-005）。
    const containing = tokens.find((token) => at > token.start && at < token.end);
    if (containing) {
      // 光标在标记内部：排到标记之后，并跳过它后面的分隔空格（不制造双空格）。
      at = containing.end;
      if (text[at] === ' ') at += 1;
    }

    const replace = pendingAt !== null && text[at] === '@' ? 1 : 0;
    const name = normalized.name || key;
    const leading = at > 0 && !/\s/.test(text[at - 1]) ? ' ' : '';
    const token = `${leading}@${name} `;
    textarea.value = text.slice(0, at) + token + text.slice(at + replace);
    const retained = tokens
      .filter((item) => item.end <= at || item.start >= at + replace)
      .map((item) => {
        if (item.start < at) return item;
        const shift = token.length - replace;
        return { ...item, start: item.start + shift, end: item.end + shift };
      });
    retained.push({ id: key, name, kind: normalized.kind, start: at + leading.length, text: `@${name} ` });
    setMentionSidecar(target, retained);
    const caret = at + token.length;
    setCaret(textarea, caret);
    refreshComposer(target);
    dispatchComposerInput(textarea);
    return true;
  }

  /** 删除某成员在草稿里的全部标记（从底部取消勾选时调用）。 */
  function removeMentions(target, memberKey) {
    const textarea = composerTextarea(target);
    if (!textarea) return false;
    let text = String(textarea.value || '');
    const tokens = mentionTokensForTarget(target, text)
      .filter((token) => token.id === memberKey)
      .reverse();
    if (!tokens.length) return false;
    for (const token of tokens) {
      const end = text[token.end] === ' ' ? token.end + 1 : token.end;
      text = text.slice(0, token.start) + text.slice(end);
    }
    textarea.value = text;
    setMentionSidecar(target, mentionTokensForTarget(target, text));
    setCaret(textarea, text.length);
    refreshComposer(target);
    dispatchComposerInput(textarea);
    return true;
  }

  function caretIndex(textarea, text) {
    const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : text.length;
    return Math.max(0, Math.min(start, text.length));
  }

  /**
   * 标记整块删除（FR-005）：光标紧邻、选区部分覆盖、剪切等路径都删掉整个标记，
   * 并顺带带走一个分隔空格，不误删任务文字。
   */
  function deleteMentionAtCaret(input, direction, target) {
    if (!input) return false;
    const text = String(input.value || '');
    const resolvedTarget = target || (input && input.id === 'new-chat-input' ? 'new-chat' : 'conversation');
    const tokens = mentionTokensForTarget(resolvedTarget, text);
    if (!tokens.length) return false;
    const start = typeof input.selectionStart === 'number' ? input.selectionStart : 0;
    const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
    let hit;
    if (start !== end) {
      hit = tokens.filter((token) => start < token.end && end > token.start);
      if (!hit.length) return false;
    } else {
      const token = tokens.find((item) => (direction === 'backward'
        ? (start > item.start && start <= item.end)
          || (start === item.end + 1 && text[item.end] === ' ')
        : (start >= item.start && start < item.end)));
      if (!token) return false;
      hit = [token];
    }
    let from = Math.min(start, ...hit.map((token) => token.start));
    let to = Math.max(end, ...hit.map((token) => token.end));
    if (hit.some((token) => token.end === to) && text[to] === ' ') to += 1;
    else if (start === end && from > 0 && text[from - 1] === ' ') from -= 1;
    input.value = text.slice(0, from) + text.slice(to);
    setMentionSidecar(resolvedTarget, tokens
      .filter((token) => !hit.includes(token))
      .map((token) => token.start >= to
        ? { ...token, start: token.start - (to - from), end: token.end - (to - from) }
        : token));
    try { input.setSelectionRange(from, from); } catch (_) {}
    dispatchComposerInput(input);
    return true;
  }

  function setCaret(textarea, index) {
    try { textarea.setSelectionRange(index, index); } catch (_) {}
  }

  // ─── 候选列表（会话成员 / 本条点名） ──────────────────────────────────────

  function memberRows(target, mode) {
    const members = rawMembers(target);
    const owner = primaryAssistant(target);
    // 「本条点名」模式勾选的是草稿里已有的标记，不改变会话成员（FR-002）。
    const checked = mode === 'mentions'
      ? new Set(mentionIdsForTarget(target, (composerTextarea(target) || {}).value))
      : new Set(members.map(memberKeyOf));
    const rows = [];

    // 勾选态＝真实已选（原型 list() 同语义）：名单为空时 CogSeed 也不勾选——
    // "默认接收"由入口的 aria-label 说明，列表只反映真实选择。
    if (owner) rows.push({
      key: owner.id, kind: owner.kind || 'agent', group: 'owner', name: owner.name,
      description: tr('composer.members.primary_hint', '负责本会话的协调、执行与最终交付'),
      checked: mode === 'mentions' ? checked.has(owner.id) : true,
      fixed: mode !== 'mentions',
    });
    else rows.push({
      key: COMMANDER_ID,
      kind: 'commander',
      group: '',
      name: commanderName(),
      description: tr('composer.members.commander_hint', '默认接收者，也可参与协作'),
      checked: checked.has(COMMANDER_ID),
    });

    const memberIds = new Set(members
      .filter((member) => member.kind === 'agent')
      .map((member) => memberKeyOf(member)));
    for (const agent of candidateAgentList()) {
      if (!agent || !agent.agent_id) continue;
      const key = String(agent.agent_id);
      if (key === owner?.id) continue;
      const external = isExternalAgentRecord(agent);
      const info = availabilityInfo(target, key) || readyMissingInfo(target) || unverifiedInfo(target);
      const blocked = !!(info && info.selectable === false);
      const reason = blocked ? reasonText(info) : '';
      // 已选成员即使不可用也保留可勾选行，否则用户无法移除（任务书 §3.2）。
      const removable = blocked && mode === 'members' && memberIds.has(key);
      rows.push({
        key,
        kind: 'agent',
        group: external ? 'external' : 'task',
        name: String(agent.name || key),
        description: reason || describeAgent(agent, external),
        checked: blocked ? removable : checked.has(key),
        ...(blocked && removable ? { retained: true, action: info.action || '', reasons: info.reasons || [] } : {}),
        ...(blocked && !removable ? { unavailable: true, action: info.action || '', reasons: info.reasons || [] } : {}),
      });
    }

    // 已选成员但不在候选里（被空间排除 / 已停用 / 已删除）：仍保留一行可取消的
    // 选中项。否则成员在列表里彻底消失，用户既看不到也无法移除。
    const listed = new Set(rows.map((row) => String(row.key)));
    // 联系人（A2A）：点名联系人＝点名该联系人的助理；离线按不可选处理，
    // 与现有不可选成员的锁图标路径一致（PRD FR-14/FR-15）。
    for (const contact of candidateContactList()) {
      const key = contact && contact.user_id ? String(contact.user_id) : '';
      if (!key || listed.has(key)) continue;
      const contactName = String(contact.name || key);
      rows.push({
        key,
        kind: 'contact',
        group: 'contact',
        name: contactName,
        // 原型口径：在线＝「向 TA 的助理提问」，离线＝「离线」。
        description: contact.online === false
          ? tr('composer.members.contact_offline', '离线')
          : tr('composer.members.contact_hint', '向 TA 的助理提问'),
        checked: checked.has(key),
        ...(contact.online === false ? { unavailable: true } : {}),
      });
      listed.add(key);
    }
    const index = agentIndex();
    for (const member of members) {
      const key = memberKeyOf(member);
      if (member.kind !== 'agent' || !key || listed.has(key)) continue;
      const agent = index.get(key) || null;
      const retainedInfo = availabilityInfo(target, key);
      const verified = retainedInfo || (availabilityState(target) === 'ready'
        ? { primaryReason: 'unknown', reasons: ['unknown'], action: 'retry', selectable: false }
        : unverifiedInfo(target));
      const blocked = !!(verified && verified.selectable === false);
      const retainedReason = verified && verified.primaryReason ? reasonText(verified) : '';
      // Members mode keeps the removability contract; body mentions mode must
      // not turn a stopped/missing/unverified member into a new mention.
      const mentionBlocked = mode === 'mentions' && blocked;
      rows.push({
        key,
        kind: 'agent',
        group: agent ? (isExternalAgentRecord(agent) ? 'external' : 'task') : 'task',
        name: String(member.name || (agent && agent.name) || key),
        description: retainedReason || (agent
          ? describeAgent(agent, isExternalAgentRecord(agent))
          : tr('composer.members.retained_hint', '已选成员，仍可取消')),
        checked: true,
        ...(mentionBlocked
          ? { unavailable: true, action: verified.action || '', reasons: verified.reasons || [] }
          : { retained: true, ...(verified && verified.action ? { action: verified.action } : {}), ...(verified && verified.reasons ? { reasons: verified.reasons } : {}) }),
      });
      listed.add(key);
    }

    // Main 投影里存在、但既有可执行目录过滤掉的条目（典型：已停用）：按宿主
    // 原因显示，而不是静默消失。仍保留下方 out-of-scope 回退，供读取失败时
    // 沿用原空间提示。
    const availability = availabilityEntry(target);
    if (availability && availability.state === 'ready') {
      for (const [key, info] of availability.byAgentId) {
        if (!info || listed.has(key) || key === owner?.id) continue;
        const record = index.get(key) || null;
        const external = info.kind === 'external';
        const blocked = info.selectable === false;
        rows.push({
          key,
          kind: 'agent',
          group: external ? 'external' : 'task',
          name: String((record && record.name) || info.name || key),
          description: blocked ? reasonText(info) : describeAgent(record || {}, external),
          checked: false,
          ...(blocked ? { unavailable: true, action: info.action || '', reasons: info.reasons || [] } : {}),
        });
        listed.add(key);
      }
    }

    // 空间作用域排除的内部 Task Agent：显示原因，而不是静默消失（PRD AC-04）。
    for (const agent of outOfScopeAgentList()) {
      if (!agent || !agent.agent_id) continue;
      const key = String(agent.agent_id);
      if (listed.has(key)) continue;
      rows.push({
        key,
        kind: 'agent',
        group: 'task',
        name: String(agent.name || key),
        description: tr('composer.members.out_of_scope', '不在当前空间能力范围，可在工作空间配置中添加'),
        checked: false,
        unavailable: true,
      });
      listed.add(key);
    }
    return rows;
  }

  function describeAgent(agent, external) {
    const runtime = (agent && agent.runtime) || {};
    if (external) {
      const cli = runtime.cli || runtime.kind || '';
      return tr('composer.members.external_hint', '本机 {cli} 命令行', { cli });
    }
    const desc = (typeof pickDesc === 'function') ? pickDesc(agent, (typeof getLang === 'function' ? getLang() : 'zh')) : '';
    return String(desc || '').trim() || tr('composer.members.task_hint', '可协作的本机助手');
  }

  /** 分组顺序与原型一致：CogSeed → 外接 Agent → Task Agent（组内保持原序）。 */
  const GROUP_RANK = { '': 0, owner: 0, external: 1, task: 2, contact: 3 };
  function orderRowsByGroup(rows) {
    return rows
      .map((row, index) => ({ row, index }))
      .sort((a, b) => (GROUP_RANK[a.row.group] ?? 3) - (GROUP_RANK[b.row.group] ?? 3)
        || a.index - b.index)
      .map((entry) => entry.row);
  }

  function filterRows(rows, filter) {
    const q = String(filter || '').trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) => `${row.name} ${row.description}`.toLowerCase().includes(q));
  }

  /** 成员行：勾选控件必须来自共享原语（shared-ui-adoption-guard），
   *  行本身只是 agents.js 绑定的点击目标，因此用 div 承载、由 uiCheckbox
   *  提供勾选状态与可访问名（tabindex=-1：焦点仍由选择器输入框统一托管，
   *  Enter 走 .active 行的既有键盘路径）。 */
  function createMemberRow(row, mode, target) {
    const item = document.createElement('div');
    item.className = `skill-picker-item composer-member-row${row.checked ? ' is-checked' : ''}${row.unavailable ? ' is-unavailable' : ''}`;
    if (row.fixed) {
      item.dataset.composerMemberFixed = row.key;
      item.setAttribute('aria-disabled', 'true');
      item.title = row.description || '';
    } else if (row.unavailable) {
      // 不可选行不进 [data-composer-member]：点击绑定与键盘 roving 都按该属性
      // 选取，因此这里天然不会被选中，只负责说明原因。
      item.dataset.composerMemberUnavailable = row.key;
      item.setAttribute('aria-disabled', 'true');
      item.title = row.description || '';
    } else {
      item.dataset.composerMember = row.key;
      item.dataset.memberKind = row.kind;
      item.dataset.memberName = row.name;
    }
    const rowLabel = row.fixed
      ? tr('composer.members.primary_aria', '主助手 {name}，负责协调与交付', { name: row.name })
      : mode === 'mentions'
      ? tr('composer.members.mention_aria', '点名 {name}', { name: row.name })
      : tr('composer.members.member_aria', '选择会话成员 {name}', { name: row.name });

    const check = document.createElement('span');
    check.className = 'composer-member-check';
    if (row.unavailable) {
      // 不可选：共享勾选框不出现，改用共享图标说明「被排除」而不是「未勾选」。
      if (typeof root.uiIconHtml === 'function') {
        check.innerHTML = root.uiIconHtml('lock', 'composer-member-lock');
      }
    } else if (typeof root.uiCheckbox === 'function') {
      check.innerHTML = root.uiCheckbox({
        id: `composer-member-${String(row.key).replace(/[^A-Za-z0-9_-]/g, '-')}`,
        label: rowLabel,
        checked: !!row.checked,
        disabled: !!row.fixed,
        attrs: { 'data-composer-member-check': row.key, tabindex: '-1' },
      });
    }
    item.appendChild(check);

    const body = document.createElement('span');
    body.className = 'composer-member-body';
    const name = document.createElement('span');
    name.className = 'skill-picker-item-name';
    name.textContent = row.name;
    body.appendChild(name);
    if (row.description) {
      const desc = document.createElement('span');
      desc.className = 'skill-picker-item-desc';
      desc.textContent = row.description;
      body.appendChild(desc);
    }
    // P1-A：受控导航入口。只在宿主给出 action 时出现；它不授予选择/执行，
    // 只打开原管理/连接/空间入口，且保留当前会话、空间与草稿。
    if (row.action && typeof root.uiButton === 'function') {
      const actionId = String(row.action);
      const manage = document.createElement('span');
      manage.className = 'composer-member-manage';
      manage.innerHTML = root.uiButton({
        label: actionId === 'retry'
          ? tr('composer.members.retry_availability', '重新读取')
          : tr('composer.members.manage', '去管理'),
        role: 'ghost',
        size: 'sm',
        attrs: { 'data-composer-member-manage': actionId, 'data-composer-member-manage-id': String(row.key) },
      });
      const button = manage.querySelector('[data-composer-member-manage]');
      if (button) {
        button.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (actionId === 'retry') { void refreshAvailability(target); return; }
          if (typeof root.openAssistantAvailabilityTarget === 'function') {
            void root.openAssistantAvailabilityTarget(actionId, String(row.key));
          }
        });
      }
      body.appendChild(manage);
    }
    item.appendChild(body);
    return item;
  }

  const GROUP_LABELS = {
    owner: () => tr('composer.members.group_owner', '当前主助手'),
    cogseed: () => tr('composer.members.group_cogseed', 'CogSeed'),
    external: () => tr('composer.members.group_external', '外接智能体'),
    task: () => tr('composer.members.group_task', '助手'),
    contact: () => tr('composer.members.group_contact', '联系人'),
  };

  function buildPickerList(target, mode, filter) {
    const fragment = document.createDocumentFragment();
    const rows = orderRowsByGroup(filterRows(memberRows(target, mode), filter));
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'skill-picker-empty';
      empty.textContent = tr('composer.members.no_match', '未找到匹配的智能体');
      fragment.appendChild(empty);
      return fragment;
    }
    const scopeHint = memberScopeHint();
    if (scopeHint && !filter) {
      const hint = document.createElement('div');
      hint.className = 'skill-picker-empty-hint';
      hint.textContent = scopeHint;
      fragment.appendChild(hint);
    }
    // 可用性读取失败要显式说明并可重试，不能静默退回到「像是没有这个人」。
    if (availabilityState(target) === 'error' && !filter) {
      const hint = document.createElement('div');
      hint.className = 'skill-picker-empty-hint composer-availability-hint';
      hint.textContent = tr('composer.members.availability_failed', '暂时无法读取协作可用性');
      if (typeof root.uiButton === 'function') {
        const retry = document.createElement('span');
        retry.className = 'composer-availability-retry';
        retry.innerHTML = root.uiButton({
          label: tr('composer.members.retry_availability', '重新读取'),
          role: 'ghost', size: 'sm', attrs: { 'data-composer-availability-retry': '1' },
        });
        retry.querySelector('[data-composer-availability-retry]')?.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          void refreshAvailability(target);
        });
        hint.appendChild(retry);
      }
      fragment.appendChild(hint);
    }
    let group = '';
    for (const row of rows) {
      // 原型：group 为空的行（CogSeed）不出标题，只给外接 / Task Agent 分组。
      if (row.group && row.group !== group) {
        group = row.group;
        const label = document.createElement('div');
        label.className = 'skill-picker-group-label';
        label.textContent = group === 'task' && primaryAssistant(target)
          ? tr('composer.members.group_collaborators', '可协作助手')
          : GROUP_LABELS[group] ? GROUP_LABELS[group]() : group;
        fragment.appendChild(label);
      }
      fragment.appendChild(createMemberRow(row, mode, target));
    }
    return fragment;
  }

  /** 候选列表底部的计数 + 完成（PRD FR-006：搜索/关闭/完成都要可用）。 */
  function ensurePickerChrome(picker) {
    if (!picker) return null;
    let foot = picker.querySelector('.composer-members-foot');
    if (!foot) {
      foot = document.createElement('div');
      foot.className = 'skill-picker-foot composer-members-foot';
      const count = document.createElement('span');
      count.className = 'composer-members-count';
      foot.appendChild(count);
      const done = document.createElement('span');
      done.className = 'composer-members-done';
      done.innerHTML = (typeof window.uiButton === 'function')
        ? window.uiButton({
          label: tr('composer.members.done', '完成'),
          role: 'ghost',
          size: 'sm',
          attrs: { 'data-composer-members-done': '1' },
        })
        : '';
      foot.appendChild(done);
      picker.appendChild(foot);
    }
    return foot;
  }

  function updatePickerChrome(picker, target, mode) {
    const foot = ensurePickerChrome(picker);
    if (!foot) return;
    // 关闭弹窗时 footer 被隐藏（收起「完成」）；重开成员列表必须恢复可见性，
    // 否则完成入口再也回不来（验收报告 MA-07）。
    foot.hidden = false;
    const count = foot.querySelector('.composer-members-count');
    if (count) {
      count.textContent = mode === 'mentions'
        ? tr('composer.members.mention_count', '本条点名 {n} 个', { n: mentionCountInDraft(target) })
        : tr('composer.members.count', '会话成员 {n} 个', { n: displayedMembers(target).length });
    }
  }

  function mentionCountInDraft(target) {
    const textarea = composerTextarea(target);
    if (!textarea) return 0;
    return mentionIdsForTarget(target, textarea.value).length;
  }

  // ─── 对外 API ─────────────────────────────────────────────────────────────

  const api = {
    COMMANDER_ID,
    INTERNAL_SOURCE,
    memberKeyOf,
    commanderMember,
    commanderName,
    normalizeMembers,
    effectiveMembers,
    isExternalAgentRecord,
    configGroupsFrom,
    memberSummary,
    agentMemberIds,
    mentionTableFrom,
    mentionTokensIn,
    mentionIdsIn,
    mentionTokensForTarget,
    mentionIdsForTarget,
    setMentionSidecar,
    mentionSidecarSnapshot,
    syncMentionSidecarFromDom,
    syncDraftMembers,
    getMembers,
    setMembers,
    addMember,
    removeMember,
    clearMembers,
    resetTarget,
    transferTarget,
    isMember,
    getSourceConfig,
    setSourceConfig,
    configGroups,
    sourceConfigSnapshot,
    draftSelectionSnapshot,
    restoreDraftSnapshot,
    resetDraftTracking,
    seedDraftTracking,
    syncFromDraft,
    insertMention,
    removeMentions,
    deleteMentionAtCaret,
    buildPickerList,
    orderRowsByGroup,
    updatePickerChrome,
    memberRows: (target, mode) => memberRows(target, mode),
    availabilityState,
    refreshAvailability,
    availabilityFor: (target) => availabilityEntry(target),
    reasonTextFor: reasonText,
    inputIdOf,
    targetKeyOf,
    currentCidSafe,
  };

  root.composerMembers = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
