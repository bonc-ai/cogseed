const _agentsLog = createLogger('agents');
// ─── Agents (three-column: list / detail / inline edit chat) ───

function _agentsTrackClick(action, data) {
  try { if (window.Monitor) (() => {})(action, data || {}); } catch (_) {}
}

function _agentsTrackEvent(action, data) {
  void action;
  void data;
}

function _agentsTrackError(action, data) {
  void action;
  void data;
}

let _agentsCache = null;
let _shelfIds = new Set();
// S4（specs/009-agent-skill-pages）：智能体页的子视图（home = 首页三组，mine = 我的智能体）。
let _agentsSubView = 'home';
// 「已安装的智能体」状态筛选：'' 全部 / 'update' 有更新 / 'off' 已停用。
let _agentsInstalledFilter = '';
let _agentsCatalogWired = false;
let _agentsSearchComposing = false;
// Startup holds a deliberately small identity cache for chat mentions and
// avatars. The Agents tab upgrades it to the complete listing on first entry.
let _agentsCacheIsSummary = false;
let _agentsLoadInFlight = null;
let _agentsSearchQuery = '';
let _selectedAgent = null; // { id, name, source }
let _agentEditing = false;
let _agentFieldSaveTimer = null;
let _agentEditRequest = 0;
let _agentDetailRequest = 0;
let _agentOpenRequest = 0;
// Persisted replies and local keystrokes have separate ownership: a saved
// older value may update identity, but must not replace newer unsaved input.
const _agentFieldInputVersions = new Map();
const _agentFieldSaveVersions = new Map();
function _agentFieldVersionKey(agentId, field) {
  return JSON.stringify([typeof currentUserId === 'undefined' ? null : currentUserId,
    _agentAccountGeneration, agentId, field]);
}
let _agentSkillNameRows = null;
let _agentSkillNameLoadInFlight = null;
const _COMMANDER_AGENT_ID = 'commander';
let _commanderAgentMemoryEntries = [];
let _commanderAgentAvatar = null;
let _commanderAgentProfile = null;
let _commanderAgentRuntimeStats = null;
let _commanderAgentStateInFlight = null;

function _agentUiIconHtml(name, className) {
  if (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function') {
    return window.uiIconHtml(name, className);
  }
  return '';
}

// Mirror of `agents.ts::RESERVED_AGENT_NAMES` so the renderer can fail fast
// without a round-trip. Server is still authoritative — this is just UX.
const _RESERVED_AGENT_NAMES = new Set(['指挥官', '总指挥', 'コマンダー', '司令官', 'commander', 'cogseed']);
/** Look up the localized "External · <Brand>" label for an agent runtime
 *  type. The external badge (formerly "CLI · X") is the single
 *  user-facing tag for cli-runtime agents — name surfaces consistently
 *  in cards, detail page, and edit form. */
function _cliBadgeLabel(type) {
  const key = 'agent.external_badge.' + type;
  const v = t(key);
  if (!v || v === key) {
    const externalWord = t('agent.external_word');
    const word = (externalWord && externalWord !== 'agent.external_word') ? externalWord : 'External';
    return word + ' · ' + type;
  }
  return v;
}

function _isReservedAgentName(name) {
  const key = String(name || '').replace(/\s+/g, '').toLowerCase();
  return _RESERVED_AGENT_NAMES.has(key);
}

function _agentSource(source) {
  return (typeof normalizeCatalogSource === 'function')
    ? normalizeCatalogSource(source)
    : String(source || '');
}

function _isAgentProfileMock() {
  return false;
}


// CLI custom-provider bindings are intentionally renderer-only here: the
// provider list is masked by main IPC and the selected `cp:<id>` is stored
// with the CLI runtime. Claude accepts Anthropic providers; Codex accepts
// OpenAI providers. Other CLI runtimes keep their CLI-owned configuration.
function _cliProviderProtocol(cli) {
  if (cli === 'claude') return 'anthropic';
  if (cli === 'codex') return 'openai';
  return '';
}

function filterCliProviders(cli, providers) {
  const protocol = _cliProviderProtocol(cli);
  if (!protocol || !Array.isArray(providers)) return [];
  return providers.filter((provider) => provider && provider.protocol === protocol);
}

function normalizeCliProviderSelection(cli, selectedId, providers) {
  if (!selectedId) return '';
  const match = String(selectedId).match(/^cp:(.+)$/);
  if (!match) return '';
  return filterCliProviders(cli, providers).some((provider) => String(provider.id) === match[1])
    ? selectedId
    : '';
}

function withCliProviderSelection(runtime, selectedId) {
  const next = { ...(runtime || {}) };
  delete next.cli_provider_id;
  if (selectedId) next.cli_provider_id = selectedId;
  return next;
}

let _externalCliProviders = [];
let _externalCliProviderSelect = null;

async function _loadExternalCliProviders() {
  const res = await window.cogseed.invoke('customProviders.list');
  _externalCliProviders = (res && res.ok && Array.isArray(res.providers)) ? res.providers : [];
  return _externalCliProviders;
}

/** 「外接」tab 字段在选卡片之前置灰但不隐藏，弹窗高度不随选择变化（2026-10-20）。 */
function _setExternalFieldsIdle(idle) {
  const fields = document.getElementById('agent-ext-fields');
  if (!fields) return;
  fields.classList.toggle('is-idle', idle);
  for (const el of fields.querySelectorAll('input, textarea')) el.disabled = idle;
  if (idle) _renderExternalCliProviderSelect(null);
}

function _renderExternalCliProviderSelect(cli, selectedId = '') {
  const row = document.getElementById('agent-ext-provider-row');
  const mount = document.getElementById('agent-modal-ext-provider-select');
  if (!row || !mount) return;
  const providers = filterCliProviders(cli, _externalCliProviders);
  const compatibleSelected = normalizeCliProviderSelection(cli, selectedId, _externalCliProviders);
  // 只有 Claude Code / Codex 能选供应商；其他的（或还没选）这一行照常占位、置灰并说明，
  // 不显示 / 隐藏，免得弹窗高度跳动。
  const supported = cli === 'claude' || cli === 'codex';
  if (!supported) {
    const label = cli ? t('agent_modal.ext_provider_na') : t('agent_modal.ext_provider_none');
    if (!_externalCliProviderSelect) {
      _externalCliProviderSelect = _aiSelectMount(mount, { options: [{ value: '', label }], value: '', placeholder: label });
    } else {
      _externalCliProviderSelect.setOptions([{ value: '', label }], { value: '' });
    }
    const trigger = mount.querySelector('.ai-select-trigger');
    if (trigger) trigger.disabled = true;
    return;
  }
  const options = [
    { value: '', label: t('agent_modal.ext_provider_none') },
    ...providers.map((provider) => ({
      value: `cp:${provider.id}`,
      label: provider.name || provider.id,
      hint: provider.apiKeyMasked || provider.baseUrl || '',
    })),
  ];
  if (!_externalCliProviderSelect) {
    _externalCliProviderSelect = _aiSelectMount(mount, {
      options, value: compatibleSelected,
      placeholder: t('agent_modal.ext_provider_none'),
    });
  } else {
    _externalCliProviderSelect.setOptions(options, { value: compatibleSelected });
  }
  const freshTrigger = mount.querySelector('.ai-select-trigger');
  if (freshTrigger) freshTrigger.disabled = false;
}

function _getExternalCliProviderValue(cli) {
  const selected = _externalCliProviderSelect?.getValue() || '';
  return normalizeCliProviderSelection(cli, selected, _externalCliProviders);
}

window.filterCliProviders = filterCliProviders;
window.normalizeCliProviderSelection = normalizeCliProviderSelection;
window.withCliProviderSelection = withCliProviderSelection;

function _isAgentPlatformSource(source) {
  return (typeof isMarketplaceCatalogSource === 'function')
    ? isMarketplaceCatalogSource(source)
    : _agentSource(source) === 'marketplace';
}

function _isExternalCliAgent(agent) {
  return !!(agent && agent.runtime && (agent.runtime.kind === 'cli' || agent.runtime.kind === 'p3394-gateway'));
}

function _agentCardMetaHtml(a, lang) {
  if (_isCommanderAgent(a)) {
    return '';
  }
  const parts = [];
  if (a.version) {
    const versionLabel = t('marketplace.version').replace('{version}', String(a.version));
    parts.push(`<span class="agent-card-chip is-version">${escapeHtml(versionLabel)}</span>`);
  }
  const catLabel = _resolveCategoryLabel(a.category, lang);
  if (catLabel) parts.push(`<span class="agent-card-chip">${escapeHtml(catLabel)}</span>`);
  return parts.join('');
}

/** "Update failed, you can keep using vX" — shown when a newer version of an installed marketplace
 *  agent could not be applied. The installed version is untouched and still usable. */
function _agentUpdateFailureText(a) {
  const f = a && a.update_failure && typeof a.update_failure === 'object' ? a.update_failure : null;
  if (!f) return null;
  const reasonKey = `agents.update_failed_reason.${String(f.reason || 'unknown')}`;
  const reason = t(reasonKey);
  const keep = String(a.version || '').trim();
  return {
    chip: t('agents.update_failed_chip'),
    hint: t(keep ? 'agents.update_failed_hint' : 'agents.update_failed_hint_no_version')
      .replace('{target}', String(f.target_version || ''))
      .replace('{version}', keep)
      .replace('{reason}', reason && reason !== reasonKey ? reason : t('agents.update_failed_reason.unknown')),
  };
}

function _agentPlatformStatusChipsHtml(a) {
  // Community contributions are marked so users can tell them from official content at a glance.
  const community = a && a.author_tier === 'community'
    ? `<span class="agent-card-chip is-community">${escapeHtml(t('agents.community_chip'))}</span>`
    : '';
  const failed = _agentUpdateFailureText(a);
  const updateFailed = failed
    ? `<span class="agent-card-chip is-deps-warning" title="${escapeHtml(failed.hint)}">${escapeHtml(failed.chip)}</span>`
    : '';
  return community + updateFailed;
}

function _agentLabel(key, zh, en, ja) {
  const raw = t(key);
  if (raw && raw !== key) return raw;
  const lang = getLang();
  if (lang === 'zh') return zh;
  if (lang === 'ja') return ja || en;
  return en;
}

function _isCommanderAgent(agentOrId) {
  if (!agentOrId) return false;
  if (typeof agentOrId === 'string') return agentOrId === _COMMANDER_AGENT_ID || agentOrId === '__commander__';
  return String(agentOrId.agent_id || agentOrId.id || '') === _COMMANDER_AGENT_ID
    || _agentSource(agentOrId.source) === _COMMANDER_AGENT_ID;
}

function _commanderLocalizedText(value, fallback = '', opts = {}) {
  const clean = (text) => {
    if (opts.preserveNewlines) {
      return String(text || '')
        .replace(/\\"/g, '"')
        .replace(/\\'/g, "'")
        .replace(/\\{2,}/g, '\\')
        .replace(/\r\n?/g, '\n')
        .trim();
    }
    return normalizeDisplayText(text);
  };
  if (typeof value === 'string') return clean(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const lang = getLang();
  const direct = clean(value[lang]);
  if (direct) return direct;
  return clean(value.zh) || clean(value.en) || clean(value.ja) || fallback;
}

function _commanderLocalizedList(value) {
  if (Array.isArray(value)) return value.map(normalizeDisplayText).filter(Boolean);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const lang = getLang();
  const direct = Array.isArray(value[lang]) ? value[lang] : null;
  const fallback = direct || (Array.isArray(value.zh) ? value.zh : null) || (Array.isArray(value.en) ? value.en : null) || (Array.isArray(value.ja) ? value.ja : []);
  return fallback.map(normalizeDisplayText).filter(Boolean);
}

function _commanderAvatarFallback() {
  const fallback = (typeof COMMANDER_DEFAULT !== 'undefined' && COMMANDER_DEFAULT)
    ? COMMANDER_DEFAULT
    : { icon: 'crown', color: 'gold' };
  return {
    icon: fallback.icon || 'crown',
    color: _commanderAgentAvatar?.color || fallback.color || 'gold',
  };
}

async function _refreshCommanderAgentState() {
  if (_commanderAgentStateInFlight) return _commanderAgentStateInFlight;
  _commanderAgentStateInFlight = (async () => {
    if (typeof window === 'undefined' || !window.cogseed?.invoke) return;
    const [memoryRes, avatarRes, profileRes, statsRes] = await Promise.allSettled([
      window.cogseed.invoke('memory.list', { target: 'agent', agentId: _COMMANDER_AGENT_ID }),
      window.cogseed.invoke('prefs.getCommanderAvatar'),
      window.cogseed.invoke('commander.getProfile'),
      window.cogseed.invoke('commander.runtimeStats.get'),
    ]);
    if (memoryRes.status === 'fulfilled') {
      _commanderAgentMemoryEntries = Array.isArray(memoryRes.value?.entries)
        ? memoryRes.value.entries.map(normalizeDisplayText).filter(Boolean)
        : [];
    }
    if (avatarRes.status === 'fulfilled' && avatarRes.value?.avatar) {
      const avatar = avatarRes.value.avatar;
      if (avatar.icon && avatar.color) _commanderAgentAvatar = { icon: avatar.icon, color: avatar.color };
    }
    if (profileRes.status === 'fulfilled' && profileRes.value?.profile) {
      _commanderAgentProfile = profileRes.value.profile;
    }
    if (statsRes.status === 'fulfilled') {
      _commanderAgentRuntimeStats = statsRes.value?.runtime_stats || null;
    }
  })().catch((err) => {
    _agentsLog.warn('load commander agent state failed', err);
  }).finally(() => {
    _commanderAgentStateInFlight = null;
  });
  return _commanderAgentStateInFlight;
}

function _buildCommanderAgent() {
  const avatar = _commanderAvatarFallback();
  const profile = _commanderAgentProfile || {};
  const name = _commanderLocalizedText(profile.name, t('chat.recipient_commander'));
  const description = _commanderLocalizedText(profile.description, '');
  const workflow = _commanderLocalizedText(profile.workflow, '', { preserveNewlines: true });
  const knowhow = _commanderLocalizedList(profile.knowhow);
  const standards = _commanderLocalizedList(profile.standards);
  return {
    agent_id: _COMMANDER_AGENT_ID,
    id: _COMMANDER_AGENT_ID,
    name,
    source: _COMMANDER_AGENT_ID,
    category: 'general',
    enabled: true,
    icon: avatar.icon,
    color: avatar.color,
    description,
    workflow,
    knowhow,
    standards,
    profile: {
      knowhow,
      standards,
      memory: _commanderAgentMemoryEntries.map((title) => ({ title })),
    },
    skill_list: [],
    runtime_stats: _commanderAgentRuntimeStats || {},
  };
}

function _withCommanderAgent(agents) {
  const list = Array.isArray(agents) ? agents : [];
  return [_buildCommanderAgent(), ...list.filter((a) => !_isCommanderAgent(a))];
}

function _agentProfile(agent) {
  const p = agent && agent.profile;
  const profile = p && typeof p === 'object' && !Array.isArray(p) ? { ...p } : {};
  if (agent && Array.isArray(agent.knowhow) && !Array.isArray(profile.knowhow)) {
    profile.knowhow = agent.knowhow;
  }
  if (agent && Array.isArray(agent.standards) && !Array.isArray(profile.standards)) {
    profile.standards = agent.standards;
  }
  return profile;
}

function _agentProfileEntries(value) {
  if (!Array.isArray(value)) return [];
  const entries = [];
  for (const item of value) {
    if (typeof item === 'string' || typeof item === 'number') {
      const title = normalizeDisplayText(item);
      if (title) entries.push({ title, description: '', tool: '', source: '', updated_at: '' });
      continue;
    }
    if (!item || typeof item !== 'object' || item.kept === false) continue;
    const entry = {
      title: normalizeDisplayText(item.title || item.name || item.t || ''),
      description: normalizeDisplayText(item.description || item.d || ''),
      tool: normalizeDisplayText(item.tool || item.skill || ''),
      source: normalizeDisplayText(item.source || item.from || ''),
      updated_at: normalizeDisplayText(item.updated_at || item.when || ''),
    };
    if (entry.title || entry.description) entries.push(entry);
  }
  return entries;
}

function _agentSummary(agent, lang) {
  if (_isCommanderAgent(agent)) return normalizeDisplayText(agent && agent.description);
  // P3394 external Agents use the product preset description as the live
  // contract. This also repairs older persisted records that were created
  // before the external preset descriptions were corrected (for example,
  // Hermes records that still say ACP despite runtime.kind=p3394-gateway).
  const runtime = agent && agent.runtime;
  if (runtime && runtime.kind === 'p3394-gateway' && runtime.cli && typeof getCliDefaults === 'function') {
    const defaults = getCliDefaults(runtime.cli);
    if (defaults) return (pickDesc(defaults, lang) || '').trim();
  }
  return (pickDesc(agent, lang) || '').trim();
}

function _agentWorkflowSteps(agent) {
  return [];
}

function _agentMemoryEntries(agent) {
  return _agentProfileEntries(_agentProfile(agent).memory);
}

function _agentKnownSkillRows() {
  const rows = [];
  if (Array.isArray(_agentSkillNameRows)) rows.push(..._agentSkillNameRows);
  if (typeof _skillsCache !== 'undefined' && Array.isArray(_skillsCache)) rows.push(..._skillsCache);
  if (typeof _openSkillsCache !== 'undefined' && Array.isArray(_openSkillsCache)) rows.push(..._openSkillsCache);
  // 还没装的 Hub 技能只在平台目录里有名字（未安装智能体的详情要用）。
  if (typeof catalogRows === 'function') rows.push(...catalogRows('skill'));
  return rows;
}

function _agentSkillNameForId(skillId) {
  const id = normalizeDisplayText(skillId);
  if (!id) return '';
  const row = _agentKnownSkillRows().find((s) => {
    if (!s || typeof s !== 'object') return false;
    return String(s.id || '') === id || String(s.skill_id || '') === id || String(s.content_id || '') === id;
  });
  const name = normalizeDisplayText(row && (row.name || row.display_name || row.title));
  return name || id;
}

function _agentSkillIds(agent) {
  return Array.isArray(agent && agent.skill_list)
    ? agent.skill_list.map(normalizeDisplayText).filter(Boolean)
    : [];
}

function _maybeLoadAgentSkillNames(ids, agentId, opts = {}) {
  if (!ids.length || _agentSkillNameRows) return Promise.resolve();
  if (_agentSkillNameLoadInFlight) return _agentSkillNameLoadInFlight;
  const hasUnresolved = ids.some((id) => _agentSkillNameForId(id) === id);
  if (!hasUnresolved || typeof window === 'undefined' || !window.cogseed?.invoke) return Promise.resolve();
  _agentSkillNameLoadInFlight = (async () => {
    try {
      const [trustedRes, openRes] = await Promise.allSettled([
        window.cogseed.invoke('skills.list'),
        window.cogseed.invoke('skills.listOpen'),
      ]);
      const trusted = trustedRes.status === 'fulfilled' && Array.isArray(trustedRes.value?.skills)
        ? trustedRes.value.skills
        : [];
      const open = openRes.status === 'fulfilled' && openRes.value?.ok && Array.isArray(openRes.value.skills)
        ? openRes.value.skills
        : [];
      _agentSkillNameRows = [...trusted, ...open];
    } catch (err) {
      _agentsLog.warn('load skill names for agent detail failed', err);
      _agentSkillNameRows = [];
    } finally {
      _agentSkillNameLoadInFlight = null;
    }
    const shouldRefresh = opts.refresh !== false;
    if (shouldRefresh && !_agentEditing && _selectedAgent?.id === agentId) {
      selectAgent(agentId).catch(() => { /* best-effort refresh */ });
    }
  })();
  return _agentSkillNameLoadInFlight;
}

function _agentSkillRefs(agent) {
  const ids = _agentSkillIds(agent);
  _maybeLoadAgentSkillNames(ids, agent && agent.agent_id);
  return ids
    .map((id) => ({ id, title: _agentSkillNameForId(id) }))
    .filter((skill) => skill.title);
}

function _agentRuntimeStats(agent) {
  const raw = agent && typeof agent === 'object' ? agent.runtime_stats : null;
  const attempts = Math.max(0, Number(raw && raw.attempts) || 0);
  const deliveries = Math.max(0, Number(raw && raw.deliveries) || 0);
  const successes = raw && raw.successes !== undefined
    ? Math.max(0, Number(raw.successes) || 0)
    : deliveries;
  const totalDurationMs = Math.max(0, Number(raw && raw.total_duration_ms) || 0);
  const successfulDurationMs = Math.max(0, Number(raw && raw.successful_duration_ms) || 0);
  return {
    attempts,
    successes,
    deliveries,
    failures: Math.max(0, Number(raw && raw.failures) || 0),
    errors: Math.max(0, Number(raw && raw.errors) || 0),
    totalDurationMs,
    successfulDurationMs,
    updatedAt: normalizeDisplayText(raw && raw.updated_at),
  };
}

async function _refreshAgentRuntimeStatsAfterRun(agentId) {
  const id = String(agentId || '');
  if (!id || _isCommanderAgent(id) || _isAgentProfileMock(id) || !window.cogseed?.invoke) return;
  try {
    await loadAgents(true);
    if (_selectedAgent?.id === id && !_agentEditing) await selectAgent(id);
  } catch (err) {
    _agentsLog.warn('refresh agent runtime stats failed', err);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('cogseed-agent-run-finished', (event) => {
    const detail = event && event.detail ? event.detail : {};
    _refreshAgentRuntimeStatsAfterRun(detail.agent_id).catch(() => {});
  });
}

function _agentDeliveryCount(agent) {
  return _agentRuntimeStats(agent).deliveries;
}

function _agentDeliveryChip(count) {
  const n = Math.max(0, Number(count) || 0);
  if (n <= 0) return '';
  const label = _agentLabel('agents.card_delivery_count', '{n} 交付', '{n} delivered', '{n} 納品');
  return `<span class="agent-card-chip">${escapeHtml(label.replace('{n}', String(n)))}</span>`;
}

function _agentRoundedSeconds(ms, count) {
  const avg = count > 0 ? Math.round(ms / count / 1000) : 0;
  return ms > 0 && avg === 0 ? 1 : avg;
}

function _agentDetailStats(agent) {
  const runtime = _agentRuntimeStats(agent);
  const assessed = runtime.successes + runtime.failures;
  const successRate = assessed > 0 ? Math.round((runtime.successes / assessed) * 100) : 0;
  const avgSource = runtime.deliveries > 0 ? runtime.successfulDurationMs : runtime.totalDurationMs;
  const avgCount = runtime.deliveries > 0 ? runtime.deliveries : runtime.attempts;
  const stats = [
    {
      key: _agentLabel('agents.stat_delivery_label', '交付', 'Delivered', '納品'),
      value: String(runtime.deliveries),
      unit: _agentLabel('agents.stat_delivery_unit', '次', 'times', '回'),
      kind: 'delivery',
    },
    {
      key: _agentLabel('agents.stat_success_label', '成功率', 'Success rate', '成功率'),
      value: String(successRate),
      unit: '%',
      kind: 'success',
    },
    {
      key: _agentLabel('agents.stat_avg_time_label', '耗时', 'Time', '時間'),
      value: String(_agentRoundedSeconds(avgSource, avgCount)),
      unit: _agentLabel('agents.stat_avg_time_unit', '秒', 's', '秒'),
      kind: 'duration',
    },
  ];
  if (!_isExternalCliAgent(agent)) {
    const memory = _agentMemoryEntries(agent);
    stats.push({
      key: _agentLabel('agents.stat_memory_label', '记忆', 'Memory', '記憶'),
      value: String(memory.length),
      unit: _agentLabel('agents.stat_memory_unit', '项', 'items', '件'),
      kind: 'memory',
    });
  }
  return stats;
}

function _agentExplicitCountChip(label, count) {
  return count > 0
    ? `<span class="agent-card-chip">${escapeHtml(label.replace('{n}', String(count)))}</span>`
    : '';
}

function _generalCategoryLabel(lang) {
  const code = 'general';
  const list = (typeof _mpCategoriesCache !== 'undefined' && _mpCategoriesCache) || [];
  const c = list.find((x) => {
    const xCode = typeof _mpCanonicalCategoryCode === 'function' ? _mpCanonicalCategoryCode(x && x.code) : String(x && x.code || '').trim();
    return xCode === code;
  });
  const label = c ? pickLocalizedName(c, lang) : '';
  if (label) return label;
  if (lang === 'zh') return '通用';
  if (lang === 'ja') return '汎用';
  return 'General';
}

function _knownCategoryCodes(cats) {
  const canonicalCategoryCode = (code) => {
    return typeof _mpCanonicalCategoryCode === 'function'
      ? _mpCanonicalCategoryCode(code)
      : String(code || '').trim();
  };
  return new Set(
    (cats || []).map((c) => canonicalCategoryCode(c && c.code)).filter(Boolean),
  );
}

function _effectiveCategoryCode(code, knownCodes) {
  const canonical = typeof _mpCanonicalCategoryCode === 'function'
    ? _mpCanonicalCategoryCode(code)
    : String(code || '').trim();
  return canonical && knownCodes.has(canonical) ? canonical : 'general';
}

/** Shared category-code → localized label. Missing or non-registry codes display as General
 *  while marketplace.js schedules a throttled registry refresh for possible server drift. */
function _resolveCategoryLabel(code, lang) {
  if (!code) return _generalCategoryLabel(lang);
  if (typeof _mpMaybeRefreshCategoriesForCodes === 'function') {
    _mpMaybeRefreshCategoriesForCodes([code]);
  }
  const canonical = typeof _mpCanonicalCategoryCode === 'function' ? _mpCanonicalCategoryCode(code) : String(code || '').trim();
  const list = (typeof _mpCategoriesCache !== 'undefined' && _mpCategoriesCache) || [];
  const c = list.find((x) => {
    const xCode = typeof _mpCanonicalCategoryCode === 'function' ? _mpCanonicalCategoryCode(x && x.code) : String(x && x.code || '').trim();
    return xCode === canonical;
  });
  if (!c) return _generalCategoryLabel(lang);
  return pickLocalizedName(c, lang) || code;
}

// Mirror of `agents.ts::NAME_TOKEN_RE` so the form rejects junk before
// the round-trip. Charset must round-trip through the bus's @-mention
// regex; see backend for the full reasoning. UIs may still surface
// server errors (E_AGENT_NAME_INVALID / E_AGENT_NAME_TOO_LONG) when
// the LLM-driven path produces a bad name.
const _NAME_TOKEN_RE = /^[A-Za-z0-9_一-鿿-]+$/;
function _isValidAgentNameCharset(name) {
  const v = String(name || '');
  const trimmed = v.trim();
  if (!trimmed) return true;
  if (v !== trimmed) return false;
  if (typeof window.nameDisplayWidth === 'function' && window.nameDisplayWidth(trimmed) > window.NAME_DISPLAY_MAX_UNITS) return false;
  return _NAME_TOKEN_RE.test(trimmed);
}

async function loadAgents(forceRefresh, opts = {}) {
  const isCurrent = typeof opts.isCurrent === 'function' ? opts.isCurrent : () => true;
  const summary = opts.summary === true;
  if (_agentsLoadInFlight) {
    await _agentsLoadInFlight.catch(() => {});
  }
  if (!isCurrent()) return;
  if (_agentsCache && !forceRefresh && (summary || !_agentsCacheIsSummary)) {
    if (!summary) {
      await _refreshCommanderAgentState();
      if (!isCurrent()) return;
      renderAgentsList(_agentsCache);
    }
    return;
  }
  _agentsLoadInFlight = (async () => {
    try {
      const query = new URLSearchParams();
      if (forceRefresh) query.set('force', '1');
      if (summary) query.set('summary', '1');
      const res = await apiFetch(`/api/agents/list${query.size ? `?${query}` : ''}`);
      const data = await res.json();
      if (!isCurrent()) return;
      if (data.ok) {
        // Sort once on cache fill so picker + grid share the order. Electron
        // provides Chinese pinyin collation through its built-in ICU runtime;
        // this avoids bundling a third-party transliteration table.
        const sortedAgents = (data.agents || []).map((a) => ({
          ...a,
          source: _agentSource(a.source),
        })).sort((a, b) => {
          if (a.source !== b.source) return a.source === 'custom' ? -1 : 1;
          const byName = compareDisplayNames(a.name || a.agent_id || '', b.name || b.agent_id || '');
          if (byName) return byName;
          return String(a.agent_id || '').localeCompare(String(b.agent_id || ''), undefined, { numeric: true, sensitivity: 'base' });
        });
        _agentsCache = sortedAgents;
        void _refreshShelfIds();
        _agentsCacheIsSummary = summary;
        // Unified execution entry: agent defaults (default_model /
        // default_thinking) feed the composer's exec-config chip — notify
        // it whenever the cache is refreshed (includes agent-edit writes).
        try { window.dispatchEvent(new CustomEvent('cogseed:agents-cache-refreshed')); } catch (_) {}
        // Sidebar conv-row badges read agent icon+color from `_agentsCache`
        // (via `_renderConvAgentStackHtml`). Boot order is loadConversations
        // → loadAgents, so the first sidebar render lands before the cache
        // is populated and the badges fall back to seed-derived avatars —
        // re-render once the cache exists so they pick up the authored
        // icon. Conversation list subscribes to the same render call.
        if (typeof renderConversationList === 'function') renderConversationList();
        if (summary) return;
        await _refreshCommanderAgentState();
        if (!isCurrent()) return;
        renderAgentsList(_agentsCache);
        // Backfill avatars to disk when older specs lack them — derive
        // from the seed for cross-device consistency (the same agent_id
        // produces the same icon/color combination on every machine, so
        // cloud sync won't see two ends writing different values and
        // colliding). Entries that already have icon + color are
        // skipped, so repeated loadAgents calls don't re-write.
        // Asynchronous so it doesn't block rendering — the render layer
        // also seeds an avatar fallback whose value matches what we
        // backfill, so the user sees no visual change.
        _backfillMissingAvatars(_agentsCache).catch((e) => {
          _agentsLog.warn('avatar backfill failed', e);
        });
      }
    } catch (e) {
      _agentsLog.error('load agents failed', e);
    } finally {
      _agentsLoadInFlight = null;
    }
  })();
  return _agentsLoadInFlight;
}

async function _backfillMissingAvatars(agents) {
  const missing = (agents || []).filter(
    (a) => a.source === 'custom' && (!a.icon || !a.color),
  );
  if (!missing.length) return;
  for (const a of missing) {
    const seedAvatar = avatarFromSeed(a.agent_id);
    const updates = {};
    if (!a.icon) updates.icon = seedAvatar.icon;
    if (!a.color) updates.color = seedAvatar.color;
    try {
      const res = await window.cogseed.invoke('agents.update', {
        agent_id: a.agent_id, updates,
      });
      if (res?.ok && res.agent) {
        a.icon = res.agent.icon;
        a.color = res.agent.color;
      }
    } catch (e) {
      // Failure here doesn't matter — the render layer's seed-based
      // fallback still produces the same combination, and the next
      // loadAgents call will retry.
      _agentsLog.warn(`backfill ${a.agent_id} failed`, e);
    }
  }
  _agentsLog.info(`avatar backfill: ${missing.length} agent(s)`);
}

function renderAgentsList(agents) { renderAgentsGrid(_withCommanderAgent(agents)); }

// Active category-chip selection for the Agents page. Empty string = "All";
// matches `_mpState.category` semantics in marketplace.js. Persists across
// re-renders within a session; defaults to All on each load.
let _agentsActiveCategory = '';

function _ensureAgentsSearchControl() {
  const host = document.getElementById('agents-search-field');
  if (!host) return;
  let input = host.querySelector('#agents-search-input');
  if (!input) {
    if (typeof window.uiInput !== 'function') throw new Error('agents require uiInput');
    host.innerHTML = `${_agentUiIconHtml('search', 'agents-search-icon')}${window.uiInput({
      id: 'agents-search-input',
      type: 'search',
      value: _agentsSearchQuery,
      placeholder: t('agents.search_placeholder'),
      attrs: { autocomplete: 'off', spellcheck: 'false' },
    })}`;
    if (typeof hydrateUiIcons === 'function') hydrateUiIcons(host);
    input = host.querySelector('#agents-search-input');
  }
  if (!input || input.dataset.agentsSearchBound === 'true') return;
  input.dataset.agentsSearchBound = 'true';
  input.addEventListener('compositionstart', () => { _agentsSearchComposing = true; });
  input.addEventListener('compositionend', () => {
    _agentsSearchComposing = false;
    _agentsSearchQuery = input.value || '';
    if (_agentsCache) renderAgentsList(_agentsCache);
  });
  input.addEventListener('input', (e) => {
    // 输入法合成过程中不过滤（spec FR-029），合成结束由 compositionend 统一触发。
    if (_agentsSearchComposing || (e && e.isComposing)) return;
    _agentsSearchQuery = input.value || '';
    if (_agentsCache) renderAgentsList(_agentsCache);
  });
}

function _renderAgentsEmptyState(emptyEl, noMatch) {
  if (!emptyEl) return;
  if (typeof window.uiEmptyState !== 'function') throw new Error('agents require uiEmptyState');
  emptyEl.innerHTML = window.uiEmptyState(noMatch ? {
    kind: 'actionable',
    icon: 'search',
    title: t('agents.no_match'),
    hint: t('agents.no_match_hint'),
    action: { label: t('common.clear'), role: 'secondary', attrs: { 'data-agents-clear-search': true } },
  } : {
    kind: 'quiet',
    title: t('agents.empty'),
  });
  emptyEl.style.display = '';
  emptyEl.querySelector('[data-agents-clear-search]')?.addEventListener('click', () => {
    _agentsSearchQuery = '';
    _agentsActiveCategory = '';
    const input = document.getElementById('agents-search-input');
    if (input) input.value = '';
    if (_agentsCache) renderAgentsList(_agentsCache);
  });
}


// ─── S4：首页 / 我的 子视图、平台目录与统一详情弹窗 ───────────────────────
// 首页 = 主智能体 / 外接智能体 / 平台（本机已安装的平台内容在前，目录里还没装的在后，
// 不标来源）；我的 = 只放用户自建的。平台目录与弹窗在 `marketplace` 懒加载包的
// catalog.js（registry S4-PV-001）。

function _agentsEnsureCatalog() {
  if (_agentsCatalogWired) return;
  const load = typeof window.loadRendererFeature === 'function' ? window.loadRendererFeature : null;
  if (!load) return;
  _agentsCatalogWired = true;
  Promise.resolve(load('marketplace')).then(() => {
    if (typeof catalogOnChange === 'function') {
      catalogOnChange((kind) => { if (kind === 'agent' && _agentsCache) renderAgentsList(_agentsCache); });
    }
    if (typeof catalogLoad === 'function') catalogLoad('agent');
  }).catch((err) => {
    _agentsCatalogWired = false;
    _agentsLog.warn('agent catalog load failed', { error: (err && err.message) || String(err) });
  });
}

/** 平台组目录部分：没装的 + 本次进页后刚装的（留在原位，spec FR-002）。 */
function _agentsCatalogLayout(platformInstalled) {
  const empty = { tail: [], kept: new Map(), notInstalled: [] };
  if (typeof catalogSplitPlatform !== 'function' || typeof catalogRows !== 'function') return empty;
  // 未登录：平台组只显示已安装的（spec FR-023）。
  if (typeof catalogStatus === 'function' && catalogStatus('agent').signedOut) return empty;
  const keep = typeof catalogJustInstalledIds === 'function' ? catalogJustInstalledIds('agent') : null;
  return catalogSplitPlatform(platformInstalled, catalogRows('agent'), (a) => a && a.agent_id, keep);
}

function _isAgentPlatformInstalled(a) {
  return !!a && !_isCommanderAgent(a) && !_isExternalCliAgent(a) && _agentSource(a.source) === 'marketplace';
}

/** 已安装的智能体（spec FR-014～016）：只列从平台安装的（含原随包内容）。
 *  一行头部（返回 · 状态筛选 · 搜索）、整宽列表、需要处理的排前面，卸载收在「⋯」里。 */
function _agentInstalledRow(a, lang) {
  const depState = a.dependency_state && typeof a.dependency_state === 'object' ? a.dependency_state : null;
  const updateRow = _agentCatalogUpdateRow(a);
  const depsBlocked = !!depState && depState.status === 'deps_blocked';
  const pills = [];
  if (updateRow) pills.push({ label: t('catalog.update_chip'), tone: 'attention' });
  if (a.hub_disabled) pills.push({ label: t('agents.hub_disabled_chip'), tone: 'attention' });
  if (depsBlocked) pills.push({ label: t('agents.deps_blocked_chip'), tone: 'attention' });
  return {
    id: a.agent_id,
    name: a.name || a.agent_id,
    desc: _agentSummary(a, lang),
    enabled: a.enabled !== false,
    updateVersion: updateRow ? String(updateRow.version || '') || '?' : '',
    hubDisabled: !!a.hub_disabled,
    blocked: !!a.hub_disabled || depsBlocked,
    pills,
    avatarHtml: renderAvatarHtml(a.icon, a.color, { size: 32, seed: a.agent_id, extraClass: 'agent-card-avatar' }),
  };
}

function _renderAgentsInstalledView(list, { gridEl, emptyEl, chipsHost }) {
  gridEl.classList.add('is-sectioned');
  const lang = getLang();
  const ready = typeof catalogInstalledGridHtml === 'function';
  const allRows = ready ? catalogInstalledSort(list.map((a) => _agentInstalledRow(a, lang))) : [];
  const summary = ready ? catalogInstalledSummary(allRows) : { total: list.length, off: 0, update: 0 };
  if (_agentsInstalledFilter && !summary[_agentsInstalledFilter]) _agentsInstalledFilter = '';
  if (chipsHost) chipsHost.innerHTML = ready ? catalogInstalledCrumbHtml('agent', { 'data-agents-subview': 'home' }) : '';
  const host = document.getElementById('agents-catalog-actions');
  if (host) host.innerHTML = ready && summary.total ? catalogInstalledFilterHtml(summary, _agentsInstalledFilter) : '';
  if (typeof hydrateUiIcons === 'function') { if (chipsHost) hydrateUiIcons(chipsHost); }
  host?.querySelectorAll('[data-catalog-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      _agentsInstalledFilter = btn.dataset.catalogFilter || '';
      if (_agentsCache) renderAgentsList(_agentsCache);
    });
  });
  const query = _agentsSearchQuery.trim().toLocaleLowerCase();
  const rows = (ready ? catalogInstalledFilter(allRows, _agentsInstalledFilter) : [])
    .filter((r) => !query || `${r.name} ${r.desc}`.toLocaleLowerCase().includes(query));
  if (!rows.length) {
    gridEl.innerHTML = summary.total && ready ? catalogInstalledSummaryHtml('agent', summary) : '';
    if (emptyEl) {
      const narrowed = Boolean(query) || Boolean(_agentsInstalledFilter);
      emptyEl.innerHTML = typeof window.uiEmptyState === 'function'
        ? window.uiEmptyState(narrowed
          ? { kind: 'quiet', title: t('catalog.installed_no_match') }
          : { kind: 'explained', title: t('catalog.installed_empty_agents'), hint: t('catalog.installed_empty_hint_agents') })
        : '';
      emptyEl.style.display = '';
    }
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';
  gridEl.innerHTML = catalogInstalledSummaryHtml('agent', summary) + catalogInstalledGridHtml(rows, 'agent');
  if (typeof hydrateUiIcons === 'function') hydrateUiIcons(gridEl);
  for (const rowEl of gridEl.querySelectorAll('[data-catalog-row]')) {
    const id = rowEl.dataset.catalogRow;
    const row = rows.find((r) => r.id === id);
    rowEl.addEventListener('click', (e) => {
      const actionEl = e.target.closest('[data-catalog-row-action]');
      const action = actionEl && actionEl.dataset.catalogRowAction;
      if (action === 'toggle') {
        e.stopPropagation();
        if (row && row.hubDisabled) return;
        void _flipAgentEnabled(id, !(row && row.enabled));
        return;
      }
      if (action === 'more') {
        e.stopPropagation();
        const items = [{ id: 'detail', label: t('catalog.menu_detail') }];
        if (row && row.updateVersion) items.push({ id: 'update', label: t('catalog.menu_update', { version: row.updateVersion }) });
        items.push({ id: 'uninstall', label: t('catalog.uninstall'), danger: true });
        catalogOpenRowMenu(actionEl, items, (pick) => {
          if (pick === 'detail') _openAgentCatalogPopup(id);
          else if (pick === 'update') {
            const a = (_agentsCache || []).find((x) => x && x.agent_id === id);
            const updateRow = a ? _agentCatalogUpdateRow(a) : null;
            if (updateRow) void _installCatalogAgent(updateRow, { update: true });
          } else if (pick === 'uninstall') void catalogUninstall('agent', id);
        });
        return;
      }
      _openAgentCatalogPopup(id);
    });
  }
}

function _isAgentCustomOwned(a) {
  return !!a && !_isCommanderAgent(a) && !_isExternalCliAgent(a) && _agentSource(a.source) !== 'marketplace';
}

function _setAgentsSubView(view) {
  _agentsSubView = view === 'mine' || view === 'installed' ? view : 'home';
  if (typeof catalogResetJustInstalled === 'function') catalogResetJustInstalled();
  _agentsInstalledFilter = '';
  if (typeof catalogCloseRowMenu === 'function') catalogCloseRowMenu();
  _agentsSearchQuery = '';
  _agentsActiveCategory = '';
  const input = document.getElementById('agents-search-input');
  if (input) input.value = '';
  if (_agentsCache) renderAgentsList(_agentsCache);
}

function _renderAgentsChrome(customCount, installedCount) {
  const mine = _agentsSubView === 'mine';
  const installed = _agentsSubView === 'installed';
  for (const id of ['create-agent-btn', 'agents-mine-btn']) {
    const el = document.getElementById(id);
    if (el) el.hidden = !mine;
  }
  const more = document.getElementById('agents-more-btn');
  if (more) more.hidden = true;
  const gridView = document.getElementById('agents-grid-view');
  if (gridView) gridView.dataset.catalogView = _agentsSubView;
  const host = document.getElementById('agents-catalog-actions');
  if (host && typeof uiButton === 'function') {
    // 已安装页：这里由 `_renderAgentsInstalledView` 放状态筛选。
    host.innerHTML = _agentsSubView !== 'home' ? '' : uiButton({
      label: t('catalog.my_agents', { n: customCount }), role: 'secondary', size: 'sm',
      attrs: { 'data-agents-subview': 'mine' },
    }) + uiButton({
      label: t('catalog.installed_agents', { n: installedCount }), role: 'secondary', size: 'sm',
      attrs: { 'data-agents-subview': 'installed' },
    });
  }
  // 「我的」用独立返回行；已安装页的返回放进工具栏同一行（一行头部）。
  const back = document.getElementById('agents-subview-back');
  if (back && typeof uiButton === 'function') {
    back.hidden = !mine;
    back.innerHTML = mine ? `${uiButton({
      label: t('catalog.back_agents'), role: 'ghost', size: 'sm', icon: 'chevron-left',
      attrs: { 'data-agents-subview': 'home' },
    })}<span class="catalog-subview-sep" aria-hidden="true">/</span><span>${escapeHtml(t('catalog.mine_agents_title'))}</span>` : '';
    if (typeof hydrateUiIcons === 'function') hydrateUiIcons(back);
  }
  if (installed && gridView) gridView.dataset.catalogView = 'installed';
  const view = document.getElementById('agents-grid-view');
  if (view && view.dataset.catalogSubviewBound !== 'true') {
    view.dataset.catalogSubviewBound = 'true';
    view.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-agents-subview]');
      if (!btn) return;
      e.preventDefault();
      _setAgentsSubView(btn.dataset.agentsSubview);
    });
  }
}

function _catalogAgentCardHtml(row, lang) {
  const installing = typeof catalogIsInstalling === 'function' && catalogIsInstalling('agent', row.id);
  const failed = !installing && typeof catalogInstallFailure === 'function' && catalogInstallFailure('agent', row.id);
  const appUpdate = typeof _mpItemAppUpdateRequired === 'function' && _mpItemAppUpdateRequired(row);
  const name = row.name || row.id;
  const desc = String(pickDesc(row, lang) || '').trim();
  const avatarHtml = renderAvatarHtml(row.icon, row.color, { size: 32, seed: row.id, extraClass: 'agent-card-avatar' });
  const metaHtml = _agentCardMetaHtml(row, lang);
  const installBtn = uiButton({
    label: installing ? t('catalog.installing') : appUpdate ? t('marketplace.state_app_update_required') : failed ? t('catalog.retry') : t('catalog.install'),
    role: 'primary', size: 'sm', className: 'agent-card-use', loading: installing, disabled: installing || appUpdate,
    attrs: { 'data-catalog-install': true },
  });
  const failedChip = failed
    ? `<span class="agent-card-chip is-deps-warning" title="${escapeHtml(failed)}">${escapeHtml(t('catalog.install_failed_chip'))}</span>`
    : '';
  return `
      <div class="agent-card ui-resource-card" data-catalog-id="${escapeHtml(row.id)}">
        <button type="button" class="agent-card-open" data-agent-open aria-label="${escapeHtml(name)}"></button>
        <div class="agent-card-header">
          ${avatarHtml}
          <div class="agent-card-title">
            <span class="agent-card-name">${escapeHtml(name)}</span>
            ${metaHtml ? `<span class="agent-card-meta">${metaHtml}</span>` : ''}
          </div>
        </div>
        <div class="agent-card-desc${desc ? '' : ' is-empty'}">${escapeHtml(desc || t('agents.placeholder_unset'))}</div>
        <div class="agent-card-actions">${failedChip}${installBtn}</div>
      </div>
    `;
}

/** 已安装平台智能体在 Hub 上有新版本时返回目录行（卡片「有更新」、详情「更新」）。 */
function _agentCatalogUpdateRow(a) {
  // 随包智能体不由 Hub 更新（2026-10-21 定），不出「有更新」。
  if (!a || a.bundled || _agentSource(a.source) !== 'marketplace' || typeof catalogUpdateRow !== 'function') return null;
  return catalogUpdateRow('agent', a.agent_id);
}

function _agentCatalogOrigin(a) {
  if (_isCommanderAgent(a)) return 'commander';
  if (_isExternalCliAgent(a)) return 'external';
  return _agentSource(a && a.source) === 'marketplace' ? 'platform' : 'own';
}

async function _installCatalogAgent(row, opts = {}) {
  if (!row || typeof catalogInstall !== 'function') return false;
  const ok = await catalogInstall('agent', row, opts);
  if (ok && typeof uiToast === 'function') {
    uiToast(t(opts.update ? 'catalog.updated_toast' : 'catalog.installed_toast', { name: row.name || row.id }), { variant: 'success' });
  }
  return ok;
}

/** 统一详情弹窗（spec FR-006/007）：installed agent 传 agentId；目录里还没装的传 catalogRow。 */
async function _openAgentCatalogPopup(agentId, catalogRow) {
  const a = agentId
    ? ((_agentsCache || []).find((x) => x && x.agent_id === agentId) || (_isCommanderAgent(agentId) ? _buildCommanderAgent() : null))
    : null;
  if (typeof openCatalogPopup !== 'function') {
    if (a) _showAgentsDetailView(a.agent_id);
    return;
  }
  // 已安装对象与目录行合并：标签/示例/能做什么/引用清单只有目录行才有，
  // 而名称、版本、启用状态以本机安装为准（spec FR-006 详情弹窗）。
  const row = catalogRow || (!a || typeof catalogRows !== 'function'
    ? null
    : (catalogRows('agent') || []).find((r) => r && String(r.id) === String(agentId)) || null);
  const src = a
    ? (row ? {
      ...row,
      ...a,
      tags: Array.isArray(a.tags) && a.tags.length ? a.tags : row.tags,
      examples: a.examples || row.examples,
      does: Array.isArray(a.does) && a.does.length ? a.does : row.does,
      skill_refs: a.skill_refs || row.skill_refs,
    } : a)
    : catalogRow;
  if (!src) return;
  const lang = getLang();
  const id = String(src.agent_id || src.id || '');
  const installed = !!a;
  const bundled = !!(a && a.bundled);
  const origin = a ? _agentCatalogOrigin(a) : 'platform';
  const catLabel = _resolveCategoryLabel(src.category, lang) || _generalCategoryLabel(lang);
  const version = src.version ? t('marketplace.version').replace('{version}', String(src.version)) : '';
  // 平台内容不标来源（spec FR-002）：只写分类与版本，与参考稿一致。
  const metaKey = origin === 'external' ? 'catalog.meta_external' : origin === 'own' ? 'catalog.meta_own' : '';
  const meta = origin === 'commander'
    ? t('catalog.meta_commander')
    : [metaKey ? t(metaKey, { category: catLabel }) : catLabel, origin === 'platform' ? version : ''].filter(Boolean).join(' · ');
  // 未安装的智能体没有 `agent.json`，技能清单只能取目录行的 `skill_refs`（B-01）；
  // 老 Hub 没有该字段时才回退 `skill_list`。
  const catalogSkillIds = Array.isArray(src.skill_refs)
    ? src.skill_refs
      .map((x) => (typeof x === 'string' ? x : (x && (x.content_id || x.id)) || ''))
      .filter(Boolean)
    : [];
  const skillIds = a
    ? _agentSkillIds(a)
    : (catalogSkillIds.length
      ? catalogSkillIds
      : (Array.isArray(src.skill_list) ? src.skill_list.map(normalizeDisplayText).filter(Boolean) : []));
  // 技能名字来自技能列表；没进过技能页时列表还没加载，「会用到的技能」会显示成 ID。先补一次。
  if (skillIds.some((sid) => _agentSkillNameForId(sid) === sid)) {
    await _maybeLoadAgentSkillNames(skillIds, id, { refresh: false });
  }
  // 未安装智能体引用的 Hub 技能多半也没装，名字只在技能目录里；没进过技能页时先取一次（有缓存）。
  if (!a && typeof catalogLoad === 'function' && skillIds.some((sid) => _agentSkillNameForId(sid) === sid)) {
    try { await catalogLoad('skill'); } catch (_) { /* 取不到就显示 ID，不影响打开详情 */ }
  }
  const depState = a && a.dependency_state && typeof a.dependency_state === 'object' ? a.dependency_state : null;
  const reasons = depState && depState.reasons && typeof depState.reasons === 'object' ? depState.reasons : {};
  const userOffIds = Object.keys(reasons).filter((sid) => reasons[sid] === 'user_disabled');
  const userOffNames = userOffIds.map(_agentSkillNameForId);
  const blockedReason = a && a.hub_disabled ? t('agents.hub_disabled_hint')
    : userOffIds.length ? t('catalog.deps_user_disabled_hint', { names: userOffNames.join('、') })
      : depState && depState.status === 'deps_blocked' ? t('agents.deps_blocked_hint') : '';
  // 未安装时，「会用到的技能」还要列出随包技能与内置能力（目录行 `bundled_skills` / `builtin_refs`），
  // 依赖才算事先可见（FR-012）：内置能力本机不具备的，装之前就标「本机不可用」。
  const catalogAvailable = (x) => !x || !x.availability || x.availability === 'available';
  const catalogRefAvailability = new Map((Array.isArray(src.skill_refs) ? src.skill_refs : [])
    .filter((x) => x && typeof x === 'object')
    .map((x) => [String(x.content_id || x.id || ''), catalogAvailable(x)]));
  const catalogExtraSkills = a ? [] : [
    ...(Array.isArray(src.bundled_skills) ? src.bundled_skills : []).map((x) => ({
      name: normalizeDisplayText(x && typeof x === 'object' ? (x.name || x.id || '') : x),
      ready: false,
      unavailable: x && typeof x === 'object' ? !catalogAvailable(x) : false,
    })),
    ...(Array.isArray(src.builtin_refs) ? src.builtin_refs : []).map((x) => {
      const ok = x && typeof x === 'object' ? catalogAvailable(x) : true;
      const ref = String(x && typeof x === 'object' ? (x.id || x.name || '') : (x || ''));
      return { name: ref.replace(/^builtin:/, ''), ready: ok, unavailable: !ok };
    }),
  ].filter((s) => s.name);
  const updateRow = a ? _agentCatalogUpdateRow(a) : null;
  const installing = typeof catalogIsInstalling === 'function' && catalogIsInstalling('agent', id);
  const failed = !a && !installing && typeof catalogInstallFailure === 'function' ? catalogInstallFailure('agent', id) : '';
  openCatalogPopup({
    kind: 'agent',
    origin,
    id,
    name: src.name || id,
    meta,
    description: a ? _agentSummary(a, lang) : String(pickDesc(src, lang) || '').trim(),
    tags: Array.isArray(src.tags) ? src.tags : [],
    does: Array.isArray(src.does) ? src.does : [],
    examples: src.examples,
    skills: skillIds.map((sid) => ({
      name: _agentSkillNameForId(sid),
      ready: installed,
      off: reasons[sid] === 'user_disabled',
      unavailable: !installed && catalogRefAvailability.get(sid) === false,
    })).concat(catalogExtraSkills),
    enableDep: userOffIds.length ? { id: userOffIds[0], name: userOffNames[0] } : null,
    iconHtml: renderAvatarHtml(src.icon, src.color, {
      size: 52, seed: id, extraClass: 'agent-card-avatar',
      letter: a && _isExternalCliAgent(a) ? (a.name || '') : '',
    }),
    installed,
    enabled: a ? a.enabled !== false : true,
    contributable: a ? _isAgentContributable(a) : false,
    bundled,
    hubDisabled: !!(a && a.hub_disabled),
    installing: !a && installing,
    failed,
    updateAvailable: !!updateRow && !installing,
    blockedReason,
  }, {
    use: () => useAgent(id),
    sendExample: async (text) => {
      if (installed) { useAgent(id, text); return true; }
      if (!await _installCatalogAgent(catalogRow)) return false;
      if (typeof closeCatalogPopup === 'function') closeCatalogPopup();
      useAgent(id, text);
      return true;
    },
    install: () => _installCatalogAgent(catalogRow),
    update: () => _installCatalogAgent(updateRow, { update: true }),
    enable_dep: async () => {
      if (!userOffIds.length || typeof _flipSkillEnabled !== 'function') return;
      for (const sid of userOffIds) await _flipSkillEnabled(sid, true);
      await loadAgents(true);
    },
    enable: () => _flipAgentEnabled(id, true),
    disable: () => _flipAgentEnabled(id, false),
    manage: () => _showAgentsDetailView(id),
    contribute: () => _startAgentContribution(id, src.name || id),
  });
}

function renderAgentsGrid(agents) {
  const emptyEl = document.getElementById('agents-empty');
  const chipsHost = document.getElementById('agents-categories');
  const gridEl = document.getElementById('agents-grid');
  if (!gridEl) return;
  _ensureAgentsSearchControl();
  _agentsEnsureCatalog();

  // Home foregrounds the user's assistants. External execution, platform
  // resources and ordinary-chat compatibility remain separate capabilities.
  const isMine = _agentsSubView === 'mine';
  const customAgents = agents.filter(_isAgentCustomOwned);
  const homeAgents = agents;
  const platformInstalled = homeAgents.filter(_isAgentPlatformInstalled);
  // 随包智能体照常出现在平台组，但不进「已安装」管理页（2026-10-21 定）。
  const managedInstalled = platformInstalled.filter((a) => !a.bundled);
  if (_agentsSubView === 'installed') {
    _renderAgentsChrome(customAgents.length, managedInstalled.length);
    _renderAgentsInstalledView(managedInstalled, { gridEl, emptyEl, chipsHost });
    return;
  }
  const viewAgents = isMine ? customAgents : homeAgents;
  const catalogLayout = isMine ? null : _agentsCatalogLayout(platformInstalled);
  const pendingRows = catalogLayout ? catalogLayout.tail : [];
  const keptAgents = catalogLayout ? catalogLayout.kept : new Map();
  _renderAgentsChrome(customAgents.length, managedInstalled.length);
  agents = viewAgents;

  if (!agents.length && !pendingRows.length) {
    if (chipsHost) chipsHost.innerHTML = '';
    gridEl.classList.remove('is-sectioned');
    gridEl.innerHTML = '';
    if (emptyEl) {
      if (isMine) _renderAgentsMineEmptyState(emptyEl);
      else if (typeof _mpUpdateInstallingEmptyStates === 'function') _mpUpdateInstallingEmptyStates();
      else _renderAgentsEmptyState(emptyEl, false);
    }
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';

  const useTitle = t('agents.use_tooltip');
  const useLabel = t('agents.use');
  const moreTitle = t('agents.more_actions');
  const lang = getLang();
  const baseGroupLabel = (() => {
    const raw = t('agents.base_group');
    return (raw && raw !== 'agents.base_group') ? raw : t('agents.external_group');
  })();
  const marketplaceGroupLabel = (() => {
    const raw = t('agents.builtin_group');
    return (raw && raw !== 'agents.builtin_group') ? raw : t('agents.source_marketplace');
  })();
  const allLabel = (() => {
    const raw = t('marketplace.all');
    return (raw && raw !== 'marketplace.all') ? raw : 'All';
  })();

  // Build the chip strip from the marketplace category cache. Missing categories
  // and non-registry category codes are treated as General.
  // If the active selection no longer matches any agent (rare — agent moved
  // between categories mid-session), fall back to All so the body isn't empty.
  const canonicalCategoryCode = (code) => {
    return typeof _mpCanonicalCategoryCode === 'function'
      ? _mpCanonicalCategoryCode(code)
      : String(code || '').trim();
  };
  const cats = (typeof _mpCategoriesCache !== 'undefined' && _mpCategoriesCache) || [];
  const knownCodes = _knownCategoryCodes(cats);
  const rawCodesPresent = new Set([...agents, ...pendingRows].map((a) => canonicalCategoryCode(a && a.category)));
  const unknownCodes = [...rawCodesPresent].filter((c) => c && !knownCodes.has(c)).sort();
  if (unknownCodes.length && typeof _mpMaybeRefreshCategoriesForCodes === 'function') {
    _mpMaybeRefreshCategoriesForCodes(unknownCodes);
  }
  const codesPresent = new Set([...rawCodesPresent].map((c) => _effectiveCategoryCode(c, knownCodes)));
  const chipCodes = [];
  const chipCodeSeen = new Set();
  for (const c of cats) {
    const code = canonicalCategoryCode(c && c.code);
    if (!code || !codesPresent.has(code) || chipCodeSeen.has(code)) continue;
    chipCodes.push({ code, label: pickLocalizedName(c, lang) || code });
    chipCodeSeen.add(code);
  }
  if (codesPresent.has('general') && !chipCodeSeen.has('general')) {
    chipCodes.push({ code: 'general', label: _generalCategoryLabel(lang) });
    chipCodeSeen.add('general');
  }
  if (_agentsActiveCategory === '__uncategorized__' || _agentsActiveCategory === '__unknown__') {
    _agentsActiveCategory = codesPresent.has('general') ? 'general' : '';
  }
  if (_agentsActiveCategory && !chipCodes.some((c) => c.code === _agentsActiveCategory)) {
    _agentsActiveCategory = '';
  }

  if (chipsHost) {
    if (typeof window.uiSegmentedControl !== 'function') throw new Error('agents require uiSegmentedControl');
    chipsHost.innerHTML = window.uiSegmentedControl({
      ariaLabel: t('agents.title'),
      value: _agentsActiveCategory,
      className: 'agents-category-filter',
      items: [
        { label: allLabel, value: '', attrs: { 'data-agents-cat': '' } },
        ...chipCodes.map((c) => ({ label: c.label, value: c.code, attrs: { 'data-agents-cat': c.code } })),
      ],
    });
    chipsHost.querySelectorAll('[data-agents-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        _agentsActiveCategory = btn.dataset.agentsCat || '';
        // Only the user re-renders here — backend cache (`_agentsCache`) is
        // unchanged, so we pass it back through the same code path.
        if (_agentsCache) renderAgentsList(_agentsCache);
      });
    });
  }

  const filtered = agents.filter((a) => {
    if (_agentsActiveCategory !== '' && _effectiveCategoryCode(a && a.category, knownCodes) !== _agentsActiveCategory) return false;
    const query = _agentsSearchQuery.trim().toLocaleLowerCase();
    if (!query) return true;
    return `${a?.name || ''} ${_agentSummary(a, lang)}`.toLocaleLowerCase().includes(query);
  });
  const filteredPending = pendingRows.filter((row) => {
    if (_agentsActiveCategory !== '' && _effectiveCategoryCode(row && row.category, knownCodes) !== _agentsActiveCategory) return false;
    const query = _agentsSearchQuery.trim().toLocaleLowerCase();
    if (!query) return true;
    return `${row?.name || ''} ${pickDesc(row, lang) || ''}`.toLocaleLowerCase().includes(query);
  });

  if (!filtered.length && !filteredPending.length) {
    gridEl.classList.remove('is-sectioned');
    gridEl.innerHTML = '';
    _renderAgentsEmptyState(emptyEl, true);
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';

  const cardHtml = (a) => {
    const enabled = a.enabled !== false;
    const isMock = _isAgentProfileMock(a);
    const isCommander = _isCommanderAgent(a);
    const desc = isCommander ? t('agents.ordinary_chat_hint') : _agentSummary(a, lang);
    const metaHtml = _agentCardMetaHtml(a, lang);
    const memoryEntries = _isExternalCliAgent(a) ? [] : _agentMemoryEntries(a);
    const memoryCount = memoryEntries.length;
    const skillCount = Array.isArray(a.skill_list) ? a.skill_list.length : 0;
    const deliveryCount = _agentDeliveryCount(a);
    const descClass = desc ? 'agent-card-desc' : 'agent-card-desc is-empty';
    const descText = desc || t('agents.placeholder_unset');
    const agentName = a.name || t('agents.unnamed');
    const openLabel = `${t('agents.manage_tooltip')}: ${agentName}`;
    const moreBtn = (isMock || isCommander || typeof uiIconButton !== 'function') ? '' : uiIconButton({
      label: moreTitle,
      icon: 'more-horizontal',
      className: 'agent-card-more',
      attrs: { 'data-agent-more': true },
    });
    const avatarHtml = renderAvatarHtml(a.icon, a.color, {
      size: 32,
      seed: a.agent_id,
      extraClass: 'agent-card-avatar',
      // 外接 CLI agent：头像内容换成该 agent 名称前两个字母（如 Claude → "Cl"）
      letter: _isExternalCliAgent(a) ? (a.name || '') : '',
    });
    // CLI brand chip on the bottom row, shared with the play button.
    const cliChip = (a.runtime && (a.runtime.kind === 'cli' || a.runtime.kind === 'p3394-gateway'))
      ? `<span class="agent-card-chip is-cli is-cli-${escapeHtml(a.runtime.cli)}">${escapeHtml(_cliBadgeLabel(a.runtime.cli))}</span>`
      : '';
    // Source provenance chips on the bottom row. Version/category now live
    // in the subtitle line under the card title, so marketplace only keeps
    // review status here when that UI is enabled.
    const updateChip = _agentCatalogUpdateRow(a)
      ? `<span class="agent-card-chip is-update">${escapeHtml(t('catalog.update_chip'))}</span>`
      : '';
    const provenanceChips = (_isAgentPlatformSource(a.source) ? _agentPlatformStatusChipsHtml(a) : '') + updateChip;
    const canContribute = _isAgentContributable(a) && !isMock;
    // Dependencies Hub disabled make the agent unusable (same rule as install); a merely missing
    // dependency only warns, because stale refs in older agents were always tolerated at runtime.
    const depState = a.dependency_state && typeof a.dependency_state === 'object' ? a.dependency_state : null;
    const depsBlocked = depState?.status === 'deps_blocked';
    // 被 Hub 停用：本机不可用（`enabled` 已含此因素），卡片说明原因，不让用户以为是自己停用的
    const hubDisabledChip = a.hub_disabled
      ? `<span class="agent-card-chip is-deps-warning" title="${escapeHtml(t('agents.hub_disabled_hint'))}">${escapeHtml(t('agents.hub_disabled_chip'))}</span>`
      : '';
    // 用户自己停用的同样要在卡片上写明（FR-016），不只是变暗；Hub 停用已有专门的标签。
    const userDisabledChip = !enabled && !a.hub_disabled
      ? `<span class="agent-card-chip">${escapeHtml(t('component.disabled'))}</span>`
      : '';
    // 依赖被阻断时说清是谁停的：全是用户自己停用的技能，就别说成「被 Hub 停用」（与详情一致）。
    const depReasons = depState && depState.reasons && typeof depState.reasons === 'object' ? depState.reasons : {};
    const blockedIds = Object.keys(depReasons).filter((sid) => depReasons[sid] !== 'missing');
    const userOffIds = blockedIds.filter((sid) => depReasons[sid] === 'user_disabled');
    const depsHint = !depsBlocked ? t('agents.deps_missing_hint')
      : (blockedIds.length && userOffIds.length === blockedIds.length)
        ? t('catalog.deps_user_disabled_hint', { names: userOffIds.map(_agentSkillNameForId).join('、') })
        : t('agents.deps_blocked_hint');
    const depsChip = hubDisabledChip + userDisabledChip + (depState && depState.status !== 'ready'
      ? `<span class="agent-card-chip is-deps-warning" title="${escapeHtml(depsHint)}">${escapeHtml(t(depsBlocked ? 'agents.deps_blocked_chip' : 'agents.deps_missing_chip'))}</span>`
      : '');
    return `
      <div class="agent-card ui-resource-card${enabled ? '' : ' is-disabled'}" data-id="${escapeHtml(a.agent_id)}" data-source="${escapeHtml(a.source || '')}">
        <button type="button" class="agent-card-open" data-agent-open aria-label="${escapeHtml(openLabel)}"></button>
        <div class="agent-card-header">
          ${avatarHtml}
          <div class="agent-card-title">
            <span class="agent-card-name">${escapeHtml(agentName)}</span>
            ${metaHtml ? `<span class="agent-card-meta">${metaHtml}</span>` : ''}
          </div>
          ${moreBtn}
        </div>
        <div class="${descClass}">${escapeHtml(descText)}</div>
        <div class="agent-card-actions">
          ${cliChip}${provenanceChips}${depsChip}
          ${_agentDeliveryChip(deliveryCount)}
          ${_agentExplicitCountChip(_agentLabel('agents.card_memory_count', '{n} 记忆', '{n} memory', '{n} 記憶'), memoryCount)}
          ${_agentExplicitCountChip(_agentLabel('agents.card_skill_count', '{n} 技能', '{n} skills', '{n} スキル'), skillCount)}
          ${canContribute && typeof uiButton === 'function' ? uiButton({
            label: t('agents.contribute'),
            role: 'secondary',
            size: 'sm',
            className: 'agent-card-contribute',
            attrs: { 'data-agent-contribute': true, title: t('agents.contribute_hint'), 'aria-label': t('agents.contribute_hint') },
          }) : ''}
          ${typeof uiButton === 'function' ? uiButton({
            label: isCommander ? t('agents.ordinary_chat_action') : useLabel,
            role: 'primary',
            size: 'sm',
            className: 'agent-card-use',
            disabled: !(enabled && !isMock && !depsBlocked),
            attrs: { 'data-agent-use': true, title: depsBlocked ? t('agents.deps_blocked_hint') : isCommander ? t('agents.ordinary_chat_hint') : useTitle },
          }) : ''}
        </div>
      </div>
    `;
  };

  const groups = { commander: [], base: [], custom: [], marketplace: [] };
  for (const a of filtered) {
    const source = _agentSource(a?.source);
    if (_isCommanderAgent(a)) groups.commander.push(a);
    else if (source === 'marketplace') { if (!keptAgents.has(String(a.agent_id))) groups.marketplace.push(a); }
    // External tools retain their real runtime and availability; they are not
    // an implicit owner of every conversation in a space.
    else if (_isExternalCliAgent(a)) groups.base.push(a);
    else groups.custom.push(a);
  }
  const sectionHtml = (label, list) => {
    if (!list.length) return '';
    return `
      <section class="agents-source-section">
        <div class="agents-source-section-head">${escapeHtml(label)} · ${list.length}</div>
        <div class="agents-source-section-grid ui-resource-grid">
          ${list.map(cardHtml).join('')}
        </div>
      </section>
    `;
  };
  if (isMine) {
    // 我的智能体：一个网格、不分组（spec FR-017）。
    gridEl.classList.remove('is-sectioned');
    gridEl.innerHTML = filtered.map(cardHtml).join('');
  } else {
    // 平台：已安装在前、目录里还没装的在后，不标来源（spec FR-002）；首次加载时骨架、没有更多时说明（FR-025）。
    const platformCount = groups.marketplace.length + filteredPending.length;
    const filtering = Boolean(_agentsSearchQuery.trim()) || _agentsActiveCategory !== '';
    const tail = typeof catalogPlatformTail === 'function'
      ? catalogPlatformTail('agent', catalogLayout.notInstalled.length, filtering) : { cards: '', note: '' };
    const platformHtml = platformCount || tail.cards || tail.note ? `
      <section class="agents-source-section">
        <div class="agents-source-section-head">${escapeHtml(marketplaceGroupLabel)} · ${platformCount}</div>
        <div class="agents-source-section-grid ui-resource-grid">
          ${groups.marketplace.map(cardHtml).join('')}${filteredPending.map((row) => (keptAgents.has(String(row.id)) ? cardHtml(keptAgents.get(String(row.id))) : _catalogAgentCardHtml(row, lang))).join('')}${tail.cards}
        </div>
        ${tail.note}
      </section>
    ` : '';
    gridEl.classList.add('is-sectioned');
    gridEl.innerHTML = (typeof catalogHomeBannerHtml === 'function' ? catalogHomeBannerHtml('agent') : '')
      + sectionHtml(t('catalog.mine_agents_title'), groups.custom)
      + sectionHtml(baseGroupLabel, groups.base)
      + platformHtml
      + sectionHtml(t('personal_bot.default_assistant_group'), groups.commander);
    if (typeof catalogWireBanner === 'function') catalogWireBanner(gridEl, 'agent');
    if (typeof catalogTakeJustInstalledFlash === 'function') {
      for (const card of gridEl.querySelectorAll('.agent-card[data-id]')) {
        if (keptAgents.has(card.dataset.id) && catalogTakeJustInstalledFlash('agent', card.dataset.id)) card.classList.add('is-just-installed');
      }
    }
  }

  for (const card of gridEl.querySelectorAll('.agent-card[data-id]')) {
    const id = card.dataset.id;
    const source = card.dataset.source;
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-agent-contribute]')) {
        e.stopPropagation();
        const agent = _agentsCache?.find((x) => x.agent_id === id);
        void _startAgentContribution(id, agent?.name || id);
        return;
      }
      if (e.target.closest('[data-agent-use]')) {
        e.stopPropagation();
        if (!card.classList.contains('is-disabled')) useAgent(id);
        return;
      }
      if (e.target.closest('[data-agent-more]')) {
        e.stopPropagation();
        _toggleAgentRowMenu(e.target.closest('[data-agent-more]'), id, source);
        return;
      }
      _openAgentCatalogPopup(id);
    });
  }
  for (const card of gridEl.querySelectorAll('.agent-card[data-catalog-id]')) {
    const row = filteredPending.find((x) => String(x.id) === card.dataset.catalogId);
    if (!row) continue;
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-catalog-install]')) {
        e.stopPropagation();
        void _installCatalogAgent(row);
        return;
      }
      _openAgentCatalogPopup('', row);
    });
  }
}

function _renderAgentsMineEmptyState(emptyEl) {
  if (!emptyEl) return;
  emptyEl.innerHTML = typeof window.uiEmptyState === 'function'
    ? window.uiEmptyState({ kind: 'explained', title: t('catalog.mine_empty_agents'), hint: t('catalog.mine_empty_hint') })
    : escapeHtml(t('catalog.mine_empty_agents'));
  emptyEl.style.display = '';
}

/** Flip an agent's enabled override (used by both the ⋯ menu's toggle item
 *  and the detail-page enable/disable button). On failure, alerts; on
 *  success, refreshes the grid + detail page. */
async function _flipAgentEnabled(agentId, nextEnabled) {
  if (_isCommanderAgent(agentId)) return false;
  try {
    const res = await window.cogseed.invoke('agents.setEnabled', { agent_id: agentId, enabled: nextEnabled });
    if (!res || !res.ok) {
      await uiAlert(t('component.toggle_failed'));
      return false;
    }
    const cached = _agentsCache?.find((a) => a.agent_id === agentId);
    if (cached) cached.enabled = nextEnabled;
    await loadAgents(true);
    if (_selectedAgent?.id === agentId) {
      _renderAgentEnabledButton({ id: agentId, enabled: nextEnabled });
    }
    return true;
  } catch (err) {
    await uiAlert(t('component.toggle_failed'));
    return false;
  }
}

// ─── View switching: grid ↔ detail ─────────────────────────────────────

/** Only agents the user wrote themselves can be contributed: not the commander, not external CLI
 *  agents, not host-only built-ins, not marketplace installs. Same idea as the Skill card's rule. */
function _isAgentContributable(a) {
  if (!a || _agentSource(a.source) !== 'custom') return false;
  if (_isCommanderAgent(a) || _isExternalCliAgent(a)) return false;
  if (a.interaction_mode === 'management_only' || a.management_surface || a.reimbursement_entry_role) return false;
  return true;
}

/** Contribution modules ship with the Skills bundle (the Mine page lives there too), so make sure
 *  it is loaded before handing over. */
async function _ensureContributionFeature() {
  if (typeof window.startAgentContribution === 'function') return true;
  if (typeof window.loadRendererFeature === 'function') await window.loadRendererFeature('skills');
  return typeof window.startAgentContribution === 'function';
}

async function _startAgentContribution(agentId, name, targetContentId) {
  try {
    if (!await _ensureContributionFeature()) throw new Error('contribution unavailable');
    await window.startAgentContribution(agentId, name, targetContentId);
  } catch (err) {
    await uiAlert(t('agents.contribute_start_failed'));
  }
}

async function _openAgentContributions() {
  try {
    if (!await _ensureContributionFeature()) throw new Error('contribution unavailable');
    await window.openMyContributions({ type: 'agent', returnTo: 'agents' });
  } catch (err) {
    await uiAlert(t('agents.contribute_start_failed'));
  }
}

/** Candidates for "submit a new version" from My contributions. */
window.getCustomContributionAgents = () => (_agentsCache || [])
  .filter(_isAgentContributable)
  .map((a) => ({ id: a.agent_id, name: a.name }));

function _showAgentsGridView() {
  if (typeof window.hideAgentContributionViews === 'function') window.hideAgentContributionViews();
  const grid = document.getElementById('agents-grid-view');
  const detail = document.getElementById('agents-detail-view');
  if (_agentEditing) {
    // Defer to async cleanup so any pending field save flushes.
    _exitAgentEditMode().catch(() => {});
  }
  if (grid) grid.style.display = 'flex';
  if (detail) detail.style.display = 'none';
  _selectedAgent = null;
  _closeAgentRowMenu();
  const detailContent = document.getElementById('agents-detail-content');
  if (detailContent) detailContent.style.display = 'none';
}

/**
 * 详情容器（含返回按钮）在「加载中 / 读不到」时必须可见。
 *
 * 此前 `#agents-detail-content` 一直 `display:none`，只有 `_renderAgentDetail` 才打开它：
 * 接口慢或失败时用户只看到一片灰底，**连返回按钮都点不到**，只能靠左侧导航离开
 * （2026-10-15 实测）。提示做成容器内的独立槽位、渲染成功时移除 —— 不能整体重写
 * `.agents-detail-body`，`_renderAgentDetail` 靠 id 找里面那些 section。
 */
function _showAgentDetailNotice(message) {
  const content = document.getElementById('agents-detail-content');
  if (!content) return;
  content.style.display = '';
  const body = content.querySelector('.agents-detail-body') || content;
  let slot = document.getElementById('agents-detail-notice');
  if (!slot) {
    slot = document.createElement('div');
    slot.id = 'agents-detail-notice';
    slot.className = 'agents-detail-empty';
    body.prepend(slot);
  }
  slot.textContent = message;
}

function _clearAgentDetailNotice() {
  const slot = document.getElementById('agents-detail-notice');
  if (slot && slot.parentNode) slot.parentNode.removeChild(slot);
}

async function _showAgentsDetailView(agentId, opts = {}) {
  const grid = document.getElementById('agents-grid-view');
  const detail = document.getElementById('agents-detail-view');
  if (grid) grid.style.display = 'none';
  if (detail) detail.style.display = 'flex';
  // The detail container is visible before the target data lands: keep the
  // name editor read-only until the original edit entry binds its handlers, so
  // an early keystroke can never be silently lost.
  const earlyName = document.getElementById('agents-detail-name-input');
  if (earlyName) earlyName.readOnly = true;
  // 先给出可见的「正在读取」与返回按钮，再发请求。
  _showAgentDetailNotice(t('agents.detail_loading'));
  // Detail has a target-scoped API below. Do not refresh/enrich the complete
  // Agent catalog merely to open one agent.json.
  return await selectAgent(agentId, opts);
}

async function refreshSelectedAgentDetail() {
  if (_agentEditing || !_selectedAgent?.id) return;
  const detail = document.getElementById('agents-detail-view');
  if (!detail || detail.style.display === 'none') return;
  await selectAgent(_selectedAgent.id);
}

// ─── Per-row "⋯" menu (edit / delete) ─────────────────────────────────────

function _positionRowMenu(menuEl, anchorEl) {
  menuEl.style.display = 'block';
  menuEl.style.left = '-9999px';
  menuEl.style.top = '-9999px';
  const rect = anchorEl.getBoundingClientRect();
  const menuRect = menuEl.getBoundingClientRect();
  const margin = 8;
  const gap = 4;
  // Right-align to the anchor by default; clamp to viewport.
  let left = rect.right - menuRect.width;
  if (left < margin) left = margin;
  if (left + menuRect.width > window.innerWidth - margin) {
    left = window.innerWidth - menuRect.width - margin;
  }
  // Below if there's room, otherwise above.
  const below = rect.bottom + gap + menuRect.height <= window.innerHeight - margin;
  const top = below ? rect.bottom + gap : Math.max(margin, rect.top - menuRect.height - gap);
  menuEl.style.left = left + 'px';
  menuEl.style.top = top + 'px';
}

function _closeAgentRowMenu() {
  window.assistantManagement?.cancelMenuOpen?.();
  const menu = document.getElementById('agent-row-menu');
  if (menu) {
    menu.style.display = 'none';
    delete menu.dataset.agentId;
    delete menu.dataset.anchorTs;
  }
  // Drop the "keep ⋯ visible" sticky class from whichever row had the open menu.
  for (const el of document.querySelectorAll('.agent-item.is-menu-open')) {
    el.classList.remove('is-menu-open');
  }
}

function _toggleAgentRowMenu(anchorBtn, agentId, source = '') {
  if (_isCommanderAgent(agentId)) return;
  const menu = document.getElementById('agent-row-menu');
  if (!menu) return;
  // Toggle off if already open for this same anchor.
  if (menu.style.display !== 'none' && menu.dataset.agentId === agentId) {
    _closeAgentRowMenu();
    return;
  }
  // Reset any prior sticky row before marking the new one.
  for (const el of document.querySelectorAll('.agent-card.is-menu-open')) {
    el.classList.remove('is-menu-open');
  }
  anchorBtn.closest('.agent-card')?.classList.add('is-menu-open');
  menu.dataset.agentId = agentId;
  menu.dataset.agentSource = source || '';
  // Re-render menu items per-open: builtin gets only enable/disable, custom
  // gets edit / delete / enable-disable. Per-row state (enabled?) drives the
  // toggle item label. Done as innerHTML rebuild because there are only
  // ~3 items max and binding cost is negligible.
  _renderAgentRowMenuItems(menu, agentId, source);
  _positionRowMenu(menu, anchorBtn);
  _bindAgentRowMenuDismissal(menu);
}

// Both the directory and assistant rail use the same host and dismissal path.
// Bind before async rail reads so Escape/outside clicks also cancel pending opens.
function _bindAgentRowMenuDismissal(menu) {
  if (!menu.dataset.bound) {
    menu.dataset.bound = '1';
    document.addEventListener('click', (e) => {
      if (menu.contains(e.target)) return;
      if (e.target.closest('.agent-card-more')) return;
      _closeAgentRowMenu();
    });
    document.addEventListener('keydown', (e) => {
      if (!e.isComposing && e.keyCode !== 229 && e.key === 'Escape') _closeAgentRowMenu();
    });
    window.addEventListener('scroll', _closeAgentRowMenu, true);
    window.addEventListener('resize', _closeAgentRowMenu);
    window.addEventListener('i18n-change', _closeAgentRowMenu);
  }
}

// Re-render the agent grid + currently selected detail page when the UI
// language changes — descriptions are bilingual now, and `pickDesc`
// returns a different string after the locale flip. Detail re-render goes
// through `selectAgent` so it re-fetches the full agent (the cached
// `_selectedAgent` only holds id/name/source).
window.addEventListener('i18n-change', () => {
  if (_agentsCache && !_agentsCacheIsSummary) renderAgentsList(_agentsCache);
  if (_selectedAgent?.id) {
    selectAgent(_selectedAgent.id).catch(() => { /* ignore */ });
  }
});

function _resetAgentDetailScroll() {
  const detailContent = document.getElementById('agents-detail-content');
  if (detailContent) detailContent.scrollTop = 0;
  for (const sel of ['.agents-detail-body', '#agents-detail-desc', '#agents-detail-workflow']) {
    const el = document.querySelector(sel);
    if (el) el.scrollTop = 0;
  }
}

async function _renderCommanderAgentDetail(editing = false, opts = {}) {
  await _refreshCommanderAgentState();
  if (typeof opts.isCurrent === 'function' && !opts.isCurrent()) return;
  const agent = _buildCommanderAgent();
  _selectedAgent = { id: agent.agent_id, name: agent.name, source: agent.source };
  _renderAgentDetail(agent, editing);
}

// 本机安装记录发生了变化（含只改状态的同步，如 Hub 停用/恢复）：重读 Agent 列表，卡片才能及时显示状态。
// 监听放在这里而不是 marketplace.js：后者是懒加载的，没打开过市场的会话里没人听这个事件。
// marketplace.js 已加载时由它统一刷新（Agent、Skill 与市场面板），这里不重复。
let _agentsInstallsChangedTimer = null;
function _initAgentsInstallsChangedWatch() {
  if (!window.cogseed || typeof window.cogseed.onPushEvent !== 'function') return;
  try {
    window.cogseed.onPushEvent('marketplace:installs-changed', () => {
      if (typeof _mpRefreshInstalledCaches === 'function') return;
      clearTimeout(_agentsInstallsChangedTimer);
      _agentsInstallsChangedTimer = setTimeout(() => {
        void refreshAgentsAfterMarketplaceReconcile().catch(() => { /* ignore */ });
      }, 400);
    });
  } catch { /* preload not ready; the next list load still shows the current state */ }
}
_initAgentsInstallsChangedWatch();

async function refreshAgentsAfterMarketplaceReconcile() {
  await loadAgents(true);
  if (_agentEditing) return;
  if (_selectedAgent?.id && _isAgentPlatformSource(_selectedAgent.source)) {
    await selectAgent(_selectedAgent.id);
  }
}

/** Render the per-row "⋯" menu items based on the target agent's source +
 *  enabled state. Called fresh on each open so the toggle label is right
 *  and builtin agents see only the enable/disable item. */
let _shelfSeq = 0;
let _shelfAccount = null;
let _agentAccountGeneration = 0;
try {
  const onPush = window.cogseed && typeof window.cogseed.onPushEvent === 'function';
  if (onPush) {
    const bump = () => { _agentAccountGeneration += 1; };
    window.cogseed.onPushEvent('hub-account:state-changed', bump);
    window.cogseed.onPushEvent('hub-account:login-result', bump);
  }
} catch (_) { /* generation still moves on an observed uid change */ }

window.refreshAgentShelfSnapshot = () => _refreshShelfIds();

async function _refreshShelfIds() {
  if (_shelfAccount !== null && _shelfAccount !== (typeof currentUserId === 'undefined' ? null : currentUserId)) _agentAccountGeneration += 1;
  _shelfAccount = typeof currentUserId === 'undefined' ? null : currentUserId;
  const seq = ++_shelfSeq;
  const owner = typeof currentUserId === 'undefined' ? null : currentUserId;
  const generation = _agentAccountGeneration;
  const current = () => seq === _shelfSeq
    && owner === (typeof currentUserId === 'undefined' ? null : currentUserId)
    && generation === _agentAccountGeneration;
  try {
    const result = await window.cogseed?.invoke?.('personal_bot.list_bots', {});
    // Only the latest request for the same account may replace the snapshot; a
    // stale failure keeps the previous valid state instead of clearing it.
    if (!current()) return;
    if (result && result.ok !== false && Array.isArray(result.bots)) {
      _shelfIds = new Set(result.bots.map((bot) => bot && bot.agent_id).filter(Boolean));
    }
  } catch (_) { /* keep the previous snapshot; Main still validates */ }
}

function _shelfMenuEligible(agent) {
  return !!agent && agent.agent_id !== 'commander'
    && (agent.source === 'custom' || agent.source === 'marketplace')
    && (!agent.runtime || agent.runtime.kind === 'in_process')
    && agent.interaction_mode !== 'management_only'
    && !_isAgentProfileMock(agent);
}

function _renderAgentRowMenuItems(menu, agentId, source = '') {
  if (_isCommanderAgent(agentId)) {
    menu.innerHTML = '';
    return;
  }
  const normalizedSource = _agentSource(source);
  const a = _agentsCache?.find((x) => x.agent_id === agentId && (!normalizedSource || _agentSource(x.source) === normalizedSource))
    || _agentsCache?.find((x) => x.agent_id === agentId);
  const enabled = a ? a.enabled !== false : true;
  const isMock = _isAgentProfileMock(a || agentId);
  const isCustom = a?.source === 'custom' && !isMock;
  const canEditDefinition = !isMock && isCustom;
  const canEdit = canEditDefinition || _canEditAgentMemory(a);
  const toggleLabel = enabled ? t('component.disable') : t('component.enable');
  const items = [];
  if (canEdit) {
    items.push(`<div class="agent-row-menu-item" data-action="edit">${escapeHtml(t('agents.edit'))}</div>`);
  }
  // Upload-to-marketplace is owned by marketplace_dev.js (renderer-side dev module). the open-source build
  // doesn't ship that file, so `typeof openMarketplaceUpload === 'function'` is false there
  // and the menu item simply doesn't appear — no isDevMode check needed (and would be banned
  // by the open-source build's strip-rules anyway).
  if (typeof openMarketplaceUpload === 'function') {
    items.push(`<div class="agent-row-menu-item" data-action="upload-marketplace">${escapeHtml(t('marketplace.upload'))}</div>`);
  }
  // 被 Hub 停用的 Agent，用户手动"启用"也不会生效，不提供这个入口，避免误导
  if (!isMock && !a?.hub_disabled) items.push(`<div class="agent-row-menu-item" data-action="toggle-enabled">${escapeHtml(toggleLabel)}</div>`);
  // P1-B M1: reversible common-shelf membership on the existing menu host.
  // No delete entry is added here; deletion stays DS-04.
  if (_shelfMenuEligible(a)) {
    const inShelf = _shelfIds.has(agentId);
    items.push(uiButton({ label: t(inShelf ? 'agents.shelf_hide' : 'agents.shelf_show'), role: 'ghost', size: 'sm',
      className: 'agent-row-menu-item', attrs: { 'data-action': inShelf ? 'shelf-hide' : 'shelf-show' } }));
  }
  if (canEditDefinition) {
    items.push(`<div class="agent-row-menu-item is-danger" data-action="delete">${escapeHtml(t('agents.delete'))}</div>`);
  }
  menu.innerHTML = items.join('');
  for (const item of menu.querySelectorAll('.agent-row-menu-item')) {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = item.dataset.action;
      const aid = menu.dataset.agentId;
      const source = menu.dataset.agentSource || a?.source || '';
      _closeAgentRowMenu();
      if (!aid) return;
      if (action === 'edit') {
        await _showAgentsDetailView(aid);
        if (!_agentEditing) await toggleAgentEditMode();
      } else if (action === 'delete') {
        if (_selectedAgent?.id !== aid) await selectAgent(aid);
        await deleteSelectedAgent();
      } else if (action === 'upload-marketplace') {
        if (typeof openMarketplaceUpload === 'function') await openMarketplaceUpload('agent', aid, source);
      } else if (action === 'toggle-enabled') {
        await _flipAgentEnabledFromMenu(aid);
      } else if (action === 'shelf-hide' || action === 'shelf-show') {
        const ok = action === 'shelf-show'
          ? await window.assistantManagement?.addToShelf?.(aid)
          : await window.assistantManagement?.setHidden?.(aid, true);
        // 'stale' = the account/draft context changed while the write was in
        // flight: the host preference is kept, but no toast is shown to the
        // new context and nothing is replayed.
        if (ok === true) uiToast(t(action === 'shelf-show' ? 'agents.shelf_show_done' : 'agents.shelf_hide_done'), { variant: 'success' });
        else if (ok === false) uiToast(t('agents.shelf_failed'), { variant: 'warning' });
        if (ok !== 'stale') await _refreshShelfIds();
      }
    });
  }
}

window.openAssistantEditor = async (agentId) => {
  const id = typeof agentId === 'string' ? agentId.trim() : '';
  if (!id) return false;
  if (typeof setView === 'function') setView('agents');
  // Reuse the original directory navigation: it owns the grid/detail switch and
  // the loading/back affordances; selectAgent alone leaves the detail hidden.
  const request = ++_agentOpenRequest;
  const account = typeof currentUserId === 'undefined' ? null : currentUserId;
  const generation = _agentAccountGeneration;
  const navigation = _agentUseNavigationEpoch;
  const isCurrent = () => request === _agentOpenRequest
    && navigation === _agentUseNavigationEpoch && generation === _agentAccountGeneration
    && account === (typeof currentUserId === 'undefined' ? null : currentUserId);
  const loaded = await _showAgentsDetailView(id, { isCurrent });
  if (!loaded || !isCurrent() || _selectedAgent?.id !== id) return false;
  // selectAgent renders a fresh readonly detail even when a previous edit
  // flag survived navigation. Re-enter the original editable renderer.
  await _enterAgentEditMode();
  return true;
};

async function _flipAgentEnabledFromMenu(agentId) {
  if (_isCommanderAgent(agentId)) return;
  if (_isAgentProfileMock(agentId)) return;
  const cached = _agentsCache?.find((x) => x.agent_id === agentId);
  const next = !(cached?.enabled !== false);
  await _flipAgentEnabled(agentId, next);
}

async function selectAgent(agentId, opts = {}) {
  const request = ++_agentDetailRequest;
  const account = typeof currentUserId === 'undefined' ? null : currentUserId;
  const generation = _agentAccountGeneration;
  const navigation = _agentUseNavigationEpoch;
  const isCurrent = () => request === _agentDetailRequest
    && navigation === _agentUseNavigationEpoch && generation === _agentAccountGeneration
    && account === (typeof currentUserId === 'undefined' ? null : currentUserId)
    && (typeof opts.isCurrent !== 'function' || opts.isCurrent());
  // Discard any uncommitted edit state when switching agents.
  if (_agentEditing && _selectedAgent && _selectedAgent.id !== agentId) {
    await _exitAgentEditMode();
    if (!isCurrent()) return false;
  }
  if (_isCommanderAgent(agentId)) {
    await _renderCommanderAgentDetail(false, { isCurrent });
    if (!isCurrent()) return false;
    _resetAgentDetailScroll();
    return true;
  }
  try {
    const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}`);
    const data = await res.json();
    if (!isCurrent()) return false;
    if (!data.ok || !data.agent) {
      // 失败也要有可见文案与返回入口，不能把用户留在灰底上（失败原因仍进 console）。
      _showAgentDetailNotice(t('agents.detail_load_failed'));
      return;
    }
    data.agent.source = _agentSource(data.agent.source);
    await _maybeLoadAgentSkillNames(_agentSkillIds(data.agent), data.agent.agent_id, { refresh: false });
    if (!isCurrent()) return false;
    _selectedAgent = { id: data.agent.agent_id, name: data.agent.name, source: data.agent.source };
    _renderAgentDetail(data.agent, false);
    // Reset every nested scroll container — `.agents-detail-content` and
    // `.agents-detail-body` are the outer two, and `.agents-detail-desc` /
    // `.agents-detail-workflow` each have `overflow-y: auto` of their own
    // (style.css:4190). Without resetting the inner two the previous
    // agent's mid-scroll position bleeds into the next agent's view.
    _resetAgentDetailScroll();
    return true;
  } catch (e) {
    if (!isCurrent()) return false;
    _agentsLog.error('load agent failed', e);
    _showAgentDetailNotice(t('agents.detail_load_failed'));
  }
}

// Render the header meta strip for a single agent / skill detail. Custom items
// mount an editable category select beside these static chips.
function _renderSourceMetaHtml(item) {
  if (!item) return '';
  if (_isCommanderAgent(item)) return '';
  const parts = [];
  if (item.version) {
    const versionLabel = t('marketplace.version').replace('{version}', String(item.version));
    parts.push(`<span class="agents-detail-source is-version">${escapeHtml(versionLabel)}</span>`);
  }
  const updateFailed = _agentUpdateFailureText(item);
  if (updateFailed) {
    parts.push(`<span class="agents-detail-source is-update-failed" role="status" title="${escapeHtml(updateFailed.hint)}">${escapeHtml(updateFailed.hint)}</span>`);
  }
  if (_agentSource(item.source) !== 'custom') {
    const lang = (typeof getLang === 'function') ? getLang() : 'en';
    const label = _resolveCategoryLabel(item.category, lang);
    parts.push(`<span class="agents-detail-source is-category">${escapeHtml(label)}</span>`);
  }
  return parts.join('');
}

async function _detailCategoryOptions(currentValue = '') {
  const lang = (typeof getLang === 'function') ? getLang() : 'en';
  const canonical = (code) => {
    return typeof _mpCanonicalCategoryCode === 'function'
      ? _mpCanonicalCategoryCode(code)
      : String(code || '').trim();
  };
  const stateCats = (typeof _mpState !== 'undefined' && Array.isArray(_mpState?.categories)) ? _mpState.categories : [];
  const cacheCats = (typeof _mpCategoriesCache !== 'undefined' && Array.isArray(_mpCategoriesCache)) ? _mpCategoriesCache : [];
  let categories = stateCats.length ? stateCats : cacheCats;
  if (!categories.length && typeof window !== 'undefined' && window.cogseed?.invoke) {
    try {
      const res = await window.cogseed.invoke('marketplace.categories', { local_only: true });
      const list = Array.isArray(res?.list) ? res.list : [];
      if (list.length) {
        categories = list;
        if (typeof _mpCategoriesCache !== 'undefined') _mpCategoriesCache = list;
        if (typeof _mpState !== 'undefined' && _mpState) _mpState.categories = list;
        if (typeof _mpPersistCategoriesCache === 'function') _mpPersistCategoriesCache(list);
      }
    } catch (_) {
      // The current value / General fallback below keeps the control usable.
    }
  }

  const seen = new Set();
  const options = [];
  for (const category of categories) {
    const code = canonical(category && category.code);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    options.push({
      value: code,
      label: (typeof pickLocalizedName === 'function' ? pickLocalizedName(category, lang) : '') || code,
    });
  }

  const current = canonical(currentValue || 'general') || 'general';
  if (current && !seen.has(current)) {
    options.unshift({
      value: current,
      label: _resolveCategoryLabel(current, lang) || current,
    });
    seen.add(current);
  }
  if (!options.length) options.push({ value: 'general', label: _generalCategoryLabel(lang) });
  return options;
}

async function _mountDetailCategorySelect(host, { value = 'general', onChange, readonly = false } = {}) {
  if (!host) return null;
  const current = (typeof _mpCanonicalCategoryCode === 'function')
    ? _mpCanonicalCategoryCode(value || 'general')
    : String(value || 'general').trim();
  const mount = document.createElement('div');
  mount.className = 'ai-select detail-category-select';
  host.appendChild(mount);
  const options = await _detailCategoryOptions(current);
  let api;
  api = _aiSelectMount(mount, {
    options,
    value: current || 'general',
    onChange: async (nextValue) => {
      if (readonly) {
        api.setValue(current || 'general');
        return;
      }
      if (typeof onChange === 'function') await onChange(nextValue || 'general', api);
    },
  });
  if (readonly) {
    mount.classList.add('is-readonly');
    const trigger = mount.querySelector('.ai-select-trigger');
    if (trigger) {
      trigger.setAttribute('disabled', '');
      trigger.setAttribute('aria-disabled', 'true');
    }
  }
  return api;
}

function _renderAgentHeaderCategory(agent) {
  const sourceEl = document.getElementById('agents-detail-source');
  if (!sourceEl || _isCommanderAgent(agent) || _agentSource(agent?.source) !== 'custom') return;
  const agentId = agent?.agent_id;
  const isMock = _isAgentProfileMock(agent);
  _mountDetailCategorySelect(sourceEl, {
    value: agent?.category || 'general',
    readonly: isMock,
    onChange: async (category, api) => {
      try {
        const res = await window.cogseed.invoke('agents.update', {
          agent_id: agentId,
          updates: { category: category || 'general' },
        });
        if (!res || !res.ok) {
          api.setValue(agent?.category || 'general');
          uiAlert((res && res.error) || t('agents.update_failed'));
          return;
        }
        agent.category = res.agent?.category || category || 'general';
        await loadAgents(true);
        if (_selectedAgent?.id === agentId && !_agentEditing) await selectAgent(agentId);
      } catch (err) {
        api.setValue(agent?.category || 'general');
        uiAlert((err && err.message) || t('agents.update_failed'));
      }
    },
  }).catch((err) => _agentsLog.warn('render agent category select failed', err));
}

function _agentProfileChipHtml(text, extraClass) {
  return text ? `<span class="agents-profile-chip${extraClass ? ' ' + extraClass : ''}">${escapeHtml(text)}</span>` : '';
}

function _agentDetailListIconHtml(kind) {
  const iconName = kind === 'memory' ? 'bookmark' : (kind === 'standard' ? 'check-circle' : 'target');
  return typeof uiIconHtml === 'function' ? uiIconHtml(iconName, 'ui-icon') : '';
}

function _agentMemoryListItemHtml(text, editable) {
  if (!text) return '';
  const removeTitle = _agentLabel('agents.memory_remove', '删除记忆', 'Remove memory', 'メモリを削除');
  const editTitle = _agentLabel('agents.memory_edit', '修改记忆', 'Edit memory', 'メモリを編集');
  return `
    <div class="agents-detail-list-item">
      <span class="agents-detail-list-icon is-memory" aria-hidden="true">${_agentDetailListIconHtml('memory')}</span>
      ${editable
        ? `<button type="button" class="agents-detail-list-text is-action" data-agent-memory-edit="${escapeHtml(text)}" title="${escapeHtml(editTitle)}">${escapeHtml(text)}</button>`
        : `<span class="agents-detail-list-text">${escapeHtml(text)}</span>`}
      ${editable && typeof uiIconButton === 'function' ? uiIconButton({
        label: removeTitle,
        icon: 'x',
        className: 'agents-memory-chip-remove',
        attrs: { 'data-agent-memory-remove': text },
      }) : ''}
    </div>
  `;
}

function _agentEditableListItemHtml(text, index, key) {
  if (!text) return '';
  const editTitle = _agentLabel('agents.tag_edit', '修改', 'Edit', '編集');
  const removeTitle = _agentLabel('agents.tag_remove', '删除', 'Remove', '削除');
  const iconKind = key === 'standards' ? 'standard' : 'ability';
  return `
    <div class="agents-detail-list-item">
      <span class="agents-detail-list-icon is-${escapeHtml(iconKind)}" aria-hidden="true">${_agentDetailListIconHtml(iconKind)}</span>
      <button type="button" class="agents-detail-list-text is-action" data-agent-list-edit="${escapeHtml(key)}" data-agent-list-index="${index}" title="${escapeHtml(editTitle)}">${escapeHtml(text)}</button>
      ${typeof uiIconButton === 'function' ? uiIconButton({
        label: removeTitle,
        icon: 'x',
        className: 'agents-memory-chip-remove',
        attrs: { 'data-agent-list-remove': key, 'data-agent-list-index': index },
      }) : ''}
    </div>
  `;
}

function _agentReadonlyListItemHtml(text, key) {
  if (!text) return '';
  const iconKind = key === 'standards' ? 'standard' : 'ability';
  return `
    <div class="agents-detail-list-item">
      <span class="agents-detail-list-icon is-${escapeHtml(iconKind)}" aria-hidden="true">${_agentDetailListIconHtml(iconKind)}</span>
      <span class="agents-detail-list-text">${escapeHtml(text)}</span>
    </div>
  `;
}

function _agentWorkflowMarkdown(steps) {
  if (!steps.length) return '';
  return steps.map((step, idx) => {
    const title = normalizeDisplayText(step.title || step.description);
    const desc = normalizeDisplayText(step.description);
    const tool = normalizeDisplayText(step.tool);
    const line = `${idx + 1}. ${title}${tool ? `（${tool}）` : ''}`;
    return desc && desc !== title ? `${line}\n${desc}` : line;
  }).join('\n\n');
}

function _agentProfileEntryTags(entries) {
  return entries
    .map((entry) => entry.title || entry.description)
    .map(normalizeDisplayText)
    .filter(Boolean);
}

function _agentTextList(agent, key) {
  return _agentProfileEntryTags(_agentProfileEntries(_agentProfile(agent)[key])).slice(0, 20);
}

function _canEditAgentDefinition(agent) {
  const source = _agentSource(agent && agent.source);
  return !!agent && !_isAgentProfileMock(agent)
    && source === 'custom';
}

function _canEditAgentMemory(agent) {
  const source = _agentSource(agent && agent.source);
  return !!agent
    && !_isAgentProfileMock(agent)
    && !_isExternalCliAgent(agent)
    && (_isCommanderAgent(agent) || source === 'custom' || _isAgentPlatformSource(source));
}

function _canEnterAgentEditMode(agent) {
  return _isCommanderAgent(agent) || _canEditAgentDefinition(agent) || _canEditAgentMemory(agent);
}

async function _saveAgentTextList(agent, key, values) {
  if (!agent || !_canEditAgentDefinition(agent)) return false;
  const clean = [];
  const seen = new Set();
  for (const raw of Array.isArray(values) ? values : []) {
    const text = normalizeDisplayText(raw);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    clean.push(text);
    if (clean.length >= 20) break;
  }
  try {
    const res = await window.cogseed.invoke('agents.update', {
      agent_id: agent.agent_id,
      updates: { [key]: clean },
    });
    if (!res || !res.ok) {
      await uiAlert((res && res.error) || t('agents.update_failed'));
      return false;
    }
    await loadAgents(true);
    await _refreshAgentDetail(agent.agent_id);
    return true;
  } catch (err) {
    await uiAlert((err && err.message) || t('agents.update_failed'));
    return false;
  }
}

async function _refreshAgentDetail(agentId) {
  if (!agentId) return;
  if (_isCommanderAgent(agentId)) {
    await _renderCommanderAgentDetail(!!_agentEditing);
    return;
  }
  const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}`);
  const data = await res.json();
  if (!data.ok || !data.agent) return;
  data.agent.source = _agentSource(data.agent.source);
  await _maybeLoadAgentSkillNames(_agentSkillIds(data.agent), data.agent.agent_id, { refresh: false });
  _selectedAgent = { id: data.agent.agent_id, name: data.agent.name, source: data.agent.source };
  _renderAgentDetail(data.agent, !!_agentEditing);
}

async function _promptAgentTextListValue(kind, current = '') {
  const label = kind === 'standards'
    ? _agentLabel(
        'agents.standard_prompt',
        '输入交付标准：明确可验收的预期结果',
        'Enter a delivery standard: an expected, verifiable result',
        '納品基準を入力：検証できる期待結果',
      )
    : _agentLabel('agents.knowhow_prompt', '输入擅长点', 'Enter know-how', '得意分野を入力');
  const value = typeof uiPrompt === 'function'
    ? await uiPrompt(label, current)
    : window.prompt(label, current);
  return normalizeDisplayText(value);
}

function _renderEditableTagList(host, agent, key, tags, editing) {
  const canEdit = !!editing && _canEditAgentDefinition(agent);
  if (!host) return;
  host.innerHTML = canEdit
    ? tags.map((tag, idx) => _agentEditableListItemHtml(tag, idx, key)).join('')
    : tags.map((tag) => _agentReadonlyListItemHtml(tag, key)).join('');
  if (!canEdit) return;
  host.querySelectorAll('[data-agent-list-edit]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      const idx = Number(btn.getAttribute('data-agent-list-index'));
      if (!Number.isInteger(idx) || idx < 0 || idx >= tags.length) return;
      const next = await _promptAgentTextListValue(key, tags[idx]);
      if (!next || next === tags[idx]) return;
      const values = tags.slice();
      values[idx] = next;
      await _saveAgentTextList(agent, key, values);
    });
  });
  host.querySelectorAll('[data-agent-list-remove]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      const idx = Number(btn.getAttribute('data-agent-list-index'));
      if (!Number.isInteger(idx) || idx < 0 || idx >= tags.length) return;
      const ok = typeof uiConfirm === 'function'
        ? await uiConfirm({
            message: _agentLabel('agents.tag_remove_confirm', '确认删除这一项？', 'Remove this item?', 'この項目を削除しますか？'),
            okLabel: _agentLabel('agents.memory_remove_ok', '删除', 'Delete', '削除'),
            cancelLabel: _agentLabel('common.cancel', '取消', 'Cancel', 'キャンセル'),
          })
        : false;
      if (!ok) return;
      const values = tags.filter((_, i) => i !== idx);
      await _saveAgentTextList(agent, key, values);
    });
  });
}

function _mountAgentListAddButton(section, agent, key, tags, editing) {
  const title = section?.querySelector('.agents-detail-label, .agents-detail-subtitle');
  if (!title) return;
  title.querySelector('[data-agent-list-add]')?.remove();
  if (!editing || !_canEditAgentDefinition(agent)) return;
  if (typeof uiButton !== 'function') return;
  title.insertAdjacentHTML('beforeend', uiButton({
    label: _agentLabel('agents.tag_add', '添加', 'Add', '追加'),
    role: 'ghost',
    size: 'sm',
    className: 'agents-memory-add',
    attrs: { 'data-agent-list-add': key },
  }));
  const btn = title.querySelector(`[data-agent-list-add="${CSS.escape(key)}"]`);
  if (!btn) return;
  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    const next = await _promptAgentTextListValue(key, '');
    if (!next) return;
    await _saveAgentTextList(agent, key, [...tags, next]);
  });
}

function _agentInputRefs(agent) {
  const cleanInputTitle = (value) => normalizeDisplayText(value)
    .replace(/\s*[（(]\s*(可选|选填|optional)\s*[）)]\s*$/i, '')
    .replace(/\s*[（(]\s*(必填|required)\s*[）)]\s*$/i, '')
    .trim();
  return Array.isArray(agent.inputs)
    ? agent.inputs.map((input) => ({
        title: cleanInputTitle(input.label || input.id || ''),
        description: normalizeDisplayText(input.description || input.type || ''),
        required: input.required === true,
      })).filter((input) => input.title)
    : [];
}

function _agentInputChipHtml(input) {
  if (!input || !input.title) return '';
  const state = input.required
    ? _agentLabel('agents.input_required', '必填', 'Required', '必須')
    : _agentLabel('agents.input_optional', '可选', 'Optional', '任意');
  return `
    <span class="agents-profile-chip agents-input-chip" title="${escapeHtml(input.description || '')}">
      <span>${escapeHtml(input.title)}</span>
      <small>${escapeHtml(state)}</small>
    </span>
  `;
}

function _renderAgentDetailStats(agent, editing = false) {
  const section = document.getElementById('agents-detail-stats-section');
  const host = document.getElementById('agents-detail-stats');
  if (!host) return;
  const runtime = _agentRuntimeStats(agent);
  if (runtime.deliveries <= 0) {
    if (section) section.style.display = 'none';
    host.innerHTML = '';
    return;
  }
  const stats = _agentDetailStats(agent).slice(0, 4);
  if (section) section.style.display = stats.length ? '' : 'none';
  const statsHtml = stats.map((s) => `
    <div class="agents-detail-stat${s.kind === 'memory' ? ' is-memory' : ''}">
      <div class="agents-detail-stat-value">${escapeHtml(s.value)}${s.unit ? `<small>${escapeHtml(s.unit)}</small>` : ''}</div>
      <div class="agents-detail-stat-label">${escapeHtml(s.key)}</div>
    </div>
  `).join('');
  host.innerHTML = statsHtml;
}

function _renderAgentDetailMemory(agent, editing = false) {
  const section = document.getElementById('agents-detail-memory-section');
  const host = document.getElementById('agents-detail-memory');
  if (!section || !host) return;
  if (_isExternalCliAgent(agent)) {
    section.style.display = 'none';
    host.innerHTML = '';
    section.querySelector('[data-agent-memory-add]')?.remove();
    return;
  }
  const memoryTags = _agentMemoryEntries(agent)
    .map((entry) => entry.title || entry.description)
    .filter(Boolean)
    .slice(0, 20);
  const canEditMemory = !!editing && _canEditAgentMemory(agent);
  section.style.display = (memoryTags.length || canEditMemory) ? '' : 'none';
  section.querySelector('[data-agent-memory-add]')?.remove();
  const title = section.querySelector('.agents-detail-label');
  if (title && canEditMemory && typeof uiButton === 'function') {
    title.insertAdjacentHTML('beforeend', uiButton({
      label: _agentLabel('agents.memory_add', '添加', 'Add', '追加'),
      role: 'ghost',
      size: 'sm',
      className: 'agents-memory-add',
      attrs: { 'data-agent-memory-add': true },
    }));
  }
  host.innerHTML = memoryTags.map((tag) => _agentMemoryListItemHtml(tag, canEditMemory)).join('');
  if (canEditMemory) _wireAgentMemoryControls(section, agent);
}

async function _agentMemoryAdd(agent, text) {
  if (_isCommanderAgent(agent)) {
    return window.cogseed.invoke('memory.add', { target: 'agent', agentId: _COMMANDER_AGENT_ID, content: text });
  }
  return window.cogseed.invoke('agents.memory.add', { agent_id: agent.agent_id, content: text });
}

async function _agentMemoryUpdate(agent, oldText, text) {
  if (_isCommanderAgent(agent)) {
    return window.cogseed.invoke('memory.replace', { target: 'agent', agentId: _COMMANDER_AGENT_ID, oldText, content: text });
  }
  return window.cogseed.invoke('agents.memory.update', { agent_id: agent.agent_id, old_text: oldText, content: text });
}

async function _agentMemoryRemove(agent, text) {
  if (_isCommanderAgent(agent)) {
    return window.cogseed.invoke('memory.remove', { target: 'agent', agentId: _COMMANDER_AGENT_ID, oldText: text });
  }
  return window.cogseed.invoke('agents.memory.remove', { agent_id: agent.agent_id, old_text: text });
}

function _wireAgentMemoryControls(host, agent) {
  host.querySelectorAll('[data-agent-memory-add]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      const label = _agentLabel('agents.memory_add_prompt', '请输入要添加的记忆', 'Enter memory to add', '追加するメモリを入力');
      const content = typeof uiPrompt === 'function'
        ? await uiPrompt(label, '')
        : window.prompt(label, '');
      const text = (content || '').trim();
      if (!text) return;
      try {
        const res = await _agentMemoryAdd(agent, text);
        if (!res || res.ok === false) {
          uiAlert((res && res.error) || _agentLabel('agents.memory_update_failed', '记忆更新失败', 'Memory update failed', 'メモリ更新に失敗しました'));
          return;
        }
        await loadAgents(true);
        await _refreshAgentDetail(agent.agent_id);
      } catch (err) {
        uiAlert((err && err.message) || _agentLabel('agents.memory_update_failed', '记忆更新失败', 'Memory update failed', 'メモリ更新に失敗しました'));
      }
    });
  });
  host.querySelectorAll('[data-agent-memory-edit]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      const oldText = btn.getAttribute('data-agent-memory-edit') || '';
      if (!oldText) return;
      const label = _agentLabel('agents.memory_edit_prompt', '修改记忆', 'Edit memory', 'メモリを編集');
      const content = typeof uiPrompt === 'function'
        ? await uiPrompt(label, oldText)
        : window.prompt(label, oldText);
      const text = (content || '').trim();
      if (!text || text === oldText) return;
      try {
        const res = await _agentMemoryUpdate(agent, oldText, text);
        if (!res || res.ok === false) {
          uiAlert((res && res.error) || _agentLabel('agents.memory_update_failed', '记忆更新失败', 'Memory update failed', 'メモリ更新に失敗しました'));
          return;
        }
        await loadAgents(true);
        await _refreshAgentDetail(agent.agent_id);
      } catch (err) {
        uiAlert((err && err.message) || _agentLabel('agents.memory_update_failed', '记忆更新失败', 'Memory update failed', 'メモリ更新に失敗しました'));
      }
    });
  });
  host.querySelectorAll('[data-agent-memory-remove]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      const text = btn.getAttribute('data-agent-memory-remove') || '';
      if (!text) return;
      const confirmText = _agentLabel('agents.memory_remove_confirm', '确认删除这条记忆？', 'Remove this memory?', 'このメモリを削除しますか？');
      const ok = typeof uiConfirm === 'function'
        ? await uiConfirm({
            message: confirmText,
            okLabel: _agentLabel('agents.memory_remove_ok', '删除', 'Delete', '削除'),
            cancelLabel: _agentLabel('common.cancel', '取消', 'Cancel', 'キャンセル'),
          })
        : false;
      if (!ok) return;
      try {
        const res = await _agentMemoryRemove(agent, text);
        if (!res || res.ok === false) {
          uiAlert((res && res.error) || _agentLabel('agents.memory_update_failed', '记忆更新失败', 'Memory update failed', 'メモリ更新に失敗しました'));
          return;
        }
        await loadAgents(true);
        await _refreshAgentDetail(agent.agent_id);
      } catch (err) {
        uiAlert((err && err.message) || _agentLabel('agents.memory_update_failed', '记忆更新失败', 'Memory update failed', 'メモリ更新に失敗しました'));
      }
    });
  });
}

function _renderAgentDetailKnowhow(agent, editing = false) {
  const section = document.getElementById('agents-detail-knowhow-section');
  const host = document.getElementById('agents-detail-knowhow');
  if (!section || !host) return;
  if (_isExternalCliAgent(agent)) {
    section.style.display = 'none';
    host.innerHTML = '';
    _mountAgentListAddButton(section, agent, 'knowhow', [], false);
    return;
  }
  const tags = _agentTextList(agent, 'knowhow');
  const canEdit = !!editing && _canEditAgentDefinition(agent);
  section.style.display = (tags.length || canEdit) ? '' : 'none';
  _mountAgentListAddButton(section, agent, 'knowhow', tags, editing);
  _renderEditableTagList(host, agent, 'knowhow', tags, editing);
}

/** 一条资产没被继承的原因，翻成用户能懂的话。
 *
 *  `user_excluded` 单独一档：那是人做的决定，其余五档是系统按资产状态判的。
 *  两者混在一起显示，用户就没法回答「是我当初勾掉的，还是它自己失效了」。 */
function _inheritanceExclusionLabel(reason) {
  switch (reason) {
    case 'user_excluded':
      return _agentLabel('agents.inheritance_excluded_user', '你在创建时勾掉了', 'You unchecked it at creation', '作成時にあなたが外しました');
    case 'paused':
      return _agentLabel('agents.inheritance_excluded_paused', '当时已暂停', 'Paused at the time', '当時は一時停止中');
    case 'archived':
      return _agentLabel('agents.inheritance_excluded_archived', '当时已归档', 'Archived at the time', '当時はアーカイブ済み');
    case 'revoked':
      return _agentLabel('agents.inheritance_excluded_revoked', '当时已撤销', 'Revoked at the time', '当時は取り消し済み');
    case 'deleted':
      return _agentLabel('agents.inheritance_excluded_deleted', '当时已删除', 'Deleted at the time', '当時は削除済み');
    case 'purged':
      return _agentLabel('agents.inheritance_excluded_purged', '当时已彻底清除', 'Purged at the time', '当時は完全消去済み');
    default:
      return reason;
  }
}

function _inheritanceItemHtml(title, meta, { excludedByUser = false } = {}) {
  // 行首必须是图标单元：`.agents-detail-list-item` 是 `18px minmax(0,1fr) auto` 三列网格，
  // 少了这一格，`.agents-detail-list-main` 会落进 18px 的第一列，标题被逐字折行成竖排
  // （2026-10-15 实测：9 个字的「客户投诉分类标准」渲染成 18px 宽、176px 高）。
  // 与 `agents.js` 另外几处（记忆行、只读行）以及市场依赖行同一结构。
  return `
    <div class="agents-detail-list-item">
      <span class="agents-detail-list-icon" aria-hidden="true">${_agentDetailListIconHtml('ability')}</span>
      <div class="agents-detail-list-main">
        <span class="agents-detail-list-text">${escapeHtml(title)}</span>
        <span class="agents-detail-list-meta${excludedByUser ? ' is-user-choice' : ''}">${escapeHtml(meta)}</span>
      </div>
    </div>
  `;
}

/**
 * 「出生时继承了什么」。
 *
 * **两种空必须分开说。** `inheritance === null` 表示这个 Agent 生成的时候还没有
 * 继承机制——它不是「没继承到东西」，是这个问题当时根本不存在。把两者都渲染成
 * 一句「没有继承任何认知」，用户会以为自己教过的东西丢了。
 */
async function _renderAgentDetailInheritance(agent) {
  const section = document.getElementById('agents-detail-inheritance-section');
  const host = document.getElementById('agents-detail-inheritance');
  if (!section || !host) return;
  const agentId = String(agent?.agent_id || '');
  if (!agentId || _isCommanderAgent(agent)) {
    section.style.display = 'none';
    host.innerHTML = '';
    return;
  }

  let inheritance = null;
  let assetTitles = new Map();
  try {
    const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/inheritance`);
    const data = await res.json();
    if (!data.ok) throw new Error('inheritance unavailable');
    inheritance = data.inheritance;
    if (inheritance) {
      // 继承记录只存引用，标题要另取——取不到就退回显示 id，而不是空着。
      // recall 频道在渲染层一律直接 invoke（与 skills.js 一致），不走 apiFetch。
      const list = await window.cogseed.invoke('cognition.assets.list').catch(() => null);
      assetTitles = new Map((list?.assets || []).map((a) => [a.id, a.title]));
    }
  } catch {
    section.style.display = 'none';
    host.innerHTML = '';
    return;
  }

  // 异步返回期间用户可能已经切走了，别把结果画到别人的详情页上。
  if (!_selectedAgent || _selectedAgent.id !== agentId) return;

  section.style.display = '';

  if (!inheritance) {
    host.innerHTML = `<p class="agents-detail-placeholder">${escapeHtml(_agentLabel(
      'agents.inheritance_none_recorded',
      '这个智能体创建时还没有继承机制，所以没有出生记录——不是它没继承到东西。',
      'This agent was created before inheritance was recorded, so there is no record of its creation — that is not the same as inheriting nothing.',
      'このエージェントは継承の記録が始まる前に作成されたため、作成時の記録がありません（何も継承しなかったという意味ではありません）。',
    ))}</p>`;
    return;
  }

  const inherited = Array.isArray(inheritance.inheritedAssets) ? inheritance.inheritedAssets : [];
  const excluded = Array.isArray(inheritance.excludedAssets) ? inheritance.excludedAssets : [];

  const inheritedHtml = inherited.map((ref) => _inheritanceItemHtml(
    assetTitles.get(ref.asset_id) || ref.asset_id,
    `v${ref.version}`,
  )).join('');

  const excludedHtml = excluded.map((entry) => _inheritanceItemHtml(
    assetTitles.get(entry.assetId) || entry.assetId,
    _inheritanceExclusionLabel(entry.reason),
    { excludedByUser: entry.reason === 'user_excluded' },
  )).join('');

  const emptyHtml = inherited.length ? '' : `<p class="agents-detail-placeholder">${escapeHtml(_agentLabel(
    'agents.inheritance_empty',
    '创建时没有可继承的认知资产。',
    'There was no cognition available to inherit when this agent was created.',
    '作成時に継承できる認知資産がありませんでした。',
  ))}</p>`;

  const excludedTitle = excluded.length ? `<div class="agents-detail-label is-sub">${escapeHtml(_agentLabel(
    'agents.inheritance_excluded_label',
    '没有带走的',
    'Not carried over',
    '引き継がなかったもの',
  ))}</div>` : '';

  host.innerHTML = `${emptyHtml}${inheritedHtml}${excludedTitle}${excludedHtml}`;
}

function _renderAgentDetail(agent, editing) {
  agent = { ...agent, source: _agentSource(agent.source) };
  const isCommander = _isCommanderAgent(agent);
  document.getElementById('agents-detail-content').style.display = '';
  // 真正渲染出内容了，撤掉「正在读取 / 读不到」的占位。
  _clearAgentDetailNotice();

  const nameEl = document.getElementById('agents-detail-name');
  const nameInput = document.getElementById('agents-detail-name-input');
  const sourceEl = document.getElementById('agents-detail-source');
  const descEl = document.getElementById('agents-detail-desc');
  const workflowEl = document.getElementById('agents-detail-workflow');
  const editBtn = document.getElementById('agent-edit-btn');

  const lang = getLang();
  nameEl.textContent = agent.name || '';
  if (nameInput) nameInput.value = agent.name || '';
  // Header chips: custom items mount an editable category dropdown;
  // marketplace-installed items show version + category as static chips.
  sourceEl.className = 'agents-detail-source-row';
  sourceEl.innerHTML = _renderSourceMetaHtml(agent);
  _renderAgentHeaderCategory(agent);
  // Runtime slot lives at the top of the body now (not the header):
  // an always-editable dropdown so the user can flip CogSeed ↔ local CLI
  // without entering edit mode. The header chip was removed because
  // it duplicated information the dropdown already exposes.
  _renderAgentDetailRuntime(agent);
  _renderAgentDetailExecDefaults(agent);
  _renderAgentDetailProjectDir(agent);
  void _renderAgentDetailGateway(agent);
  const localizedDesc = _agentSummary(agent, lang);
  descEl.textContent = localizedDesc;
  descEl.classList.toggle('is-empty', !localizedDesc);

  _renderAgentDetailAvatar(agent);
  _renderAgentDetailStats(agent, editing);
  _renderAgentDetailMemory(agent, editing);
  _renderAgentDetailKnowhow(agent, editing);
  // 异步：要读出生快照与资产标题。失败就把整段藏起来，不占位。
  void _renderAgentDetailInheritance(agent);

  // CLI-backed agents have no authored workflow / skill_list — the
  // external CLI brings its own behavior. Hide the entire workflow
  // section so the detail page doesn't show an empty editor block.
  const workflowSection = document.querySelector('.agents-detail-section-workflow');
  const isCliRuntime = !!(agent.runtime && (agent.runtime.kind === 'cli' || agent.runtime.kind === 'p3394-gateway'));
  const structuredWorkflow = _agentWorkflowSteps(agent);
  const hasWorkflowToShow = structuredWorkflow.length || !!String(agent.workflow || '').trim();
  if (workflowSection) workflowSection.style.display = (isCliRuntime && !hasWorkflowToShow) ? 'none' : '';

  const unsetHtml = `<span class="agents-detail-placeholder">${escapeHtml(t('agents.placeholder_unset'))}</span>`;
  // Workflow renders markdown in readonly mode; raw text in edit mode so user
  // can edit source directly.
  if (editing && !isCommander) {
    workflowEl.textContent = agent.workflow || '';
  } else {
    const workflowMarkdown = structuredWorkflow.length
      ? _agentWorkflowMarkdown(structuredWorkflow)
      : String(agent.workflow || '').trim();
    workflowEl.innerHTML = workflowMarkdown ? renderMarkdownFull(workflowMarkdown) : unsetHtml;
  }
  if (!editing && !localizedDesc) descEl.innerHTML = unsetHtml;

  // Detail header actions, fixed order:
  //   use (icon) / edit / enable-disable / delete
  // Edit mode hides everything except the "done" button (the relabeled
  // "edit" button).
  const useBtn = document.getElementById('agent-use-btn');
  const enableBtn = document.getElementById('agent-enabled-btn');
  const uploadBtn = document.getElementById('agent-upload-marketplace-btn');
  const delBtn = document.getElementById('agent-delete-btn');
  const isMock = _isAgentProfileMock(agent);
  const isCustom = agent.source === 'custom' && !isMock;
  const canEditDefinition = !isMock && isCustom;
  const canEdit = isCommander || canEditDefinition || _canEditAgentMemory(agent);
  if (useBtn) {
    useBtn.style.display = editing ? 'none' : '';
    useBtn.disabled = isMock || agent.enabled === false;
    useBtn.setAttribute('aria-disabled', (isMock || agent.enabled === false) ? 'true' : 'false');
  }
  if (enableBtn && isCommander) {
    enableBtn.style.display = 'none';
    enableBtn.disabled = true;
  } else if (enableBtn && isMock) {
    enableBtn.style.display = editing ? 'none' : '';
    enableBtn.disabled = true;
    enableBtn.textContent = t('component.disable');
  } else if (enableBtn) {
    enableBtn.style.display = editing ? 'none' : '';
    enableBtn.disabled = false;
  }
  // Upload button visibility: gated by marketplace_dev.js's presence (the open-source build lacks it).
  if (uploadBtn) {
    uploadBtn.style.display = isCommander
      ? 'none'
      : (isMock ? (editing ? 'none' : '') : ((typeof openMarketplaceUpload === 'function' && !editing) ? '' : 'none'));
    uploadBtn.disabled = isCommander || isMock;
  }
  if (delBtn) {
    delBtn.style.display = (!isCommander && (canEditDefinition || isMock) && !editing) ? '' : 'none';
    delBtn.disabled = isCommander || isMock;
  }
  if (editBtn) {
    editBtn.style.display = (canEdit || isMock) ? '' : 'none';
    editBtn.disabled = isMock && !isCommander;
    editBtn.textContent = editing ? t('agents.edit_btn_done') : t('agents.edit_btn_edit');
  }
  if (!isMock && !isCommander) _renderAgentEnabledButton({ id: agent.agent_id, enabled: agent.enabled !== false });

  // 个人 Bot 本地工作台入口（P0-A1）：只对自建原生 Agent 显示，由主进程再校验。
  // 共享 `uiButton` 渲染进既有动作区，不新增原始控件（registry `S4-PV-001`）。
  if (typeof renderPersonalBotEntry === 'function') renderPersonalBotEntry(isMock ? null : agent);

  _renderAgentOutputFormatSection(agent, editing);

  _toggleAgentFieldEditable(editing && !isCommander);
}

/** Render the output-format preference dropdown (auto / text /
 *  dashboard / artifact). Always editable (no edit-mode gating — same convention as the
 *  runtime selector); persists via `agents.update({ output_format })`. Hidden
 *  for CLI agents — those run an external coding CLI and ignore the in-process
 *  system-prompt hint entirely.
 *
 *  Legacy on-disk values map for display: `'markdown_only'` → `'text'`,
 *  `'allow_artifacts'` → `'artifact'`; `'auto'` / missing → `'auto'`
 *  (the default). */
function _renderAgentOutputFormatSection(agent, editing = false) {
  const section = document.getElementById('agents-detail-input-output-section');
  const slot = document.getElementById('agents-detail-output-format');
  const standardsSection = document.getElementById('agents-detail-output-standards-section');
  const standardsHost = document.getElementById('agents-detail-output-standards');
  const formatSection = document.getElementById('agents-detail-output-format-control');
  const inputRow = document.getElementById('agents-detail-inputs-row');
  const inputHost = document.getElementById('agents-detail-inputs');
  if (!section || !slot) return;
  const isCommander = _isCommanderAgent(agent);
  const isExternalCli = _isExternalCliAgent(agent);
  const standardTags = (isExternalCli) ? [] : _agentTextList(agent, 'standards');
  const isMock = _isAgentProfileMock(agent);
  const canShowFormatControl = !isExternalCli && !isCommander;
  const canEditStandards = !isExternalCli && !isCommander && !!editing && _canEditAgentDefinition(agent);
  const inputRefs = (isExternalCli || isCommander) ? [] : _agentInputRefs(agent);

  if (standardsSection && standardsHost) {
    standardsSection.style.display = (standardTags.length || canEditStandards) ? '' : 'none';
    _mountAgentListAddButton(standardsSection, agent, 'standards', standardTags, editing);
    _renderEditableTagList(standardsHost, agent, 'standards', standardTags, editing);
  }
  if (inputRow && inputHost) {
    inputRow.style.display = inputRefs.length ? '' : 'none';
    inputHost.innerHTML = inputRefs.map(_agentInputChipHtml).join('');
  }
  if (formatSection) formatSection.style.display = canShowFormatControl ? '' : 'none';
  if (!inputRefs.length && !canShowFormatControl) {
    section.style.display = 'none';
    slot.innerHTML = '';
    return;
  }
  section.style.display = '';
  if (!canShowFormatControl) {
    slot.innerHTML = '';
    return;
  }

  const canEdit = !isMock && agent.source === 'custom';

  slot.innerHTML = '';
  const mount = document.createElement('div');
  mount.className = 'ai-select';
  slot.appendChild(mount);

  const options = [
    { value: 'auto',           label: t('agents.output_format_auto'),          hint: t('agents.output_format_auto_hint') },
    { value: 'text',           label: t('agents.output_format_text'),          hint: t('agents.output_format_text_hint') },
    { value: 'dashboard',      label: t('agents.output_format_dashboard'),     hint: t('agents.output_format_dashboard_hint') },
    { value: 'artifact',       label: t('agents.output_format_artifact'),      hint: t('agents.output_format_artifact_hint') },
  ];
  // Map legacy on-disk values to the current 4-option display.
  let current;
  switch (agent.output_format) {
    case 'auto':                                current = 'auto';          break;
    case 'text':
    case 'markdown_only':                       current = 'text';          break;
    case 'dashboard':                           current = 'dashboard';     break;
    case 'artifact':
    case 'allow_artifacts':                     current = 'artifact';      break;
    default:                                    current = 'auto';          break;
  }

  const api = _aiSelectMount(mount, {
    options,
    value: current,
    onChange: async (val) => {
      try {
        const res = await window.cogseed.invoke('agents.update', {
          agent_id: agent.agent_id,
          updates: { output_format: val },
        });
        if (!res || !res.ok) {
          api.setValue(current);
          uiAlert((res && res.error) || t('agents.update_failed'));
        } else if (res.agent) {
          agent.output_format = res.agent.output_format;
          current = val;
        }
      } catch (err) {
        api.setValue(current);
        uiAlert((err && err.message) || t('agents.update_failed'));
      }
    },
  });
  if (!canEdit) {
    // Disable the trigger — read-only display for builtin agents in
    // non-dev mode (mirrors the runtime row pattern).
    const trigger = mount.querySelector('.ai-select-trigger');
    if (trigger) { trigger.setAttribute('disabled', ''); trigger.style.pointerEvents = 'none'; trigger.style.opacity = '0.6'; }
  }
}


/** Render the runtime control in the detail body.
 *
 *  The runtime "kind" is locked at create time:
 *  - `in_process` (CogSeed) agents → never show the selector here. The
 *    runtime row stays hidden; user has no need to see it.
 *  - `cli` agents → show a selector with **CLI options only** (no
 *    CogSeed / in_process option). User can swap which CLI backs the
 *    agent at any time, but can't revert to CogSeed — that would
 *    invalidate the description and inputs which were authored
 *    specifically for a CLI runtime.
 *
 *  Reuses `_aiSelectMount` (see CLAUDE.md "Reuse UI components") and
 *  persists each change via `agents.update({ runtime })`. */
async function _renderAgentDetailRuntime(agent) {
  const section = document.getElementById('agents-detail-runtime-section');
  const slot = document.getElementById('agents-detail-runtime');
  if (!slot || !section) return;
  slot.innerHTML = '';

  // In-process agents: section stays hidden. No selector, no
  // information to surface.
  if (agent.runtime?.kind !== 'cli') {
    section.style.display = 'none';
    return;
  }

  // Re-probe when the detail selector is rendered. A CLI can be installed
  // while CogSeed is already open, and the renderer cache otherwise keeps the
  // old missing result indefinitely.
  const entries = (typeof loadLocalCliEntries === 'function')
    ? await loadLocalCliEntries({ force: true })
    : [];
  const available = entries.filter(e => e.available);
  const seen = new Set(available.map(e => e.type));
  const currentType = agent.runtime.cli;
  const currentEntry = entries.find(e => e.type === currentType);

  // Build CLI-only options: every detected CLI + the bound one if it's
  // missing (with a warning suffix so the user can flip away in one
  // click). CogSeed / in_process is intentionally absent — see fn doc.
  const options = [];
  for (const e of available) {
    options.push({
      value: `cli:${e.type}`,
      label: `${t('agent_modal.runtime_cli_' + e.type)}${e.version ? ` (${e.version})` : ''}`,
    });
  }
  if (!seen.has(currentType)) {
    const baseLabel = t('agent_modal.runtime_cli_' + currentType);
    const labelText = (baseLabel && baseLabel !== 'agent_modal.runtime_cli_' + currentType)
      ? baseLabel : currentType;
    options.push({
      value: `cli:${currentType}`,
      label: labelText,
      hint: (typeof window.getLocalCliUnavailableHint === 'function')
        ? window.getLocalCliUnavailableHint(currentEntry)
        : t('agent.cli_not_found'),
      iconName: 'warning',
    });
  }
  if (options.length === 0) {
    // Defensive — shouldn't happen since we always add the bound CLI
    // above. Hide the row instead of rendering an empty dropdown.
    section.style.display = 'none';
    return;
  }
  section.style.display = '';

  const mount = document.createElement('div');
  mount.className = 'ai-select agents-detail-runtime-select';
  slot.appendChild(mount);
  _aiSelectMount(mount, {
    options, value: `cli:${currentType}`,
    onChange: async (next) => {
      const m = /^cli:(.+)$/.exec(next);
      if (!m) return;
      const newCli = m[1];
      // Mirror the create-modal behaviour: if the user's current name /
      // description are still the defaults of the previous CLI (or empty),
      // follow the new CLI's defaults. Otherwise, leave their edits alone.
      const updates = { runtime: { kind: 'p3394-gateway', cli: newCli } };
      const lang = (typeof getLang === 'function') ? getLang() : 'en';
      const prev = (typeof getCliDefaults === 'function') ? getCliDefaults(currentType) : null;
      const next2 = (typeof getCliDefaults === 'function') ? getCliDefaults(newCli) : null;
      const prevDescLocal = prev ? pickDesc(prev, lang) : '';
      const curName = (agent.name || '').trim();
      const curDescLocal = pickDesc(agent, lang).trim();
      // Same default-like detection as the create modal: bare default OR
      // dedup-style "<default> 2" / "(2)" suffixes count as untouched.
      const nameUntouched = _isDefaultlikeName(curName, prev?.name);
      const descUntouched = !curDescLocal || (prev && curDescLocal === prevDescLocal);
      if (next2 && nameUntouched) updates.name = next2.name;
      if (next2) {
        if (descUntouched) {
          updates.description_zh = next2.description_zh;
          updates.description_en = next2.description_en;
        }
      }
      try {
        const res = await window.cogseed.invoke('agents.update', {
          agent_id: agent.agent_id, updates,
        });
        if (res?.ok && res.agent) {
          _agentsCache = null;
          const fetched = await apiFetch(`/api/agents/${encodeURIComponent(agent.agent_id)}`);
          const data = await fetched.json();
          if (data.ok && data.agent) _renderAgentDetail(data.agent, _agentEditing);
        } else if (res?.code === 'E_AGENT_NAME_TAKEN') {
          // Name we tried to auto-apply already belongs to another
          // agent. Re-issue the update without the name override so
          // the runtime swap still goes through.
          const safeUpdates = { ...updates };
          delete safeUpdates.name;
          await window.cogseed.invoke('agents.update', {
            agent_id: agent.agent_id, updates: safeUpdates,
          });
          _agentsCache = null;
          const fetched = await apiFetch(`/api/agents/${encodeURIComponent(agent.agent_id)}`);
          const data = await fetched.json();
          if (data.ok && data.agent) _renderAgentDetail(data.agent, _agentEditing);
        }
      } catch (err) {
        _agentsLog.warn('agents.update runtime failed', err);
      }
    },
  });
}

/** Unified execution entry — per-agent default execution config (in-process
 *  agents only): default model + default thinking strength. Persisted via
 *  `agents.update({ default_model, default_thinking })`; the composer's
 *  exec-config chip shows these as the baseline and layers task overrides
 *  on top without ever writing back here. CLI-backed agents keep their
 *  model binding on `runtime.model` (create modal / runtime section) and
 *  manage their own reasoning — nothing to configure here. */
async function _renderAgentDetailExecDefaults(agent) {
  const section = document.getElementById('agents-detail-exec-defaults-section');
  const slot = document.getElementById('agents-detail-exec-defaults');
  if (!section || !slot) return;
  slot.innerHTML = '';
  // Only in-process custom agents are editable; builtin/marketplace/CLI stay hidden.
  const isCli = agent.runtime?.kind === 'cli' || agent.runtime?.kind === 'p3394-gateway';
  if (isCli || agent.source !== 'custom') {
    section.style.display = 'none';
    return;
  }
  section.style.display = '';

  const FOLLOW_GLOBAL = '__follow_global__';
  const entries = (typeof window.getModelChipEntries === 'function')
    ? window.getModelChipEntries()
    : [];
  // Unique providers from the configured priority entries.
  const providers = [];
  const seenProviders = new Set();
  for (const e of entries) {
    if (e && e.provider && !seenProviders.has(e.provider)) {
      seenProviders.add(e.provider);
      providers.push(e);
    }
  }

  const current = agent.default_model || null;

  slot.innerHTML = `
    <div class="agents-detail-exec-row">
      <span class="agents-detail-exec-key">${escapeHtml(t('agents.exec_default_model'))}</span>
      <span class="ai-select agents-detail-exec-provider"></span>
      <span class="ai-select agents-detail-exec-model"></span>
    </div>
    <div class="agents-detail-exec-row">
      <span class="agents-detail-exec-key">${escapeHtml(t('agents.exec_default_thinking'))}</span>
      <span class="ai-select agents-detail-exec-thinking"></span>
    </div>
    <div class="agents-detail-exec-hint">${escapeHtml(t('agents.exec_defaults_hint'))}</div>
  `;

  const providerMount = slot.querySelector('.agents-detail-exec-provider');
  const modelMount = slot.querySelector('.agents-detail-exec-model');
  const thinkingMount = slot.querySelector('.agents-detail-exec-thinking');

  let modelSel = null;
  const currentProvider = current ? current.provider : '';
  const currentModel = current ? current.model : '';

  const providerOptions = [
    { value: FOLLOW_GLOBAL, label: t('agents.exec_follow_global') },
    ...providers.map((e) => ({ value: e.provider, label: e.providerLabel || e.provider })),
  ];
  const providerSel = _aiSelectMount(providerMount, {
    options: providerOptions,
    value: currentProvider || FOLLOW_GLOBAL,
  });

  const setModelSelect = async (providerId, selectedModel) => {
    if (!modelSel) {
      modelSel = _aiSelectMount(modelMount, { options: [], value: '' });
    }
    if (!providerId) {
      modelSel.setOptions([
        { value: FOLLOW_GLOBAL, label: t('agents.exec_follow_global') },
      ]);
      modelSel.setValue(FOLLOW_GLOBAL);
      return;
    }
    modelSel.setOptions([{ value: '__loading__', label: t('common.loading') }]);
    modelSel.setValue('__loading__');
    let models = [];
    try {
      const res = await window.cogseed.invoke('auth.listModels', { provider: providerId });
      if (res && res.ok && Array.isArray(res.models)) models = res.models;
    } catch (_) { /* keep empty */ }
    const options = models
      .map((m) => (m && typeof m === 'object' ? { value: String(m.id || ''), label: String(m.name || m.id || '') } : null))
      .filter((o) => o && o.value);
    if (!options.length) {
      modelSel.setOptions([{ value: '__none__', label: t('model_chip.no_models') }]);
      modelSel.setValue('__none__');
      return;
    }
    modelSel.setOptions(options);
    modelSel.setValue(options.some((o) => o.value === selectedModel) ? selectedModel : options[0].value);
  };

  const persist = async (updates) => {
    try {
      const res = await window.cogseed.invoke('agents.update', { agent_id: agent.agent_id, updates });
      if (!res || !res.agent) {
        _agentsLog.warn('agents.update exec defaults failed', { error: res && res.error });
        return;
      }
      if (typeof loadAgents === 'function') await loadAgents(true);
    } catch (err) {
      _agentsLog.warn('agents.update exec defaults failed', err);
    }
  };

  providerSel.onChange(async (next) => {
    if (next === FOLLOW_GLOBAL) {
      await persist({ default_model: null });
      await setModelSelect('', '');
      return;
    }
    await setModelSelect(next, '');
  });

  // Model select is lazily mounted by setModelSelect; wire its change handler
  // once via a microtask so `modelSel` is bound.
  setTimeout(() => {
    if (!modelSel) return;
    modelSel.onChange(async (next) => {
      const providerId = providerSel.getValue ? providerSel.getValue() : currentProvider;
      if (!providerId || providerId === FOLLOW_GLOBAL || !next || next === '__none__' || next === '__loading__') return;
      await persist({ default_model: { provider: providerId, model: next } });
    });
  }, 0);

  const thinkingOptions = [
    { value: FOLLOW_GLOBAL, label: t('agents.exec_follow_global') },
    { value: 'off', label: t('model_effort.off') },
    { value: 'low', label: t('model_effort.low') },
    { value: 'high', label: t('model_effort.high') },
  ];
  const thinkingSel = _aiSelectMount(thinkingMount, {
    options: thinkingOptions,
    value: agent.default_thinking || FOLLOW_GLOBAL,
  });
  thinkingSel.onChange(async (next) => {
    if (next === FOLLOW_GLOBAL) await persist({ default_thinking: null });
    else if (next === 'off' || next === 'low' || next === 'high') await persist({ default_thinking: next });
  });

  await setModelSelect(currentProvider, currentModel);
}

/** P3394 外接智能体详情只显示安全状态。可写网关控制统一位于
 *  设置—配置—外接网关与消息通道，避免两个管理入口发生状态分叉。 */
async function _renderAgentDetailGateway(agent) {
  const section = document.getElementById('agents-detail-gateway-section');
  const slot = document.getElementById('agents-detail-gateway');
  if (!section || !slot) return;
  const cli = (agent.runtime?.kind === 'p3394-gateway' && agent.runtime.cli) ? agent.runtime.cli : '';
  if (!cli) {
    section.style.display = 'none';
    slot.innerHTML = '';
    return;
  }
  section.style.display = '';
  let runtime = null;
  try {
    const registry = await window.cogseed.invoke('cogseed.agent.list');
    runtime = Array.isArray(registry?.runtimes)
      ? registry.runtimes.find((item) => item?.sourceKind === 'local-cli' && item.runtimeKind === cli)
      : null;
  } catch (err) {
    _agentsLog.warn('safe gateway status read failed', { cli, error: err && (err.message || err) });
  }
  const running = runtime?.gatewayRunning === true;
  const statusText = running
    ? t('agents.gateway_running')
    : t('agents.gateway_offline');
  const settingsButton = typeof window.uiButton === 'function' ? window.uiButton({
    label: t('run_center.agent_configure_in_settings'),
    size: 'sm',
    icon: 'settings',
    attrs: { 'data-agent-gateway-settings': true },
  }) : '';
  slot.innerHTML = `
    <div class="agents-detail-gateway-status">
      <span class="agents-detail-gateway-dot ${running ? 'is-on' : 'is-off'}"></span>
      <span class="agents-detail-gateway-text">${escapeHtml(statusText)}</span>
      ${settingsButton}
    </div>`;
  const btn = slot.querySelector('[data-agent-gateway-settings]');
  if (!btn) return;
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    window.CogSeedRunCenterSettings?.focusAnchor?.('gateways');
  });
}

/** Project directory setting for external coding agents (claude / codex).
 *  Stored in a local-only main-process config; each conversation copies
 *  the effective value on its first coding-agent dispatch. */
async function _renderAgentDetailProjectDir(agent) {  const section = document.getElementById('agents-detail-project-dir-section');
  const slot = document.getElementById('agents-detail-project-dir');
  if (!section || !slot) return;
  const cli = (agent.runtime?.kind === 'cli' || agent.runtime?.kind === 'p3394-gateway') ? agent.runtime.cli : '';
  const supportsProjectDir = typeof cliIsCodingAgent === 'function' && cliIsCodingAgent(cli);
  if (!supportsProjectDir) {
    section.style.display = 'none';
    slot.innerHTML = '';
    return;
  }
  section.style.display = '';
  slot.dataset.agentId = agent.agent_id;

  const canEdit = agent.source === 'custom';

  const renderInfo = (info) => {
    if (_selectedAgent?.id !== agent.agent_id || slot.dataset.agentId !== agent.agent_id) return;
    const mode = info?.mode === 'custom' ? 'custom' : 'workspace';
    const missing = mode === 'custom' && info.exists === false;
    const pathText = String(info?.path || info?.workspace_path || '');
    const badge = mode === 'custom'
      ? t('agents.project_dir_custom')
      : t('agents.project_dir_workspace');
    const status = missing ? t('agents.project_dir_missing') : badge;
    const cardClass = [
      'agent-project-dir-card',
      mode === 'workspace' ? 'is-workspace' : 'is-custom',
      missing ? 'is-missing' : '',
      canEdit ? '' : 'is-disabled',
    ].filter(Boolean).join(' ');
    slot.innerHTML = `
      <div class="${cardClass}">
        ${_agentUiIconHtml(missing ? 'warning' : 'folder-open', 'agent-project-dir-icon')}
        <div class="agent-project-dir-main">
          <div class="agent-project-dir-path" title="${escapeHtml(pathText)}">${escapeHtml(pathText)}</div>
          <div class="agent-project-dir-mode">${escapeHtml(status)}</div>
        </div>
        <div class="agent-project-dir-actions">
          ${typeof uiButton === 'function' ? uiButton({
            label: t('input.dir.change'),
            role: 'secondary',
            size: 'sm',
            icon: 'folder-open',
            disabled: !canEdit,
            attrs: { 'data-act': 'pick' },
          }) : ''}
          ${mode === 'custom' && typeof uiButton === 'function' ? uiButton({
            label: t('agents.project_dir_use_workspace'),
            role: 'ghost',
            size: 'sm',
            icon: 'undo',
            disabled: !canEdit,
            attrs: { 'data-act': 'reset' },
          }) : ''}
        </div>
      </div>`;
    const pickBtn = slot.querySelector('[data-act="pick"]');
    const resetBtn = slot.querySelector('[data-act="reset"]');
    const pick = async () => {
      if (!canEdit) return;
      try {
        const picked = await window.cogseed.invoke('common.pickDirectory', {
          title: t('agents.label_project_dir'),
        });
        if (!picked || picked.cancelled || !picked.path) return;
        const saved = await window.cogseed.invoke('agents.cliProjectDir.set', {
          agent_id: agent.agent_id,
          path: picked.path,
        });
        if (!saved || !saved.ok) {
          await uiAlert((saved && saved.error) || t('agents.project_dir_save_failed'));
          return;
        }
        renderInfo(saved.info);
      } catch (err) {
        await uiAlert((err && err.message) || t('agents.project_dir_save_failed'));
      }
    };
    pickBtn?.addEventListener('click', (e) => { e.stopPropagation(); pick(); });
    resetBtn?.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!canEdit) return;
      try {
        const saved = await window.cogseed.invoke('agents.cliProjectDir.set', {
          agent_id: agent.agent_id,
          path: '',
        });
        if (!saved || !saved.ok) {
          await uiAlert((saved && saved.error) || t('agents.project_dir_save_failed'));
          return;
        }
        renderInfo(saved.info);
      } catch (err) {
        await uiAlert((err && err.message) || t('agents.project_dir_save_failed'));
      }
    });
  };

  slot.innerHTML = `<div class="agent-project-dir-card is-loading">${_agentUiIconHtml('folder-open', 'agent-project-dir-icon')}<div class="agent-project-dir-main"><div class="agent-project-dir-path">${escapeHtml(t('common.loading'))}</div></div></div>`;
  try {
    const res = await window.cogseed.invoke('agents.cliProjectDir.get', { agent_id: agent.agent_id });
    if (!res || !res.ok || !res.info) throw new Error(res?.error || 'failed');
    renderInfo(res.info);
  } catch (err) {
    _agentsLog.warn('load agent project dir failed', err);
    slot.innerHTML = `<div class="agents-detail-placeholder">${escapeHtml(t('agents.project_dir_load_failed'))}</div>`;
  }
}

/** Render the detail-page avatar slot. Custom agents get a clickable avatar
 *  that opens the picker; builtin agents just show theirs read-only. Each
 *  picker change is sent as an `agents.update` IPC and the local cache is
 *  refreshed so the card grid reflects the new combo on next render. */
function _renderAgentDetailAvatar(agent) {
  const slot = document.getElementById('agents-detail-avatar');
  if (!slot) return;
  const isCommander = _isCommanderAgent(agent);
  const isCustom = agent.source === 'custom' && !_isAgentProfileMock(agent);
  const clickable = (isCustom || isCommander) && !_isExternalCliAgent(agent);
  const avatarHtml = clickable ? renderAvatarButtonHtml(agent.icon, agent.color, {
    seed: agent.agent_id, portraitOnly: true, avatarSize: 32,
    button: { label: t('avatar.change'), role: 'ghost', size: 'sm',
      className: 'agents-detail-avatar', attrs: { id: 'agent-detail-avatar-trigger', 'aria-haspopup': 'dialog' } },
  }) : renderAvatarHtml(agent.icon, agent.color, {
    size: 32,
    seed: agent.agent_id,
    clickable,
    extraClass: 'agents-detail-avatar',
  });
  slot.innerHTML = clickable
    ? `<span class="agents-detail-avatar-edit-wrap">${avatarHtml}<span class="agents-detail-avatar-edit-badge" aria-hidden="true">${_agentUiIconHtml('edit-pencil', 'agents-detail-avatar-edit-icon')}</span></span>`
    : avatarHtml;
  if (!clickable) return;
  const trigger = slot.querySelector('button');
  if (!trigger) return;
  trigger.title = t('avatar.change');
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isAvatarPickerOpenFor(trigger)) { closeAvatarPicker(); return; }
    const commanderIcon = (typeof COMMANDER_DEFAULT !== 'undefined' && COMMANDER_DEFAULT?.icon) || 'crown';
    const cur = isCommander
      ? { icon: commanderIcon, color: agent.color }
      : { icon: agent.icon, color: agent.color };
    const pickerOpts = isCommander
      ? { allowCommanderCombo: true, hideIcons: true, colorLabelKey: 'avatar.background_label' }
      : {};
    openAvatarPicker(trigger, cur, pickerOpts, async (next) => {
      // Optimistic in-place update — keeps the trigger element (and its
      // click handler) intact so the picker stays interactive.
      const nextIcon = isCommander ? commanderIcon : next.icon;
      agent.icon = nextIcon;
      agent.color = next.color;
      applyAvatarToElement(trigger.querySelector('.avatar-circle'), nextIcon, next.color, agent.agent_id);
      try {
        if (isCommander) {
          const res = await window.cogseed.invoke('prefs.setCommanderAvatar', { icon: nextIcon, color: next.color });
          if (res?.ok && res.avatar) {
            _commanderAgentAvatar = { icon: nextIcon, color: res.avatar.color };
            if (typeof setCommanderAvatarCache === 'function') setCommanderAvatarCache({ icon: nextIcon, color: res.avatar.color });
            if (_agentsCache) renderAgentsList(_agentsCache);
            if (typeof renderConversationList === 'function') renderConversationList();
            if (typeof renderProjectsSection === 'function') renderProjectsSection();
          }
        } else {
          const res = await window.cogseed.invoke('agents.update', {
            agent_id: agent.agent_id,
            updates: { icon: next.icon, color: next.color },
          });
          if (res?.ok && res.agent) {
            const cached = _agentsCache?.find((a) => a.agent_id === agent.agent_id);
            if (cached) { cached.icon = next.icon; cached.color = next.color; }
            if (_agentsCache) renderAgentsList(_agentsCache);
            window.dispatchEvent(new CustomEvent('cogseed:agent-avatar-changed', {
              detail: { agentId: agent.agent_id, icon: next.icon, color: next.color },
            }));
          }
        }
      } catch (err) {
        _agentsLog.warn(isCommander ? 'prefs.setCommanderAvatar failed' : 'agents.update avatar failed', err);
      }
    });
  });
}

/** Per-agent enable / disable button in the detail header.
 *  Clone-replace to drop any prior click handler bound to a stale
 *  agent id. The button label flips between "enable" and "disable"
 *  (whichever the click would do). */
function _renderAgentEnabledButton(agent) {
  const oldBtn = document.getElementById('agent-enabled-btn');
  if (!oldBtn) return;
  const enabled = agent.enabled !== false;
  const btn = oldBtn.cloneNode(true);
  oldBtn.parentNode.replaceChild(btn, oldBtn);
  btn.disabled = false;
  btn.textContent = enabled ? t('component.disable') : t('component.enable');
  btn.title = enabled ? t('component.toggle_disable_hint') : t('component.toggle_enable_hint');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { await _flipAgentEnabled(agent.id, !enabled); }
    finally { btn.disabled = false; }
  });
}


function _toggleAgentFieldEditable(on) {
  const nameEl = document.getElementById('agents-detail-name');
  const nameInput = document.getElementById('agents-detail-name-input');
  const descEl = document.getElementById('agents-detail-desc');
  const workflowEl = document.getElementById('agents-detail-workflow');
  if (nameEl) {
    nameEl.setAttribute('contenteditable', 'false');
    nameEl.classList.remove('is-editing');
    nameEl.hidden = !!on;
  }
  if (nameInput) {
    nameInput.hidden = !on;
    nameInput.classList.toggle('is-editing', on);
    nameInput.readOnly = !on;
    nameInput.setAttribute('aria-label', t('agent_modal.name'));
  }
  for (const el of [descEl, workflowEl]) {
    if (!el) continue;
    el.setAttribute('contenteditable', on ? 'plaintext-only' : 'false');
    el.classList.toggle('is-editing', on);
  }
}

async function toggleAgentEditMode() {
  if (!_selectedAgent) return;
  if (_isAgentProfileMock(_selectedAgent.id)) return;
  if (_agentEditing) {
    await _exitAgentEditMode();
  } else {
    await _enterAgentEditMode();
  }
}

async function _enterAgentEditMode() {
  const agentId = _selectedAgent?.id;
  if (!agentId) return;
  const request = ++_agentEditRequest;
  const account = typeof currentUserId === 'undefined' ? null : currentUserId;
  const generation = _agentAccountGeneration;
  const navigation = _agentUseNavigationEpoch;
  const isCurrent = () => request === _agentEditRequest && _agentEditing
    && _selectedAgent?.id === agentId && navigation === _agentUseNavigationEpoch
    && generation === _agentAccountGeneration
    && account === (typeof currentUserId === 'undefined' ? null : currentUserId);
  _agentEditing = true;
  if (_isCommanderAgent(_selectedAgent?.id)) {
    await _renderCommanderAgentDetail(true, { isCurrent });
    if (!isCurrent()) return;
    const chatCol = document.getElementById('agents-chat-col');
    if (chatCol) chatCol.style.display = 'none';
    return;
  }
  // Re-fetch to show raw workflow (not rendered markdown) for editing.
  const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}`);
  const data = await res.json();
  if (!isCurrent()) return;
  const agent = data.ok && data.agent ? { ...data.agent, source: _agentSource(data.agent.source) } : null;
  if (!agent) {
    _agentEditing = false;
    return;
  }
  if (!_canEnterAgentEditMode(agent)) {
    _agentEditing = false;
    return;
  }
  _renderAgentDetail(agent, true);
  // Bind the field blur-save before any further await: the form becomes
  // editable in _renderAgentDetail, and an early keystroke must not be lost
  // while the chat history loads.
  _bindAgentFieldSave();
  // External agents have no LLM-driven authoring. Marketplace installs in
  // the open-source build are memory-only edits. Both hide the edit chat.
  const isExternal = !!(agent.runtime?.kind === 'cli' || agent.runtime?.kind === 'p3394-gateway');
  const isMemoryOnly = !_canEditAgentDefinition(agent) && _canEditAgentMemory(agent);
  const chatCol = document.getElementById('agents-chat-col');
  if (chatCol) chatCol.style.display = (isExternal || isMemoryOnly) ? 'none' : '';
  if (!isExternal && !isMemoryOnly) {
    await _loadAgentChatHistory(agentId);
    if (!isCurrent()) return;
    setTimeout(() => { if (isCurrent()) document.getElementById('agents-chat-input')?.focus(); }, 50);
  } else if (isExternal) {
    setTimeout(() => { if (isCurrent()) document.getElementById('agents-detail-name-input')?.focus(); }, 50);
  }
  // Idempotent re-attach only for this editor's current ownership.
  if (isCurrent()) _bindAgentFieldSave();
}

async function _exitAgentEditMode() {
  ++_agentEditRequest;
  _agentEditing = false;
  // Abort any in-flight reply so the "done" button stops the stream immediately. The
  // agent chat controller is a singleton; leaving it pending also leaks the
  // streaming-button state into the next agent's edit panel.
  try { _agentChatCtrl?.abort(); } catch (_) { /* ignore */ }
  if (_isCommanderAgent(_selectedAgent?.id)) {
    clearTimeout(_agentFieldSaveTimer);
    _agentFieldSaveTimer = null;
    _pendingAgentField = null;
    document.getElementById('agents-chat-col').style.display = 'none';
    await _renderCommanderAgentDetail(false);
    await loadAgents(true);
    return;
  }
  // Flush any pending save and then re-render in readonly mode.
  // The Done button is the explicit commit point — validate name here so
  // a bad value alerts + reverts rather than silently lingering.
  await _flushAgentFieldSave({ validate: true });
  document.getElementById('agents-chat-col').style.display = 'none';
  const aid = _selectedAgent?.id;
  if (aid) {
    const res = await apiFetch(`/api/agents/${encodeURIComponent(aid)}`);
    const data = await res.json();
    if (data.ok && data.agent) _renderAgentDetail(data.agent, false);
  }
  await loadAgents(true);
}

function _bindAgentFieldSave() {
  const fields = [
    ['agents-detail-name-input', 'name', (el) => el.value],
    ['agents-detail-desc', 'description', (el) => el.innerText],
    ['agents-detail-workflow', 'workflow', (el) => el.innerText],
  ];
  for (const [id, field, readValue] of fields) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (el.dataset.bound === '1') continue;
    el.dataset.bound = '1';
    if (field === 'name' && typeof window.bindNameLimitControl === 'function') window.bindNameLimitControl(el);
    el.addEventListener('input', () => _scheduleAgentFieldSave(field, readValue(el)));
    el.addEventListener('blur', () => _flushAgentFieldSave());
  }
}

function _restoreAgentNameField() {
  const next = _selectedAgent?.name || '';
  const nameEl = document.getElementById('agents-detail-name');
  const nameInput = document.getElementById('agents-detail-name-input');
  if (nameEl) nameEl.textContent = next;
  if (nameInput) nameInput.value = next;
}

function _scheduleAgentFieldSave(field, value) {
  if (!_selectedAgent) return;
  if (_isAgentPlatformSource(_selectedAgent.source)) return;
  const agentId = _selectedAgent.id;
  const versionKey = _agentFieldVersionKey(agentId, field);
  const inputVersion = (_agentFieldInputVersions.get(versionKey) || 0) + 1;
  _agentFieldInputVersions.set(versionKey, inputVersion);
  _pendingAgentField = { field, value, agentId, versionKey, inputVersion };
  clearTimeout(_agentFieldSaveTimer);
  _agentFieldSaveTimer = setTimeout(_flushAgentFieldSave, 800);
}

let _pendingAgentField = null;
// `validate` is only true when the user explicitly commits (clicks "done" →
// `_exitAgentEditMode`). Typing-debounced and blur-triggered flushes pass
// false: a bad name silently skips the save (the DOM keeps the user's
// in-progress text) instead of popping a uiAlert mid-keystroke.
async function _flushAgentFieldSave({ validate = false } = {}) {
  clearTimeout(_agentFieldSaveTimer);
  _agentFieldSaveTimer = null;
  if (!_pendingAgentField || !_selectedAgent) return;
  const { field, value, agentId, versionKey, inputVersion } = _pendingAgentField;
  if (agentId !== _selectedAgent.id || versionKey !== _agentFieldVersionKey(agentId, field)) {
    _pendingAgentField = null;
    return;
  }
  if (field === 'name') {
    const blank = !String(value || '').trim();
    const hasWhitespace = /\s/.test(String(value || ''));
    const reserved = !hasWhitespace && _isReservedAgentName(value);
    // Native personal assistants are created under the display-name rule
    // (spaces and broader scripts); editing them must accept the same rule.
    // Everything else keeps the historical @-token charset.
    const selected = _agentsCache?.find((x) => x.agent_id === _selectedAgent?.id) || _selectedAgent;
    const personalAssistant = !!selected && selected.source !== 'marketplace'
      && selected.agent_id !== 'commander'
      && selected.interaction_mode !== 'management_only'
      && (!selected.runtime || selected.runtime.kind === 'in_process');
    const invalid = personalAssistant
      ? (!blank && (reserved || /[\/\\@&"'*\[\]]/.test(String(value || '').normalize('NFKC'))))
      : (hasWhitespace || (!reserved && !_isValidAgentNameCharset(value)));
    if (blank || reserved || invalid) {
      if (!validate) return;
      _pendingAgentField = null;
      await uiAlert(t(reserved ? 'agents.name_reserved' : 'agents.name_invalid'));
      _restoreAgentNameField();
      return;
    }
  }
  _pendingAgentField = null;
  const savedAgentId = agentId;
  const saveVersion = (_agentFieldSaveVersions.get(versionKey) || 0) + 1;
  _agentFieldSaveVersions.set(versionKey, saveVersion);
  const savedAccount = typeof currentUserId === 'undefined' ? null : currentUserId;
  const savedAccountGeneration = _agentAccountGeneration;
  const isCurrent = () => savedAccount === (typeof currentUserId === 'undefined' ? null : currentUserId)
    && savedAccountGeneration === _agentAccountGeneration
    && _agentFieldSaveVersions.get(versionKey) === saveVersion;
  const ownsInput = () => isCurrent() && _selectedAgent?.id === savedAgentId
    && _agentFieldInputVersions.get(versionKey) === inputVersion;
  try {
    const body = { [field]: value };
    const res = await apiFetch(`/api/agents/${encodeURIComponent(savedAgentId)}/update`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!isCurrent()) return;
    if (!data.ok) {
      // Surface duplicate-name / reserved-name with their localised messages
      // instead of the raw English server text.
      const localised = _agentCreateErrorMessage(data);
      throw new Error(localised || data.error || 'save failed');
    }
    if (field === 'name') {
      const nextName = data.agent?.name || String(value || '').trim();
      if (_selectedAgent?.id === savedAgentId) {
        _selectedAgent = { ..._selectedAgent, name: nextName };
        const nameEl = document.getElementById('agents-detail-name');
        const nameInput = document.getElementById('agents-detail-name-input');
        if (nameEl) nameEl.textContent = nextName;
        if (nameInput && ownsInput()) nameInput.value = nextName;
      }
      // Update known identity projections without reloading/selecting an
      // assistant, resetting history or retargeting a mounted draft.
      window.updatePersonalBotIdentityProjection?.(savedAgentId, nextName, { isCurrent });
    }
    // Eagerly refresh — name changes feed the chat-bubble @-mention regex
    // (`_buildMentionRe` reads `_agentsCache`); leaving the cache null until
    // the next picker open means freshly-typed `@<multi-word-name>` only
    // gets the fallback char class, which stops at the first whitespace.
    await loadAgents(true, { isCurrent });
    if (!isCurrent()) return;
    // Repaint the input-box recipient chip if it's bound to this agent —
    // its `name` field is a localStorage snapshot taken at picker time, so
    // without an explicit re-render the chip keeps showing the old name
    // until the next view switch.
    if (field === 'name' && typeof _renderRecipientChip === 'function') {
      try { _renderRecipientChip(); } catch (_) { /* non-fatal */ }
    }
  } catch (e) {
    if (!isCurrent()) return;
    _agentsLog.warn('save agent field failed', e);
    if (field === 'name') {
      if (!ownsInput()) return;
      await uiAlert(e.message || t('agents.create_failed'));
      if (ownsInput()) _restoreAgentNameField();
    }
  }
}

// ─── Create agent (modal-first, two tabs: Create / External) ───
//
// "Create" (default tab) — manual authoring of an in-process agent.
// The LLM-driven edit chat opens immediately on save so the workflow
// can be refined.
//
// "External" — bind a local CLI as the runtime. The CLI selector sits
// at the top (default "not selected"); selecting a CLI auto-fills
// name + description from
// CLI_DEFAULTS. The user can override either; subsequent CLI swaps
// only re-fill fields that still match the previous CLI's defaults
// (so a user-edited value is never clobbered).
//
// Track the last-applied CLI defaults so that "switch CLI → fields
// follow" can detect "did the user touch this field?". `null` =
// nothing applied yet (untouched-default state, or the "create" tab).

function _switchAgentTab(tab) {
  const tabs = document.querySelectorAll('#agent-modal-tabs [data-agent-tab]');
  tabs.forEach((el) => el.classList.toggle('is-active', el.dataset.agentTab === tab));
  const panels = document.querySelectorAll('#agent-modal [data-agent-panel]');
  panels.forEach((el) => el.classList.toggle('is-active', el.dataset.agentPanel === tab));
  const msgEl = document.getElementById('agent-form-msg');
  if (msgEl) { msgEl.textContent = ''; msgEl.className = 'form-msg'; }
  // 外接的确认按钮叫「接入」，创建的叫「确认」。
  const saveBtn = document.getElementById('agent-save-btn');
  if (saveBtn) saveBtn.textContent = t(tab === 'external' ? 'agent_modal.ext_confirm' : 'common.confirm');
  // 每次切到「外接」tab 都重新扫描并展示「正在扫描本机 CLI…」。之前
  // 扫描只发生在打开弹窗时一次，用户切换 tab 看到的总是早已就绪的
  // 结果 → 感知上像「没有扫描」。移到这里后，进入外接面板必然先短暂
  // 显示扫描态，再呈现真实探测结果。
  if (tab === 'external') {
    _refreshExternalCliSelector();
  }
  // 外接的卡片在扫描结束后才出现，不抢焦点；创建聚焦名称。
  if (tab !== 'external') setTimeout(() => document.getElementById('agent-name-input')?.focus(), 30);
}
window._switchAgentTab = _switchAgentTab;

/** 挂载 / 刷新「外接」tab 的 CLI 选择器：先清空 provider 选择，再以
 *  force 重扫（mountExternalCliSelect 内部会短暂显示「正在扫描本机
 *  CLI…」再替换为最终列表）。每次进入外接面板都会执行，让用户能亲
 *  眼看到本机探测正在发生，而不是直接拿到上次的缓存结果。 */
function _refreshExternalCliSelector() {
  _externalCliProviderSelect?.setValue('');
  const providerLoad = _loadExternalCliProviders().catch(() => []);
  // 名称 / 简介 / 模型供应商在选卡片之前置灰（2026-10-20 改版），高度不变。
  if (typeof mountExternalCliSelect === 'function') {
    mountExternalCliSelect((cli) => {
      _setExternalFieldsIdle(!cli);
      _applyExternalCliDefaults(cli);
      providerLoad.then(() => _renderExternalCliProviderSelect(cli, _getExternalCliProviderValue(cli)));
    }).catch(() => {});
  }
  const rescan = document.getElementById('agent-ext-rescan');
  if (rescan && typeof uiButton === 'function' && !rescan.dataset.wired) {
    rescan.dataset.wired = 'true';
    rescan.innerHTML = uiButton({ label: t('agent_modal.ext_rescan'), role: 'ghost', size: 'sm', icon: 'refresh', attrs: { 'data-ext-rescan': true } });
    if (typeof hydrateUiIcons === 'function') hydrateUiIcons(rescan);
    rescan.addEventListener('click', (e) => {
      if (!e.target.closest('[data-ext-rescan]')) return;
      e.preventDefault();
      _refreshExternalCliSelector();
    });
  }
  if (typeof _renderExternalPanelPeers === 'function') {
    void _renderExternalPanelPeers();
  }
}

/** 「外接」tab 的「已接入节点」管理区：展示统一注册表快照（全部已注册
 *  P3394 节点，含自研网关/远端 peer），提供 移除（revoke：清注册表+投影
 *  +停托管网关）与 停用/启用（disable/enable）。数据来自与 CLI 选择器
 *  同一次 p3394.external.list 往返的 peers 快照（不额外拉 IPC）。 */
async function _renderExternalPanelPeers() {
  // 第二期迁移（设计 5.2）：外接节点名册整体迁入侧边栏「智能体总览」
  // Dashboard（启停/停用/移除/添加远端节点都在那边）。创建弹窗里保留
  // 一个跳转入口，避免两处维护同一份节点管理逻辑。
  const slot = document.getElementById('agent-ext-peers');
  if (!slot) return;
  // 2026-10-20 改版：底部一行说明 + 入口，不再占一整块。
  slot.innerHTML = `
    <div class="agents-ext-peers-moved">
      <span>${escapeHtml(t('agent_modal.ext_manage_note'))}</span>
      ${typeof uiButton === 'function' ? uiButton({
        label: t('agents.peers.open_dashboard'),
        role: 'ghost',
        size: 'sm',
        iconEnd: 'arrow-right',
        attrs: { id: 'agent-ext-peers-open-dashboard' },
      }) : ''}
    </div>`;
  const openBtn = slot.querySelector('#agent-ext-peers-open-dashboard');
  if (openBtn) {
    openBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      if (typeof closeAgentModal === 'function') closeAgentModal();
      if (typeof window.setView === 'function') window.setView('run-center', undefined, { runCenterView: 'agents' });
    });
  }
}

// Track which CLI defaults are currently reflected in the External-tab
// inputs. When a user types over a default, the field key drops out of
// this set so subsequent CLI swaps don't overwrite the typed value.
let _extActiveCli = null;
let _extDefaultFieldsAtMount = { name: false, desc: false };

/** Decide whether a current `name` value still counts as "the default
 *  for `defaultName`" — meaning a CLI swap should overwrite it. We
 *  recognise the bare default plus the dedup-style suffixes a user
 *  is likely to add when fighting the name-taken error: "ClaudeCode",
 *  "ClaudeCode2", "ClaudeCode-2", "ClaudeCode(2)", etc. Anything
 *  with non-digit text after the default ("ClaudeCodePro") counts as
 *  user-edited and is kept. */
function _isDefaultlikeName(value, defaultName) {
  if (!value) return true;
  if (!defaultName) return false;
  if (value === defaultName) return true;
  const escaped = defaultName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('^' + escaped + '\\s*(?:[-_]\\s*)?(?:\\(\\s*\\d+\\s*\\)|\\d+)$');
  return re.test(value);
}

function _applyExternalCliDefaults(cliType, { force = false } = {}) {
  const defaults = (typeof getCliDefaults === 'function') ? getCliDefaults(cliType) : null;
  const nameEl = document.getElementById('agent-ext-name-input');
  const descEl = document.getElementById('agent-ext-desc-input');
  if (!nameEl || !descEl) return;

  const lang = (typeof getLang === 'function') ? getLang() : 'en';
  const localizedDesc = defaults ? pickDesc(defaults, lang) : '';
  const targetName = defaults ? defaults.name : '';
  const targetDesc = localizedDesc;

  // Decide per field whether to overwrite. The two checks are independent —
  // a user who edits the name but leaves the description alone keeps their
  // name and gets a refreshed description. "Default-like name" also covers
  // dedup suffixes like "ClaudeCode2" (added to dodge name-taken errors).
  const prev = (typeof getCliDefaults === 'function') ? getCliDefaults(_extActiveCli) : null;
  const prevDescLocalized = prev ? pickDesc(prev, lang) : '';

  const nameUntouched = force || _isDefaultlikeName(nameEl.value, prev?.name);
  const descUntouched = force
    || descEl.value === ''
    || (prev && descEl.value === prevDescLocalized);

  if (cliType === null) {
    // Reverted to "not selected" — only clear fields that still hold
    // the previous CLI's defaults. Keep user-typed text.
    if (nameUntouched) nameEl.value = '';
    if (descUntouched) descEl.value = '';
  } else {
    if (nameUntouched) nameEl.value = targetName;
    if (descUntouched) descEl.value = targetDesc;
  }
  _extActiveCli = cliType;
}

let _agentCreateModalController = null;

function _getAgentCreateModalController() {
  if (_agentCreateModalController || typeof uiModalController !== 'function') {
    return _agentCreateModalController;
  }
  const overlay = document.getElementById('agent-modal');
  const dialog = overlay?.querySelector('[role="dialog"]');
  if (!overlay || !dialog) return null;
  _agentCreateModalController = uiModalController({
    overlay,
    dialog,
    initialFocus: '#agent-modal-tabs .is-active',
    fallbackFocus: '#create-agent-btn',
  });
  return _agentCreateModalController;
}

function openAgentModal(options = {}) {
  const requestedTab = typeof options === 'string' ? options : options?.initialTab;
  const initialTab = requestedTab === 'external' ? 'external' : 'create';
  const modal = document.getElementById('agent-modal');
  const msgEl = document.getElementById('agent-form-msg');
  msgEl.textContent = '';
  msgEl.className = 'form-msg';

  // Reset both panels' inputs.
  const nameInput = document.getElementById('agent-name-input');
  const descInput = document.getElementById('agent-desc-input');
  const extName = document.getElementById('agent-ext-name-input');
  const extDesc = document.getElementById('agent-ext-desc-input');
  if (nameInput) nameInput.value = '';
  if (descInput) descInput.value = '';
  if (extName) extName.value = '';
  if (extDesc) extDesc.value = '';
  _extActiveCli = null;
  _extDefaultFieldsAtMount = { name: true, desc: true };
  if (typeof window.bindNameLimitControl === 'function') {
    window.bindNameLimitControl(nameInput);
    window.bindNameLimitControl(extName);
  }

  // Wire tabs (idempotent).
  const tabBar = document.getElementById('agent-modal-tabs');
  if (tabBar && !tabBar.dataset.wired) {
    tabBar.querySelectorAll('[data-agent-tab]').forEach((btn) => {
      btn.addEventListener('click', () => _switchAgentTab(btn.dataset.agentTab));
    });
    tabBar.dataset.wired = '1';
  }
  _switchAgentTab(initialTab);

  const controller = _getAgentCreateModalController();
  if (controller) controller.open(document.activeElement);
  else {
    modal.hidden = false;
    modal.classList.add('open');
    if (initialTab !== 'external') setTimeout(() => document.getElementById('agent-name-input')?.focus(), 50);
  }
}
window.openAgentModal = openAgentModal;

function closeAgentModal() {
  const modal = document.getElementById('agent-modal');
  const controller = _getAgentCreateModalController();
  if (controller?.isOpen()) controller.close('close');
  else {
    modal.classList.remove('open');
    modal.hidden = true;
  }
}
window.closeAgentModal = closeAgentModal;

async function saveAgentModal() {
  const msgEl = document.getElementById('agent-form-msg');
  const activeTab = document.querySelector('#agent-modal-tabs .is-active')?.dataset.agentTab || 'create';
  if (activeTab === 'external') return _saveExternalAgent({ msgEl });
  return _saveCreateAgent({ msgEl });
}
window.saveAgentModal = saveAgentModal;

async function _saveCreateAgent({ msgEl }) {
  const rawName = document.getElementById('agent-name-input').value;
  const name = rawName.trim();
  const description = document.getElementById('agent-desc-input').value.trim();

  if (!name) {
    msgEl.textContent = t('agents.input_name_needed');
    msgEl.className = 'form-msg err';
    document.getElementById('agent-name-input').focus();
    return;
  }
  const hasWhitespace = /\s/.test(rawName);
  const reserved = !hasWhitespace && _isReservedAgentName(name);
  if (hasWhitespace || (!reserved && !_isValidAgentNameCharset(rawName))) {
    msgEl.textContent = t('agents.name_invalid');
    msgEl.className = 'form-msg err';
    document.getElementById('agent-name-input').focus();
    return;
  }
  if (reserved) {
    msgEl.textContent = t('agents.name_reserved');
    msgEl.className = 'form-msg err';
    document.getElementById('agent-name-input').focus();
    return;
  }
  if (!description) {
    msgEl.textContent = t('agents.input_desc_needed');
    msgEl.className = 'form-msg err';
    document.getElementById('agent-desc-input').focus();
    return;
  }

  const outputFormat = 'auto';

  const startedAt = performance.now();
  if (window.Monitor) (() => {})('agent_create_submit', { agent_type: 'default', output_format: outputFormat });
  try {
    // Leave the icon unset so the immediately-started agent authoring model
    // can choose semantically from the controlled catalog. The renderer's
    // legacy seed fallback covers the brief pre-authoring state.
    const body = { name, description, category: 'general' };
    const res = await apiFetch('/api/agents/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok || !data.agent) {
      msgEl.textContent = _agentCreateErrorMessage(data) || t('agents.create_failed');
      msgEl.className = 'form-msg err';
      if (window.Monitor) {
        (() => {})('agent_create_result', {
          result: 'failure',
          agent_type: 'default',
          output_format: outputFormat,
          duration_ms: Math.round(performance.now() - startedAt),
          error_code: data.code || '',
        });
        (() => {})('agent_create', {
          agent_type: 'default',
          output_format: outputFormat,
          error_type: 'api',
          error_code: data.code || '',
          error_message: data.error || 'unknown',
        });
      }
      return;
    }
    if (window.Monitor) (() => {})('agent_create_result', {
      result: 'success',
      agent_id: data.agent.agent_id,
      agent_type: 'default',
      output_format: outputFormat,
      duration_ms: Math.round(performance.now() - startedAt),
    });
    closeAgentModal();
    setView('agents');
    await loadAgents(true);
    await _showAgentsDetailView(data.agent.agent_id);
    await _enterAgentEditMode();
    const seed = t('agents.seed_workflow_model', { name, description });
    await _autoSendAgentChat(t('agents.seed_workflow'), { model_text: seed });
  } catch (e) {
    msgEl.textContent = t('agents.network_error', { reason: e.message || e });
    msgEl.className = 'form-msg err';
    if (window.Monitor) {
      (() => {})('agent_create_result', {
        result: 'failure',
        agent_type: 'default',
        output_format: outputFormat,
        duration_ms: Math.round(performance.now() - startedAt),
      });
      (() => {})('agent_create', {
        agent_type: 'default',
        output_format: outputFormat,
        error_type: 'network',
        error_message: e.message || String(e),
      });
    }
  }
}

async function _saveExternalAgent({ msgEl }) {
  const cli = (typeof getExternalCliValue === 'function') ? getExternalCliValue() : null;
  const rawName = document.getElementById('agent-ext-name-input').value;
  const name = rawName.trim();
  const desc = document.getElementById('agent-ext-desc-input').value.trim();

  if (!cli) {
    msgEl.textContent = t('agents.ext_cli_needed');
    msgEl.className = 'form-msg err';
    return;
  }
  if (!name) {
    msgEl.textContent = t('agents.input_name_needed');
    msgEl.className = 'form-msg err';
    document.getElementById('agent-ext-name-input').focus();
    return;
  }
  const hasWhitespace = /\s/.test(rawName);
  const reserved = !hasWhitespace && _isReservedAgentName(name);
  if (hasWhitespace || (!reserved && !_isValidAgentNameCharset(rawName))) {
    msgEl.textContent = t('agents.name_invalid');
    msgEl.className = 'form-msg err';
    document.getElementById('agent-ext-name-input').focus();
    return;
  }
  if (reserved) {
    msgEl.textContent = t('agents.name_reserved');
    msgEl.className = 'form-msg err';
    document.getElementById('agent-ext-name-input').focus();
    return;
  }
  if (!desc) {
    msgEl.textContent = t('agents.input_desc_needed');
    msgEl.className = 'form-msg err';
    document.getElementById('agent-ext-desc-input').focus();
    return;
  }

  const startedAt = performance.now();
  if (window.Monitor) (() => {})('agent_create_submit', { agent_type: 'p3394', cli });
  // P3394 方式外接：先创建智能体记录，再拉起该 CLI 的受管 P3394 网关。
  // 顺序不能反：先起网关会立即收到 hello → 自动投影用默认名抢先创建，
  // 用户命名的同名智能体反而被 "已占用" 拒绝（时序竞态，曾产生双卡）。
  // 先建记录后，投影的 existing_agent 分支会复用本记录，不再重复创建。
  try {
    const entries = await window.loadLocalCliEntries({ force: true });
    const detected = entries.find((e) => e && e.type === cli);
    const body = {
      name,
      description: desc,
      // P3394 外接智能体：每一轮对话都通过桥与受管网关节点协作。
      icon: 'code', color: 'sage',
      runtime: { kind: 'p3394-gateway', cli },
      category: 'general',
    };
    // 模型供应商（仅 Claude Code / Codex；留空用 CLI 自己的配置）——唤醒时由 p3394-wake-dispatcher 读取。
    body.runtime = withCliProviderSelection(body.runtime, _getExternalCliProviderValue(cli));
    const res = await apiFetch('/api/agents/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok || !data.agent) {
      msgEl.textContent = _agentCreateErrorMessage(data) || t('agents.create_failed');
      msgEl.className = 'form-msg err';
      if (window.Monitor) {
        (() => {})('agent_create_result', {
          result: 'failure',
          agent_type: 'cli',
          cli,
          duration_ms: Math.round(performance.now() - startedAt),
          error_code: data.code || '',
        });
        (() => {})('agent_create', {
          agent_type: 'cli',
          cli,
          error_type: 'api',
          error_code: data.code || '',
          error_message: data.error || 'unknown',
        });
      }
      return;
    }
    const agentId = data.agent.agent_id;
    // 记录已创建，再启动网关。网关 hello 触发自动投影时会复用上面的
    // 记录（team-projection 的 existing_agent 分支），不会重复创建默认名。
    let started;
    try {
      started = await window.cogseed.invoke('p3394.external.start', {
        cli,
        alias: name,
        ...(detected && detected.path ? { binPath: detected.path } : {}),
      });
    } catch (startErr) {
      // 网关启动调用本身抛异常：回滚刚创建的记录，避免留下半成品。
      try { await apiFetch(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' }); } catch { /* best effort */ }
      msgEl.textContent = t('agents.network_error', { reason: startErr.message || startErr });
      msgEl.className = 'form-msg err';
      if (window.Monitor) {
        (() => {})('agent_create_result', {
          result: 'failure',
          agent_type: 'p3394',
          cli,
          duration_ms: Math.round(performance.now() - startedAt),
        });
      }
      return;
    }
    if (!started || !started.ok) {
      // 网关启动失败（脚本缺失 / 注册超时等）：回滚刚创建的记录。投影
      // 映射可能残留指向已删除记录（已有投射记录时节点 hello 不再重建
      // 卡片），属低频边界，后续可清理投影文件恢复。
      try { await apiFetch(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' }); } catch { /* best effort */ }
      msgEl.textContent = t('agents.p3394_gateway_start_failed', {
        reason: (started && started.error) || 'unknown',
      });
      msgEl.className = 'form-msg err';
      if (window.Monitor) {
        (() => {})('agent_create_result', {
          result: 'failure',
          agent_type: 'p3394',
          cli,
          duration_ms: Math.round(performance.now() - startedAt),
          error_code: (started && started.error) || '',
        });
      }
      return;
    }
    if (window.Monitor) (() => {})('agent_create_result', {
      result: 'success',
      agent_id: agentId,
      agent_type: 'p3394',
      cli,
      duration_ms: Math.round(performance.now() - startedAt),
    });
    closeAgentModal();
    setView('agents');
    await loadAgents(true);
    // External agents go straight to the detail view but skip the LLM
    // edit-chat — there's nothing to author. The user can still rename
    // or reword the description through the inline name/desc editors.
    await _showAgentsDetailView(agentId);
  } catch (e) {
    msgEl.textContent = t('agents.network_error', { reason: e.message || e });
    msgEl.className = 'form-msg err';
    if (window.Monitor) {
      (() => {})('agent_create_result', {
        result: 'failure',
        agent_type: 'p3394',
        cli,
        duration_ms: Math.round(performance.now() - startedAt),
      });
      (() => {})('agent_create', {
        agent_type: 'p3394',
        cli,
        error_type: 'network',
        error_message: e.message || String(e),
      });
    }
  }
}

/** Normalise IPC-shim error replies into a user-facing message. The
 *  backend tags duplicate-name / reserved-name failures with a `code`
 *  so we surface the localised string instead of the raw "agent name
 *  ... is already in use" English text. */
function _agentCreateErrorMessage(data) {
  if (!data) return '';
  const code = data.code;
  if (code === 'E_AGENT_CLI_TAKEN') return t('agents.cli_taken');
  if (code === 'E_AGENT_NAME_TAKEN') return t('agents.name_taken');
  if (code === 'E_AGENT_NAME_RESERVED') return t('agents.name_reserved');
  if (code === 'E_AGENT_NAME_INVALID') return t('agents.name_invalid');
  if (code === 'E_AGENT_NAME_TOO_LONG') return t('agents.name_too_long');
  return data.error || '';
}

async function _autoSendAgentChat(content, extraBody) {
  if (!_selectedAgent) return;
  const container = document.getElementById('agents-chat-messages');
  if (!container) return;
  // Only auto-seed when the chat is empty (fresh agent).
  const existing = container.querySelectorAll('.chat-message');
  if (existing.length > 0) return;
  _ensureAgentChatController();
  await _agentChatCtrl.send(content, extraBody);
}

async function deleteSelectedAgent() {
  if (!_selectedAgent) return;
  if (_isCommanderAgent(_selectedAgent.id)) return;
  if (_isAgentProfileMock(_selectedAgent.id)) return;
  const isMarketplace = _isAgentPlatformSource(_selectedAgent.source);
  if (isMarketplace && !false) return;
  const agentId = _selectedAgent.id;
  if (!(await uiConfirm(t('agents.delete_confirm', { name: _selectedAgent.name || agentId })))) return;
  if (window.Monitor) (() => {})('agent_delete', { agent_id: agentId });
  try {
    const data = isMarketplace
      ? await window.cogseed.invoke('agents.builtin.delete', { agent_id: agentId })
      : await (await apiFetch(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' })).json();
    if (!data.ok) throw new Error(data.error || t('agents.delete_failed'));
    _selectedAgent = null; _agentEditing = false;
    document.getElementById('agents-chat-col').style.display = 'none';
    document.getElementById('agents-detail-content').style.display = 'none';
    _showAgentsGridView();
    await loadAgents(true);
    await loadConversations();
  } catch (e) {
    await uiAlert(t('agents.delete_failed_with', { reason: e.message || e }));
  }
}

// ─── Agent inline edit chat ───

let _agentChatCtrl = null;
let _agentEditAttachmentsBound = false;

function _agentEditAttachmentCid(agentId) {
  return agentId ? `agent-edit-${agentId}` : '';
}

function _bindAgentEditAttachments() {
  if (_agentEditAttachmentsBound) return;
  _agentEditAttachmentsBound = true;
  const btn = document.getElementById('agents-chat-attach-btn');
  const area = document.querySelector('.agents-chat-input-area');
  const input = document.getElementById('agents-chat-input');
  const currentCid = () => _agentEditAttachmentCid(_selectedAgent?.id || '');
  if (btn) {
    btn.addEventListener('click', async () => {
      const cid = currentCid();
      if (cid) await _chatAttachPickAndUpload(cid, 'picker');
    });
  }
  if (area) {
    area.addEventListener('dragover', (e) => {
      const hasFiles = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length;
      const hasInternal = e.dataTransfer && Array.from(e.dataTransfer.types || []).includes(COGSEED_FILE_DRAG_MIME);
      if (!hasFiles && !hasInternal) return;
      e.preventDefault();
      area.classList.add('drag-over');
    });
    area.addEventListener('dragleave', () => area.classList.remove('drag-over'));
    area.addEventListener('drop', async (e) => {
      const cid = currentCid();
      if (!cid) return;
      const internal = _chatAttachInternalDragItems(e.dataTransfer);
      if (internal.length) {
        e.preventDefault();
        area.classList.remove('drag-over');
        await _chatAttachImportPaths(cid, internal, 'internal_drop');
        return;
      }
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        e.preventDefault();
        area.classList.remove('drag-over');
        await _chatAttachUpload(cid, e.dataTransfer.files, 'drop');
      }
    });
  }
  if (input) {
    input.addEventListener('paste', async (e) => {
      if (!e.clipboardData || !e.clipboardData.files || !e.clipboardData.files.length) return;
      const cid = currentCid();
      if (!cid) return;
      e.preventDefault();
      await _chatAttachUpload(cid, e.clipboardData.files, 'paste');
    });
  }
}

async function _buildAgentEditChatExtraBody(_content, agentId, state) {
  const cid = _agentEditAttachmentCid(agentId);
  const items = _chatAttachList(cid);
  if (!items.length) return undefined;
  if (items.some((a) => a.status === 'uploading')) {
    await uiAlert(t('chat.attach_still_uploading'));
    return null;
  }
  const attachments = items.filter((a) => a.status !== 'error').map((a) => a.name);
  if (!attachments.length) return undefined;
  if (state && (state.pending || state.hasQueue)) {
    await uiAlert(t('chat.attach_queue_blocked'));
    return null;
  }
  _chatAttachClear(cid);
  return { attachments, attachment_cid: cid };
}

function _ensureAgentChatController() {
  if (_agentChatCtrl) return _agentChatCtrl;
  _bindAgentEditAttachments();
  _agentChatCtrl = createChatController({
    historyEl: 'agents-chat-messages',
    inputEl: 'agents-chat-input',
    sendBtnEl: 'agents-chat-send-btn',
    getCurrentId: () => _selectedAgent?.id || null,
    historyEndpoint: (id) => `/api/agents/${encodeURIComponent(id)}/chat`,
    streamEndpoint: (id) => `/api/agents/${encodeURIComponent(id)}/chat/send/stream`,
    clearEndpoint: (id) => `/api/agents/${encodeURIComponent(id)}/chat`,
    features: { archive: false, scrollPin: true, queue: true },
    queue: {
      keyPrefix: 'agent',
      panelId: 'agents-chat-queue',
      listId: 'agents-chat-queue-list',
      countId: 'agents-chat-queue-count',
    },
    hooks: {
      buildExtraBody: _buildAgentEditChatExtraBody,
      async onFinal(ev, msgEl, id) {
        // Agent edit chat may have rewritten name / description / workflow;
        // the `updated` object on the final event carries the diff.
        if (ev.updated && Object.keys(ev.updated).length) {
          try {
            const freshRes = await apiFetch(`/api/agents/${encodeURIComponent(id)}`);
            const freshData = await freshRes.json();
            if (freshData.ok && freshData.agent && _selectedAgent?.id === id) {
              _selectedAgent.name = freshData.agent.name;
              _renderAgentDetail(freshData.agent, true);
              _agentsCache = null;
              await loadAgents(true);
              // Repaint the chat input recipient chip in case its bound
              // agent was the one just renamed by the edit chat.
              if (typeof _renderRecipientChip === 'function') {
                try { _renderRecipientChip(); } catch (_) { /* non-fatal */ }
              }
            }
          } catch (e) {
            _agentsLog.warn('refresh after updated fields failed', e);
          }
        }
      },
    },
  });
  return _agentChatCtrl;
}

async function _loadAgentChatHistory(agentId) {
  _ensureAgentChatController();
  await _agentChatCtrl.loadHistory();
  await _chatAttachRefreshFromServer(_agentEditAttachmentCid(agentId));
  // Custom empty-state message for fresh agents — controller's default is
  // "no messages..."; replace it with an agent-specific prompt when empty.
  const container = document.getElementById('agents-chat-messages');
  const empty = container?.querySelector('.empty');
  const defaultEmptyText = t('chat.empty');
  if (empty && (empty.textContent === defaultEmptyText || empty.textContent.includes('无对话记录') || empty.textContent.includes('No messages'))) {
    empty.textContent = t('agents.edit_chat_empty');
  }
}

async function clearAgentChat() {
  if (!_selectedAgent) return;
  if (!(await uiConfirm(t('agents.clear_confirm')))) return;
  _ensureAgentChatController();
  await _agentChatCtrl.clear();
}

// ─── "Use" flow: preselect in the Commander composer ───

/**
 * Select an agent in the Commander tab and wait for the user's next message.
 */
/** 进入新任务后把示例作为第一条消息直接发出（详情弹窗里点示例，spec FR-008）。 */
function _sendNewChatInitialMessage(text, isCurrent = () => true) {
  const message = String(text || '').trim();
  if (!message) return;
  setTimeout(() => {
    if (!isCurrent()) return;
    const input = document.getElementById('new-chat-input');
    if (!input) return;
    input.value = message;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    if (typeof handleNewChatSubmit === 'function') handleNewChatSubmit();
  }, 80);
}

// Each explicit Use owns its pending navigation; another Use or a changed
// page/draft context makes its asynchronous completion obsolete.
let _agentUseRequest = 0;
// Observe navigation even before Use has registered directory/history reads.
// A round-trip to the same context must never revive a pending Use or example.
let _agentUseNavigationEpoch = 0;
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('cogseed:view-changed', () => { ++_agentUseNavigationEpoch; });
}
async function useAgent(agentId, initialMessage) {
  const request = ++_agentUseRequest;
  const startedEpoch = _agentUseNavigationEpoch;
  const useOwner = typeof currentUserId === 'undefined' ? null : currentUserId;
  const navigationKey = () => JSON.stringify([
    typeof currentView === 'undefined' ? null : currentView,
    typeof currentCid === 'undefined' ? null : currentCid,
    window.getNewChatSpaceId?.() || null,
    typeof getChatRecipient === 'function' ? getChatRecipient('new-chat') : null,
  ]);
  const startedAt = navigationKey();
  let withdrawn = false;
  const isCurrent = () => {
    if (request !== _agentUseRequest
      || startedEpoch !== _agentUseNavigationEpoch
      || useOwner !== (typeof currentUserId === 'undefined' ? null : currentUserId)
      || startedAt !== navigationKey()) withdrawn = true;
    return !withdrawn;
  };
  const sendInitialMessage = () => {
    // Use intentionally changes navigation. The delayed send belongs to the
    // committed destination, not the context captured before that change.
    const committedAt = navigationKey();
    const committedEpoch = _agentUseNavigationEpoch;
    _sendNewChatInitialMessage(initialMessage, () => request === _agentUseRequest
      && committedEpoch === _agentUseNavigationEpoch
      && useOwner === (typeof currentUserId === 'undefined' ? null : currentUserId)
      && committedAt === navigationKey());
  };
  if (_isAgentProfileMock(agentId)) return;
  if (_isCommanderAgent(agentId)) {
    _agentsLog.info('use commander');
    _agentsTrackClick('agent_use', {
      agent_id: _COMMANDER_AGENT_ID,
    });
    if (typeof window.prepareTaskConversation === 'function') {
      const context = window.getPersonalBotResourceContext?.();
      if (window.prepareTaskConversation('commander', context?.spaceId || null) !== true) {
        await uiAlert(t('personal_bot.binding_unavailable'));
        return;
      }
    } else {
      setView('new-chat');
      if (typeof setChatRecipient === 'function') setChatRecipient('new-chat', { kind: 'commander' });
    }
    if (typeof setChatUseSelection === 'function') setChatUseSelection('new-chat', null, { focus: false });
    setTimeout(() => {
      document.getElementById('new-chat-input')?.focus();
    }, 50);
    sendInitialMessage();
    return;
  }
  try {
    const aRes = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}`);
    const aData = await aRes.json();
    if (!isCurrent()) return;
    if (!aData.ok || !aData.agent) throw new Error(aData.error || t('agents.agent_not_found'));
    const agent = aData.agent;
    if (agent.enabled === false || agent.interaction_mode === 'management_only') return;
    _agentsLog.info('use agent', { agent_id: agentId });
    _agentsTrackClick('agent_use', {
      agent_id: agentId,
    });

    if (typeof personalBotEligible === 'function' && personalBotEligible(agent)) {
      const result = await window.cogseed.invoke('personal_bot.add_to_shelf', { agentId });
      if (!isCurrent()) return;
      if (!result?.ok) throw new Error(result?.error || t('personal_bot.create_open_failed'));
      // Refresh identity data without retargeting a mounted draft mid-request.
      await window.loadPersonalBotDirectory?.(agentId, { retargetDraft: false, isCurrent });
      if (!isCurrent()) return;
      if (window.prepareTaskConversation?.(agentId, window.getNewChatSpaceId?.() || null) !== true) {
        throw new Error(t('personal_bot.create_open_failed'));
      }
      setChatRecipient('new-chat', { kind: 'agent', id: agentId, name: agent.name || agent.agent_id });
      sendInitialMessage();
      return;
    }
    setView('new-chat');
    setChatRecipient('new-chat', {
      kind: 'agent',
      id: agentId,
      name: agent.name || agent.agent_id,
    });
    if (typeof setChatUseSelection === 'function') setChatUseSelection('new-chat', null, { focus: false });
    setTimeout(() => {
      document.getElementById('new-chat-input')?.focus();
    }, 50);
    sendInitialMessage();
  } catch (e) {
    if (!isCurrent()) return;
    const reason = e instanceof Error ? e.message : String(e || t('common.unknown_error'));
    await uiAlert(t('agents.launch_failed', { reason }));
  }
}

async function useSkill(skillId, skillName, initialMessage) {
  const request = ++_agentUseRequest;
  const epoch = _agentUseNavigationEpoch;
  const account = typeof currentUserId === 'undefined' ? null : currentUserId;
  const selected = window.getPersonalBotShellContext?.().selected;
  const binding = typeof currentCid === 'string' ? window.getPersonalBotConversationBinding?.(currentCid) : null;
  const resourceContext = window.getPersonalBotResourceContext?.();
  const spaceId = selected?.agent_id && binding?.agentId === selected.agent_id ? binding.spaceId || null
    : selected?.agent_id && resourceContext?.agentId === selected.agent_id ? resourceContext.spaceId || null : null;
  const liveStatus = await window.cogseed.invoke(
    'marketplace.refreshContentStatus', { kind: 'skill', id: skillId },
  ).catch(() => null);
  if (request !== _agentUseRequest || epoch !== _agentUseNavigationEpoch
    || account !== (typeof currentUserId === 'undefined' ? null : currentUserId)
    || (selected?.agent_id || '') !== (window.getPersonalBotShellContext?.().selected?.agent_id || '')) return;
  if (liveStatus && liveStatus.disabled === true) return;
  if (typeof _skillsCache !== 'undefined'
      && _skillsCache?.some((s) => s.id === skillId && (s.enabled === false
        || (!liveStatus && s.source === 'marketplace' && HubContentStatus.isHubContentDisabled(s))))) return;
  // Open-tier skills (external packages / global folders) live in their own
  // cache; a disabled one must not run from its card's play button either.
  if (typeof _openSkillsCache !== 'undefined' && Array.isArray(_openSkillsCache)
      && _openSkillsCache.some((s) => s.id === skillId && (s.enabled === false
        || (!liveStatus && s.source === 'marketplace' && HubContentStatus.isHubContentDisabled(s))))) return;
  // Skill "use" flow: navigate to the new-chat page with the skill
  // pre-selected and wait for user input.
  _agentsLog.info('use skill', { skill_id: skillId, skill_name: skillName || skillId });
  _agentsTrackClick('skill_use', {
    skill_id: skillId,
  });
  if (selected?.agent_id) {
    if (selected.enabled === false || window.prepareTaskConversation?.(selected.agent_id, spaceId) !== true) {
      await uiAlert(t('personal_bot.binding_unavailable'));
      return;
    }
  } else if (resourceContext?.agentId === 'commander') {
    if (window.prepareTaskConversation?.('commander', resourceContext.spaceId || null) !== true) {
      await uiAlert(t('personal_bot.binding_unavailable'));
      return;
    }
  } else {
    setView('new-chat');
    if (typeof setChatRecipient === 'function') setChatRecipient('new-chat', { kind: 'commander' });
  }
  setChatUseSelection('new-chat', { kind: 'skill', id: skillId, name: skillName || skillId });
  setTimeout(() => document.getElementById('new-chat-input')?.focus(), 50);
  _sendNewChatInitialMessage(initialMessage);
}

// ─── Agent picker (one-shot, works on both new-chat and conversation) ───
// Selecting an agent immediately fires a send with the agent's workflow
// auto-injected on the backend. The selection does NOT persist — the user
// picks an agent each time they need one.

// Place popover above the **input area** (not just the anchor button) so
// it never covers the textarea — the toolbar buttons sit at the bottom of
// the input area, and computing "above" from the button alone meant the
// popover's bottom edge landed on top of the textarea above. We look for
// any chat-input wrapper / area ancestor (main conv, new-chat, skill-edit,
// agent-edit) and use its top as the "above" reference, falling back to
// the anchor's own rect for unrelated anchors.
const _INPUT_AREA_CLASS_RE = /(?:^|\s)(?:chat|new-chat|skills-chat|agents-chat)-input-(?:wrapper|area)(?:\s|$)/;
function _findInputAreaTop(anchorEl) {
  let cur = anchorEl;
  while (cur && cur !== document.body) {
    const cls = cur.className;
    if (typeof cls === 'string' && _INPUT_AREA_CLASS_RE.test(cls)) {
      return cur.getBoundingClientRect().top;
    }
    cur = cur.parentElement;
  }
  return null;
}

function _positionPopoverAboveOrBelow(popover, anchorEl, opts = {}) {
  // Make invisible but laid out so we can measure it before positioning.
  popover.style.position = 'fixed';
  popover.style.display = opts.display || 'flex';
  popover.style.left = '-9999px';
  popover.style.top = '-9999px';
  popover.style.maxHeight = '';
  const rect = anchorEl.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const margin = 12;
  const gap = 8;
  // Reference top for "above" computation: top of the whole input area
  // when the anchor lives in the chat composer; otherwise the anchor's
  // own top. This keeps the popover from overlapping the textarea on
  // chat panels while still working for any other future anchor.
  const aboveRef = _findInputAreaTop(anchorEl);
  // Recipient chips want the popover ANCHORED TO THE BUTTON itself —
  // aligning to the input area leaves it floating ~100px above the chip
  // (验收反馈两轮「位置不对」的根因), because the input-area box extends
  // far above the button row.
  const refTop = (opts.anchorToButton ? null : aboveRef) ?? rect.top;
  const availAbove = refTop - margin - gap;
  const availBelow = window.innerHeight - rect.bottom - margin - gap;
  const preferAbove = popRect.height <= availAbove || availAbove >= availBelow;

  let left = rect.left;
  if (left + popRect.width > window.innerWidth - margin) {
    left = window.innerWidth - popRect.width - margin;
  }
  if (left < margin) left = margin;

  let top;
  if (preferAbove) {
    const maxH = Math.max(0, availAbove);
    if (popRect.height > maxH) popover.style.maxHeight = maxH + 'px';
    top = Math.max(margin, refTop - Math.min(popRect.height, maxH) - gap);
  } else {
    const maxH = Math.max(0, availBelow);
    if (popRect.height > maxH) popover.style.maxHeight = maxH + 'px';
    top = rect.bottom + gap;
  }
  popover.style.left = left + 'px';
  popover.style.top = top + 'px';
}

// Expose so skills.js can reuse the same positioning math (DRY across the
// two pickers; behaviour must stay identical so users get consistent UX).
if (typeof window !== 'undefined') {
  window.positionPickerPopover = _positionPopoverAboveOrBelow;
}

// Project scope state for the active picker session: when the anchor's
// active context (commander tab / current conv) belongs to a project, the
// picker collapses to that project's bound agents. `null` = no project
// scope active (orphan conv / no project picked) → unrestricted listing.
// Set on every `_openAgentPicker`; consumed by `_renderAgentPickerList` and
// the search-input change handler so live filtering stays scoped.
let _pickerBoundAgentIds = null;
// 作用域解析世代号：空间作用域是异步解析的，写回前必须确认这次解析仍然属于
// 当前打开的入口。否则「先开空间会话的选择器、再快速切回首页」会把上一处的
// 空间过滤残留到首页，表现为首页也搜不到已接入的外接 Agent。
let _agentPickerScopeSeq = 0;
let _pickerBoundSkillIds = null; // 情境空间一期：同 scope.resolve 的 skills 作用域
let _pickerProjectId = '';
let _pickerScopeSpace = null; // 情境空间一期：当前项目绑定空间摘要
let _pickerLibraryRows = null;
let _pickerLibraryLoading = null;
let _pickerLibraryRenderSeq = 0;
// "本体" tab cache — same lazy-load-once-per-picker-session pattern as
// _pickerLibraryRows above, but scoped to personalOntology.groups.list (no
// project-scoped variant, per §3.7's "only the hidden groups sub-dir" bound).
let _pickerOntologyEntries = null;
let _pickerOntologyLoading = null;
// 本体 tab：被用户收起的分组（parentId 集合）—— 分组标题行可折叠子条目。
// parentId 是 PO contract 给的展示用标识（模板 = templateId），不是 PO 内部 group_id。
let _pickerOntologyCollapsed = new Set();
let _pickerOntologyRenderSeq = 0;
let _agentPickerTab = 'agents';
let _agentPickerOpenSeq = 0;
let _agentPickerLoadedTabs = new Set();
const _agentPickerTabLoads = new Map();
let _pickerProjectContextLoading = false;
let _pickerProjectContextSeq = 0;
// 产物/资产 tab（空间会话 @ 引用）：懒加载缓存（每 picker 会话重置一次）
let _pickerArtifactRows = null;        // 空间产物（spaces.artifacts.list）
let _pickerArtifactTitles = new Map(); // cid → 会话标题（引用 source_title）
let _pickerArtifactLoading = null;
let _pickerArtifactRenderSeq = 0;
let _pickerAssetRows = null;           // 全局沉淀资产（cognition.assets.list）
let _pickerAssetLoading = null;
let _pickerAssetRenderSeq = 0;
// 任务引用 chips（composer 引用条）：conversation = 已持久化 task_references；
// new-chat = 待提交 pending（会话创建后写入 task_references）
let _pendingNewChatRefs = [];          // TaskReference[]
const _AGENT_PICKER_TAB_ORDER = ['agents', 'skills', 'artifacts', 'assets'];
const _AGENT_PICKER_TABS = new Set(_AGENT_PICKER_TAB_ORDER);

function _normalizeAgentPickerTab(tab) {
  return _AGENT_PICKER_TABS.has(tab) ? tab : 'agents';
}

/**
 * @ 选择器作用域：锚点所在会话是否绑空间。
 *   - chat-recipient-chip：当前会话（currentCid → conversations 缓存）space_id；
 *   - new-chat-recipient-chip：工作空间 chip 选中的空间（getNewChatSpaceId）；
 *   - auto-recipient-chip / 其余：无空间。
 */
function _agentPickerSpaceId(anchorId) {
  if (anchorId === 'chat-recipient-chip') {
    const cid = (typeof currentCid === 'string') ? currentCid : '';
    if (cid && typeof conversations !== 'undefined' && Array.isArray(conversations)) {
      const conv = conversations.find((c) => c && c.conversation_id === cid);
      return (conv && conv.space_id) || '';
    }
    return '';
  }
  if (anchorId === 'new-chat-recipient-chip' && typeof window.getNewChatSpaceId === 'function') {
    return window.getNewChatSpaceId() || '';
  }
  return '';
}

function _agentPickerVisibleTabs(anchorId) {
  // 空间会话（聊天绑空间 / new-chat 选中空间）→ 智能体/技能/产物/资产；
  // 普通会话与新建普通任务（无空间）→ 智能体/技能/资产。
  // 连接器/资料库/本体 tab 已删（各处都不再出现）。
  //
  // 资产页签对普通会话开放（2026-09-25 验收修复 US-601）：普通任务是最高频
  // 入口，此前只有空间会话能 @ 资产，等于绝大多数对话里引用能力缺席。
  // 「产物」仍限空间会话（产物归属空间，普通会话没有可列的空间产物）。
  //
  // 自动任务弹窗是例外，恒为智能体/技能：它没有资产引用的落地通道
  // （_commitTaskRef 只处理 conversation / new-chat，auto 直接返回 False），
  // 放开页签只会造出"选了没反应"的静默失败。自动任务引用资产属后续独立范围。
  if (anchorId === 'auto-recipient-chip') return ['agents', 'skills'];
  const spaceId = _agentPickerSpaceId(anchorId);
  return spaceId ? _AGENT_PICKER_TAB_ORDER : ['agents', 'skills', 'assets'];
}

function _agentPickerSearchPlaceholder() {
  if (_agentPickerTab === 'skills') return t('agent_picker.search_skills_placeholder');
  if (_agentPickerTab === 'artifacts') return t('agent_picker.search_artifacts_placeholder');
  if (_agentPickerTab === 'assets') return t('agent_picker.search_assets_placeholder');
  return t('agent_picker.search_placeholder');
}

/** composer 占位符随会话空间状态更新：空间会话提示「产物/资产」可选，普通会话
 *  提示「资产」可选（2026-09-25 US-601：资产页签已对普通会话开放，占位符不说
 *  就等于功能不可发现）。同时同步富文本编辑器（contenteditable 镜像
 *  data-placeholder，见 _initMentionMirror）与 attribute（i18n 重应用/镜像 sync
 *  读的是 getAttribute）。 */
function updateAgentPickerPlaceholders() {
  const spacePh = t('agent_picker.input_placeholder_space', '输入 @ 选择智能体、技能、产物、资产');
  const plainPh = t('chat.input_placeholder', '输入 @ 选择智能体、技能、资产');
  const apply = (input, ph) => {
    if (!input) return;
    input.placeholder = ph;
    input.setAttribute('placeholder', ph);
    try {
      if (typeof getChatRichComposerEditor === 'function') {
        const ed = getChatRichComposerEditor(input.id);
        if (ed) ed.dataset.placeholder = ph;
      }
    } catch (_) {}
  };
  apply(document.getElementById('chat-input'), _agentPickerSpaceId('chat-recipient-chip') ? spacePh : plainPh);
  apply(document.getElementById('new-chat-input'), _agentPickerSpaceId('new-chat-recipient-chip') ? spacePh : plainPh);
}

function _updateAgentPickerChrome() {
  const picker = document.getElementById('agent-picker');
  if (!picker) return;
  const visibleTabs = new Set(_agentPickerVisibleTabs(picker.dataset.anchorId || ''));
  picker.querySelectorAll('[data-agent-picker-tab]').forEach((btn) => {
    const tab = btn.dataset.agentPickerTab || 'agents';
    const visible = visibleTabs.has(tab);
    btn.style.display = visible ? '' : 'none';
    const active = visible && tab === _agentPickerTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  const tabsEl = picker.querySelector('.skill-picker-tabs');
  if (tabsEl) tabsEl.style.gridTemplateColumns = `repeat(${Math.max(1, visibleTabs.size)}, minmax(0, 1fr))`;
  const search = document.getElementById('agent-picker-search');
  if (search) search.placeholder = _agentPickerSearchPlaceholder();
}

function _setAgentPickerTab(tab, opts = {}) {
  const picker = document.getElementById('agent-picker');
  const visibleTabs = _agentPickerVisibleTabs(picker?.dataset.anchorId || '');
  const normalized = _normalizeAgentPickerTab(tab);
  _agentPickerTab = visibleTabs.includes(normalized) ? normalized : 'agents';
  const search = document.getElementById('agent-picker-search');
  if (search && !opts.keepSearch) search.value = '';
  _updateAgentPickerChrome();
  _renderAgentPickerList(search ? search.value : '');
  _ensureAgentPickerTabData(_agentPickerTab, _agentPickerOpenSeq);
  if (opts.focusSearch !== false) setTimeout(() => search?.focus(), 0);
}

function _ensureAgentPickerTabData(tab, openSeq) {
  const normalized = _normalizeAgentPickerTab(tab);
  // artifacts/assets own their own lazy-load + cache inside their render
  // functions (_renderArtifactsPickerList / _renderAssetsPickerList) — same
  // pattern as the removed library/ontology tabs, skip generic bookkeeping.
  if (normalized === 'artifacts' || normalized === 'assets' || _agentPickerLoadedTabs.has(normalized)) {
    return Promise.resolve();
  }
  const existing = _agentPickerTabLoads.get(normalized);
  if (existing) {
    const joined = existing.then(() => {
      if (openSeq !== _agentPickerOpenSeq) return;
      _agentPickerLoadedTabs.add(normalized);
      const picker = document.getElementById('agent-picker');
      if (!picker || picker.style.display === 'none' || _agentPickerTab !== normalized) return;
      const search = document.getElementById('agent-picker-search');
      _renderAgentPickerList(search ? search.value : '');
    });
    joined.catch(() => {});
    return joined;
  }
  const run = (async () => {
    if (normalized === 'skills') {
      const loader = typeof loadRendererFeature === 'function'
        ? loadRendererFeature
        : window.loadRendererFeature;
      if (typeof loadSkills !== 'function' && typeof loader === 'function') {
        await loader('skills');
      }
      if (typeof loadSkills === 'function') await loadSkills(false);
    } else {
      // A summary catalog is enough for the first frame. `loadAgents(false)`
      // upgrades it once and then reuses the validated full cache.
      await loadAgents(false);
    }
    if (openSeq === _agentPickerOpenSeq) _agentPickerLoadedTabs.add(normalized);
  })().catch((err) => {
    _agentsLog.warn('picker tab load failed', {
      tab: normalized,
      error: err?.message || String(err),
    });
    throw err;
  }).finally(() => {
    if (_agentPickerTabLoads.get(normalized) === run) _agentPickerTabLoads.delete(normalized);
    const picker = document.getElementById('agent-picker');
    if (openSeq !== _agentPickerOpenSeq || !picker || picker.style.display === 'none') return;
    if (_agentPickerTab !== normalized) return;
    const search = document.getElementById('agent-picker-search');
    _renderAgentPickerList(search ? search.value : '');
  });
  _agentPickerTabLoads.set(normalized, run);
  // Tab clicks are UI events; contain failures here so they never create an
  // unhandled rejection. Re-selecting the tab retries because the map clears.
  run.catch(() => {});
  return run;
}

function _moveAgentPickerTab(delta) {
  const picker = document.getElementById('agent-picker');
  const tabs = _agentPickerVisibleTabs(picker?.dataset.anchorId || '');
  const cur = tabs.indexOf(_agentPickerTab);
  const idx = cur >= 0 ? cur : 0;
  const next = (idx + delta + tabs.length) % tabs.length;
  _setAgentPickerTab(tabs[next]);
}

async function _refreshAgentPickerProjectContext(anchorId) {
  // 空间化重构：picker 作用域 = 当前会话所属空间的「能力配置」。
  //   - 会话绑空间（conv.space_id 非空）→ 折叠到该空间 agents ∪ skills
  //     （模板 bundle ∪ extra，与 runner 执行作用域同源 spaces.scope.resolve）；
  //   - 未绑空间 / 空间空配置（S1：resolve 返回 null）→ 全局不过滤。
  // 旧项目作用域已删（不再按 project 过滤）。
  // 主对话：当前会话 → 空间；新聊天：chip 选中的空间（创建后对话归该空间，@ 同步过滤）
  // （同步判定，无空间直接走全局路径，不闪 loading）
  // 世代号：无空间路径同步自增即可作废在途的空间解析；有空间路径在写回前复查，
  // 保证模块级作用域变量永远描述「当前这个入口」。
  const scopeSeq = ++_agentPickerScopeSeq;
  const spaceId = _agentPickerSpaceId(anchorId);
  if (!spaceId) {
    _pickerBoundAgentIds = null;
    _pickerBoundSkillIds = null;
    _pickerScopeSpace = null;
    _pickerProjectId = '';
    _pickerProjectContextLoading = false;
    _pickerLibraryRows = null;
    _pickerLibraryLoading = null;
    _pickerLibraryRenderSeq += 1;
    _pickerOntologyEntries = null;
    _pickerOntologyLoading = null;
    _pickerOntologyRenderSeq += 1;
    _pickerArtifactRows = null;
    _pickerArtifactTitles = new Map();
    _pickerArtifactLoading = null;
    _pickerAssetRows = null;
    _pickerAssetLoading = null;
    return;
  }
  // 有空间 → 异步解析作用域（loading 壳防旧列表可点）
  _pickerProjectContextLoading = true;
  let boundAgentIds = null;
  let boundSkillIds = null;
  let scopeSpace = null;
  try {
    const res = await window.cogseed.invoke('spaces.scope.resolve', { spaceId });
    const scope = res && res.scope;
    if (scope && Array.isArray(scope.agents) && Array.isArray(scope.skills)) {
      boundAgentIds = new Set(scope.agents);
      boundSkillIds = new Set(scope.skills);
      scopeSpace = { space_id: spaceId };
    }
    // scope === null（空间缺失/空配置/全失效）→ 保持 null = 全局可见
  } catch (err) {
    _agentsLog.warn('resolve space scope for picker failed', err);
  } finally {
    if (scopeSeq === _agentPickerScopeSeq) _pickerProjectContextLoading = false;
  }
  // 期间用户又开了别的入口（世代号已前进）→ 丢弃这次过期结果。
  if (scopeSeq !== _agentPickerScopeSeq) return;
  _pickerBoundAgentIds = boundAgentIds;
  _pickerBoundSkillIds = boundSkillIds;
  _pickerScopeSpace = scopeSpace;
  _pickerProjectId = '';
  _pickerLibraryRows = null;
  _pickerLibraryLoading = null;
  _pickerLibraryRenderSeq += 1;
  _pickerOntologyEntries = null;
  _pickerOntologyLoading = null;
  _pickerOntologyRenderSeq += 1;
    _pickerArtifactRows = null;
    _pickerArtifactTitles = new Map();
    _pickerArtifactLoading = null;
    _pickerAssetRows = null;
    _pickerAssetLoading = null;
}

async function refreshAgentPickerContext(anchorId) {
  const picker = document.getElementById('agent-picker');
  if (!picker || picker.style.display === 'none') return;
  if (anchorId && picker.dataset.anchorId !== anchorId) return;
  const activeAnchorId = picker.dataset.anchorId || anchorId || '';
  await _refreshAgentPickerProjectContext(activeAnchorId);
  const search = document.getElementById('agent-picker-search');
  _renderAgentPickerList(search ? search.value : '');
}

async function _openAgentPicker(anchorBtn, opts = {}) {
  const picker = document.getElementById('agent-picker');
  if (!anchorBtn || !picker) return;
  if (typeof window.closeComposerPopovers === 'function') window.closeComposerPopovers('agent');
  picker.dataset.anchorId = anchorBtn.id;
  // 多 Agent 选择：`members` = 底部入口管理会话成员；`mentions` = 正文 `@`
  // 点名。两种模式下 Agents 页签渲染成可勾选名单（PRD FR-001）。
  picker.dataset.composerMode = opts.mode === 'members' || opts.mode === 'mentions' ? opts.mode : '';
  // P1-A：打开 @/成员选择器时读一次宿主可用性。结果到达后按同一 picker 会话
  // 重绘；旧响应由 composer-members 的世代检查丢弃，不污染新会话/新空间。
  if (picker.dataset.composerMode && window.composerMembers?.refreshAvailability) {
    void window.composerMembers.refreshAvailability(_targetFromPickerAnchor(anchorBtn.id));
  }
  // A prepared native assistant is already selected. Materialize it only
  // when opening the original member picker, without adding a mention/send.
  // Do not reseed during row repaint: unchecking the owner must remain possible.
  if (picker.dataset.composerMode === 'members' && anchorBtn.id === 'new-chat-recipient-chip') {
    const owner = window.getNewTaskAssistant?.();
    const members = window.composerMembers;
    if (owner && members && !members.getMembers('new-chat').length) {
      members.addMember('new-chat', { kind: 'agent', id: owner.agent_id, name: owner.name }, { silent: true });
    }
  }
  const openSeq = ++_agentPickerOpenSeq;
  _agentPickerLoadedTabs = new Set();
  // 产物/资产/任务目录按 picker 会话重置（防上次会话残留旧空间行可点）
  _pickerArtifactRows = null;
  _pickerArtifactTitles = new Map();
  _pickerArtifactLoading = null;
  _pickerAssetRows = null;
  _pickerAssetLoading = null;
  // Reset project scope synchronously before painting. For project-bound
  // composers this flips the list to a loading shell immediately, so stale
  // unrestricted rows from the previous picker session are never clickable
  // while the fresh binding request is in flight.
  const projectContextPromise = _refreshAgentPickerProjectContext(anchorBtn.id);
  // Paint the cached Agent shell in the same interaction frame. Other tabs
  // own their script/data loads and cannot delay this first frame.
  _setAgentPickerTab('agents', { focusSearch: false });
  // Recipient pickers anchor to the @ button itself (紧贴按钮上方弹出)。
  _positionPopoverAboveOrBelow(picker, anchorBtn, {
    anchorToButton: anchorBtn.id === 'chat-recipient-chip'
      || anchorBtn.id === 'new-chat-recipient-chip'
      || anchorBtn.id === 'auto-recipient-chip',
  });
  setTimeout(() => document.getElementById('agent-picker-search')?.focus(), 30);
  // Project bindings affect Agent visibility, so refresh them independently
  // and repaint only if this picker session is still current.
  projectContextPromise.then(() => {
    if (openSeq !== _agentPickerOpenSeq || picker.style.display === 'none') return;
    if (_agentPickerTab !== 'agents') return;
    const search = document.getElementById('agent-picker-search');
    _renderAgentPickerList(search ? search.value : '');
  }).catch(() => {});
}

function _closeAgentPicker({ returnFocus = false } = {}) {
  const picker = document.getElementById('agent-picker');
  const anchorId = picker?.dataset.anchorId || '';
  const composerMode = picker?.dataset.composerMode || '';
  if (picker) {
    picker.style.display = 'none';
    picker.dataset.composerMode = '';
    const foot = picker.querySelector('.composer-members-foot');
    if (foot) foot.hidden = true;
  }
  // 多选模式关闭后焦点回到输入框：用户刚选完成员，下一步就是写任务。
  if (composerMode && window.composerMembers) {
    const target = _targetFromPickerAnchor(anchorId);
    const inputId = window.composerMembers.inputIdOf(target);
    const input = document.getElementById(inputId);
    if (input && typeof focusChatRichComposer === 'function') {
      try { if (focusChatRichComposer(input)) return; } catch (_) {}
    }
    if (input) { try { input.focus(); } catch (_) {} }
    return;
  }
  if (returnFocus && anchorId) document.getElementById(anchorId)?.focus();
  // NOTE: callers that close-without-selection (Esc / click-outside) must
  // also clear `_atKeyMark` — otherwise the next picker open would consume
  // a stale `@`. Selection callers leave the mark so _triggerPickerItem can
  // use it before clearing.
}

if (typeof window !== 'undefined') {
  // 宿主可用性到达后，只重绘仍然打开、仍属同一目标的 @/成员选择器。
  window.addEventListener('composer-availability-changed', (event) => {
    const picker = document.getElementById('agent-picker');
    if (!picker || picker.style.display === 'none') return;
    if (!picker.dataset.composerMode || _agentPickerTab !== 'agents') return;
    const target = _targetFromPickerAnchor(picker.dataset.anchorId || '');
    const key = window.composerMembers?.targetKeyOf?.(target);
    if (event?.detail?.target && key && event.detail.target !== key) return;
    const search = document.getElementById('agent-picker-search');
    _renderAgentPickerList(search ? search.value : '');
  });
}

if (typeof window !== 'undefined' && typeof window.registerComposerPopover === 'function') {
  window.registerComposerPopover('agent', () => {
    _atKeyMark = null;
    _closeAgentPicker();
  });
}

/** @ 面板打开时刷新一次联系人名册；刷新落地后按当前筛选重绘（最多重绘一次）。 */
function _refreshRosterForPicker(target, composerMode, filterText) {
  const contacts = window.contacts;
  if (!contacts || typeof contacts.refresh !== 'function') return;
  const picker = document.getElementById('agent-picker');
  if (!picker || picker.style.display === 'none') return;
  const rerender = () => {
    const listEl = document.getElementById('agent-picker-list');
    const search = document.getElementById('agent-picker-search');
    if (!listEl || !window.composerMembers) return;
    if (picker.dataset.composerMode !== composerMode) return;
    listEl.replaceChildren(window.composerMembers.buildPickerList(target, composerMode, search ? search.value : filterText));
    _bindComposerMemberRows(listEl, target, composerMode);
    window.composerMembers.updatePickerChrome(picker, target, composerMode);
  };
  window.removeEventListener('contacts-changed', rerender);
  window.addEventListener('contacts-changed', rerender, { once: true });
  void contacts.refresh().catch(() => { /* 刷新失败保留现有行 */ });
}

function _renderAgentPickerList(filterText) {
  const listEl = document.getElementById('agent-picker-list');
  const picker = document.getElementById('agent-picker');
  if (!listEl) return;
  const anchorId = picker?.dataset.anchorId || '';
  if (!_agentPickerVisibleTabs(anchorId).includes(_agentPickerTab)) {
    _agentPickerTab = 'agents';
  }
  _updateAgentPickerChrome();
  // 多 Agent 选择模式：Agents 页签改为可勾选名单（会话成员 / 本条点名）。
  const composerMode = picker?.dataset.composerMode || '';
  if (composerMode && _agentPickerTab === 'agents' && window.composerMembers) {
    const target = _targetFromPickerAnchor(anchorId);
    listEl.replaceChildren(window.composerMembers.buildPickerList(target, composerMode, filterText));
    _bindComposerMemberRows(listEl, target, composerMode);
    window.composerMembers.updatePickerChrome(picker, target, composerMode);
    // 在线状态会自己变（心跳 + 120s 窗口），名册缓存却停在启动那一刻：打开 @ 面板
    // 时补一次刷新，到了再重绘，避免「刚加的联系人一直显示离线、选不了」。
    _refreshRosterForPicker(target, composerMode, filterText);
    return;
  }
  if (picker) {
    const foot = picker.querySelector('.composer-members-foot');
    if (foot) foot.hidden = true;
  }
  if (_agentPickerTab === 'skills') {
    if (typeof loadSkills !== 'function') {
      listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t('common.loading'))}</div>`;
      return;
    }
    _renderSkillPickerList(listEl, filterText, anchorId);
    return;
  }
  if (_agentPickerTab === 'artifacts') {
    _renderArtifactsPickerList(listEl, filterText, anchorId);
    return;
  }
  if (_agentPickerTab === 'assets') {
    _renderAssetsPickerList(listEl, filterText, anchorId);
    return;
  }
  // Disabled agents are filtered out — picker is a "what can I dispatch right
  // now" UI, and re-enabling lives in the management page (Agents view + ⋯ menu).
  if (_pickerProjectContextLoading) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t('common.loading'))}</div>`;
    return;
  }
  const executableAgents = _executableAgentCatalog();
  // 空间作用域：只约束内部 Task Agent；外接 Agent 与派发侧同口径恒可见。
  // Applied AFTER the enabled filter (per CLAUDE.md §6 outer-intersection
  // rule). `null` = no space scope, full listing.
  const agents = splitComposerAgentCandidates(executableAgents, _pickerBoundAgentIds).candidates;
  const q = (filterText || '').toLowerCase();
  // Search matches across the active locale description; cross-language
  // fallback via pickDesc lets users find a single-locale agent regardless
  // of which side they typed in.
  // Match-quality ranking: name-exact (0) < name-prefix (1) < name-substring (2)
  // < description-only (3). Stable sort within ties preserves the source-group
  // order computed below. Without this, an agent whose description happens to
  // mention the query (e.g. "Agent Skill 搜集" mentioning "Claude Code subagents"
  // in passing) outranks the actual `Claude Code` agent because the original
  // list is sorted by hex agent_id, not by relevance.
  const lang = getLang();
  const matchScore = (a) => {
    const name = (a.name || '').toLowerCase();
    if (name === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.includes(q)) return 2;
    return 3;
  };
  const filtered = q
    ? agents
        .filter(a => (a.name || '').toLowerCase().includes(q) || pickDesc(a, lang).toLowerCase().includes(q))
        .sort((a, b) => matchScore(a) - matchScore(b))
    : agents;
  // Recipient chip exposes "commander" as a virtual top entry so the user can
  // switch back without an empty-state. Other anchors keep agent-only listing.
  const isRecipientPicker = anchorId === 'chat-recipient-chip'
    || anchorId === 'new-chat-recipient-chip'
    || anchorId === 'auto-recipient-chip';
  const commanderName = t('chat.recipient_commander');
  const commanderMatchesFilter = !q || commanderName.toLowerCase().includes(q);
  if (!filtered.length && !(isRecipientPicker && commanderMatchesFilter)) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t('agents.no_match'))}</div>`;
    return;
  }
  const groups = { custom: [], marketplace: [] };
  for (const a of filtered) (groups[_agentSource(a.source)] || groups.custom).push(a);
  const groupHtml = (label, list) => {
    if (!list.length) return '';
    return `<div class="skill-picker-group-label">${escapeHtml(label)}</div>` +
      list.map(a => {
        const aDesc = pickDesc(a, lang).trim();
        return `
        <div class="skill-picker-item" data-kind="agent" data-id="${escapeHtml(a.agent_id)}" data-name="${escapeHtml(a.name || a.agent_id)}">
          <div class="skill-picker-item-name">${escapeHtml(a.name || t('agents.unnamed'))}</div>
          ${aDesc ? `<div class="skill-picker-item-desc">${escapeHtml(aDesc)}</div>` : ''}
        </div>`;
      }).join('');
  };
  const commanderHtml = (isRecipientPicker && commanderMatchesFilter)
    ? `<div class="skill-picker-item" data-kind="agent" data-id="__commander__" data-name="${escapeHtml(commanderName)}">
         <div class="skill-picker-item-name">${escapeHtml(commanderName)}</div>
         <div class="skill-picker-item-desc">${escapeHtml(t('chat.recipient_commander_hint'))}</div>
       </div>`
    : '';
  // When the active context is a project AND the project has zero agents
  // bound, surface a hint above the commander entry so the user knows
  // "this isn't broken — go bind an agent first". Suppressed on user search
  // (they're explicitly typing) so the search "no match" message owns the
  // empty rendering.
  const projectEmptyHint = (!q && _pickerBoundAgentIds && _pickerBoundAgentIds.size === 0)
    ? `<div class="skill-picker-empty-hint">${escapeHtml(t('agents.no_project_agents'))}</div>`
    : '';
  // 接收者选择器只管「谁执行」（Commander + Agent）；模型的选择与展示统一由
  // composer 右下角的执行配置 chip 负责（选中 CLI 智能体时该 chip 即管理其
  // runtime.model）。模型不进这个列表——验收反馈：左侧出现模型属于概念混淆。
  listEl.innerHTML = projectEmptyHint + commanderHtml
    + groupHtml(t('agents.source_custom'), groups.custom)
    + groupHtml(t('agents.source_marketplace'), groups.marketplace);
  _bindAgentPickerListItems(listEl, anchorId);
}

function _matchPickerItem(q, name, desc, extra = '') {
  if (!q) return true;
  return String(name || '').toLowerCase().includes(q)
    || String(desc || '').toLowerCase().includes(q)
    || String(extra || '').toLowerCase().includes(q);
}

function _pickerMatchScore(q, name) {
  const n = String(name || '').toLowerCase();
  if (!q) return 0;
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  if (n.includes(q)) return 2;
  return 3;
}

function _renderSkillPickerList(listEl, filterText, anchorId) {
  const lang = getLang();
  const q = (filterText || '').toLowerCase();
  const trustedDesc = (s) => pickDesc(s, lang);
  const openDesc = (s) => s.description || '';
  const applyFilter = (list, descOf) => q
    ? list
        .filter((s) => _matchPickerItem(q, s.name || s.id, descOf(s), s.id))
        .sort((a, b) => _pickerMatchScore(q, a.name || a.id) - _pickerMatchScore(q, b.name || b.id))
    : list;

  const trusted = applyFilter((_skillsCache || [])
    .filter((s) => s.enabled !== false)
    // 情境空间一期：项目/空间作用域下只显示作用域内技能（null = 全局不过滤）
    .filter((s) => !_pickerBoundSkillIds || _pickerBoundSkillIds.has(s.id)), trustedDesc);
  // Global open-tier skills share the same picker surface as trusted skills.
  // External package internals stay package-scoped in user UI; the agent layer
  // can still see package-provided SKILL.md files when composing a task.
  // 情境空间一期：global 技能同样受作用域过滤（否则空间外技能漏网显示）。
  const openRows = (typeof _openSkillsCache !== 'undefined' && Array.isArray(_openSkillsCache))
    ? applyFilter(_openSkillsCache.filter((s) => s.source === 'global' && s.enabled !== false
      && (!_pickerBoundSkillIds || _pickerBoundSkillIds.has(s.id))), openDesc)
    : [];

  if (!trusted.length && !openRows.length) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t('skills.no_match'))}</div>`;
    return;
  }

  const groups = { custom: [], marketplace: [] };
  for (const s of trusted) {
    const source = (typeof normalizeCatalogSource === 'function') ? normalizeCatalogSource(s.source) : s.source;
    (groups[source] || groups.custom).push(s);
  }
  const globalRows = openRows.filter((s) => s.source === 'global');

  const groupHtml = (label, list, descOf) => {
    if (!list.length) return '';
    return `<div class="skill-picker-group-label">${escapeHtml(label)}</div>` +
      list.map((s) => {
        const desc = (descOf(s) || '').trim();
        const name = s.name || s.id;
        return `
        <div class="skill-picker-item" data-kind="skill" data-id="${escapeHtml(s.id)}" data-name="${escapeHtml(name)}">
          <div class="skill-picker-item-name">${escapeHtml(name)}</div>
          ${desc ? `<div class="skill-picker-item-desc">${escapeHtml(desc)}</div>` : ''}
        </div>`;
      }).join('');
  };
  listEl.innerHTML = groupHtml(t('skills.source_custom'), groups.custom, trustedDesc)
    + groupHtml(t('skills.source_marketplace'), groups.marketplace, trustedDesc)
    + groupHtml(t('skills.global_group'), globalRows, openDesc);
  _bindAgentPickerListItems(listEl, anchorId);
}

function _renderConnectorPickerList(listEl, filterText, anchorId) {
  const q = (filterText || '').toLowerCase();
  const items = (typeof listUsableConnectorsForPicker === 'function')
    ? listUsableConnectorsForPicker()
    : [];
  const filtered = q
    ? items
        .filter((c) => _matchPickerItem(q, c.name || c.id, c.description, `${c.id} ${c.account || ''}`))
        .sort((a, b) => _pickerMatchScore(q, a.name || a.id) - _pickerMatchScore(q, b.name || b.id))
    : items;
  if (!filtered.length) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(q ? t('connectors.no_match') : t('connectors.no_connected'))}</div>`;
    return;
  }
  listEl.innerHTML = `<div class="skill-picker-group-label">${escapeHtml(t('connectors.group.connected'))}</div>` +
    filtered.map((c) => {
      const descParts = [];
      if (c.description) descParts.push(c.description);
      if (c.account) descParts.push(t('connectors.account_label', { account: c.account }));
      return `
      <div class="skill-picker-item" data-kind="connector" data-id="${escapeHtml(c.id)}" data-name="${escapeHtml(c.name || c.id)}">
        <div class="skill-picker-item-name">${escapeHtml(c.name || c.id)}</div>
        ${descParts.length ? `<div class="skill-picker-item-desc">${escapeHtml(descParts.join(' · '))}</div>` : ''}
      </div>`;
    }).join('');
  _bindAgentPickerListItems(listEl, anchorId);
}

function _agentPickerBasename(rel) {
  const s = String(rel || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function _agentPickerFormatMtime(mtime) {
  const n = Number(mtime);
  if (!Number.isFinite(n) || n <= 0) return '';
  const ms = n > 100000000000 ? n : n * 1000;
  try {
    const locale = (typeof getLocaleMeta === 'function' && typeof getLang === 'function')
      ? getLocaleMeta(getLang()).intlLocale
      : undefined;
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  } catch (_) {
    return new Date(ms).toLocaleString();
  }
}

function _flattenLibraryPickerTree(nodes, scope, projectId) {
  const rows = [];
  const walk = (items) => {
    for (const node of items || []) {
      if (!node) continue;
      if (node.type === 'dir') {
        walk(node.children || []);
        continue;
      }
      if (node.type !== 'file') continue;
      const rel = String(node.relPath || node.path || node.name || '');
      if (!rel) continue;
      const name = node.name || _agentPickerBasename(rel);
      rows.push({
        scope,
        projectId: projectId || '',
        rel,
        name,
        group: scope === 'project' ? 'project' : 'global',
        kind: node.kind || '',
        bytes: Number(node.bytes || 0),
        mtime: node.mtime,
      });
    }
  };
  walk(nodes || []);
  return rows;
}

async function _loadLibraryPickerRows() {
  // 空间化后仅全局上下文库（contexts）可选；项目文件树已删。
  const globalPromise = apiFetch('/api/contexts/tree')
    .then((res) => res.json())
    .catch((err) => {
      _agentsLog.warn('global library picker load failed', err);
      return null;
    });
  const globalData = await globalPromise;
  const rows = [];
  if (globalData && globalData.ok !== false) {
    rows.push(..._flattenLibraryPickerTree(globalData.tree || [], 'global', ''));
  }
  return rows;
}

function _libraryPickerRowHtml(row) {
  const rel = row.rel || row.name || '';
  const label = row.name || _agentPickerBasename(rel);
  const time = _agentPickerFormatMtime(row.mtime);
  const desc = rel && rel !== label ? rel : '';
  const id = `${row.scope}:${row.projectId || ''}:${rel}`;
  return `
    <div class="skill-picker-item" data-kind="library" data-id="${escapeHtml(id)}"
         data-name="${escapeHtml(label)}" data-library-scope="${escapeHtml(row.scope)}"
         data-library-rel="${escapeHtml(rel)}" data-project-id="${escapeHtml(row.projectId || '')}">
      <div class="skill-picker-item-meta">
        <div class="skill-picker-item-name">${escapeHtml(label)}</div>
        ${time ? `<span class="skill-picker-item-time">${escapeHtml(time)}</span>` : ''}
      </div>
      ${desc ? `<div class="skill-picker-item-desc">${escapeHtml(desc)}</div>` : ''}
    </div>`;
}

function _renderLibraryPickerList(listEl, filterText, anchorId) {
  const q = (filterText || '').toLowerCase();
  const renderSeq = ++_pickerLibraryRenderSeq;
  if (!_pickerLibraryRows) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t('common.loading'))}</div>`;
    if (!_pickerLibraryLoading) {
      _pickerLibraryLoading = _loadLibraryPickerRows()
        .then((rows) => {
          _pickerLibraryRows = rows || [];
          _pickerLibraryLoading = null;
        })
        .catch((err) => {
          _agentsLog.warn('library picker load failed', err);
          _pickerLibraryRows = [];
          _pickerLibraryLoading = null;
        });
    }
    _pickerLibraryLoading.then(() => {
      if (renderSeq !== _pickerLibraryRenderSeq) return;
      const picker = document.getElementById('agent-picker');
      if (!picker || picker.style.display === 'none' || _agentPickerTab !== 'library') return;
      const search = document.getElementById('agent-picker-search');
      _renderLibraryPickerList(listEl, search ? search.value : filterText, anchorId);
    });
    return;
  }

  const allRows = _pickerLibraryRows || [];
  const filtered = q
    ? allRows
        .filter((row) => _matchPickerItem(q, row.name, row.rel, row.kind))
        .sort((a, b) => _pickerMatchScore(q, a.name || a.rel) - _pickerMatchScore(q, b.name || b.rel))
    : allRows;

  if (!filtered.length) {
    const key = allRows.length ? 'agent_picker.library_no_match' : 'agent_picker.library_empty';
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t(key))}</div>`;
    return;
  }

  const projectRows = filtered.filter((row) => row.scope === 'project');
  const globalRows = filtered.filter((row) => row.scope === 'global');
  const groupHtml = (label, rows) => {
    if (!rows.length) return '';
    return `<div class="skill-picker-group-label">${escapeHtml(label)}</div>` + rows.map(_libraryPickerRowHtml).join('');
  };
  listEl.innerHTML = groupHtml(t('agent_picker.library_group_project'), projectRows)
    + groupHtml(t('agent_picker.library_group_global'), globalRows);
  _bindAgentPickerListItems(listEl, anchorId);
}

async function _loadOntologyPickerEntries() {
  try {
    const res = await window.cogseed.invoke('personalOntology.entries.list', {});
    return (res && res.ok !== false && Array.isArray(res.entries)) ? res.entries : [];
  } catch (err) {
    _agentsLog.warn('ontology entry picker load failed', err);
    return [];
  }
}

function _ontologyPickerRowHtml(entry, checked) {
  return `
    <div class="skill-picker-item is-checkable${checked ? ' is-checked' : ''}${entry.parentId ? ' is-template-child' : ''}" data-kind="ontology_group"
         data-id="${escapeHtml(entry.ref)}" data-name="${escapeHtml(entry.label || '')}">
      <span class="skill-picker-item-checkbox" aria-hidden="true"></span>
      <div class="skill-picker-item-meta">
        <div class="skill-picker-item-name">${escapeHtml(entry.label || '')}</div>
      </div>
    </div>`;
}

// 本体 tab 层级渲染：无 parentId 的条目平铺；有 parentId 的收纳在分组标题行
// （可折叠）下。data-id 一律是 PO contract 给的 opaque ref —— 渲染层不解析、
// 不拼接，chat-use 原样透传，发送时主进程按 ref 读回内容。
// 标题行不带 data-id —— 不参与键盘导航（_setAgentPickerActive 只遍历 [data-id]）
// 也不参与点击选中（_bindAgentPickerListItems 只绑 [data-id]），多选逻辑零改动。
function _ontologyPickerSectionsHtml(entries, selectedIds) {
  const rows = [];
  const grouped = new Map(); // parentId → { label, items[] }
  for (const e of entries) {
    if (!e || !e.ref) continue;
    if (!e.parentId) {
      rows.push(_ontologyPickerRowHtml(e, selectedIds.has(e.ref)));
      continue;
    }
    let bucket = grouped.get(e.parentId);
    if (!bucket) {
      bucket = { label: e.parentLabel || e.parentId, items: [] };
      grouped.set(e.parentId, bucket);
    }
    bucket.items.push(e);
  }
  for (const [parentId, bucket] of grouped) {
    const collapsed = _pickerOntologyCollapsed.has(parentId);
    rows.push(`<button type="button" class="skill-picker-template-header" data-ontology-template-toggle="${escapeHtml(parentId)}">
      <span class="skill-picker-template-caret">${collapsed ? '▶' : '▼'}</span>${escapeHtml(bucket.label)}</button>`);
    if (!collapsed) {
      rows.push(`<div class="skill-picker-template-groups">${
        bucket.items.map((e) => _ontologyPickerRowHtml(e, selectedIds.has(e.ref))).join('')
      }</div>`);
    }
  }
  return rows.join('');
}

function _bindAgentPickerTemplateToggles(listEl) {
  for (const btn of listEl.querySelectorAll('[data-ontology-template-toggle]')) {
    btn.addEventListener('click', () => {
      const pid = btn.dataset.ontologyTemplateToggle;
      if (!pid) return;
      if (_pickerOntologyCollapsed.has(pid)) _pickerOntologyCollapsed.delete(pid);
      else _pickerOntologyCollapsed.add(pid);
      const picker = document.getElementById('agent-picker');
      const search = document.getElementById('agent-picker-search');
      _renderOntologyPickerList(listEl, search ? search.value : '', picker ? picker.dataset.anchorId || '' : '');
    });
  }
}

function _renderOntologyPickerList(listEl, filterText, anchorId) {
  const q = (filterText || '').toLowerCase();
  const renderSeq = ++_pickerOntologyRenderSeq;
  if (!_pickerOntologyEntries) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t('common.loading'))}</div>`;
    if (!_pickerOntologyLoading) {
      _pickerOntologyLoading = _loadOntologyPickerEntries()
        .then((entries) => {
          _pickerOntologyEntries = entries || [];
          _pickerOntologyLoading = null;
        })
        .catch(() => {
          _pickerOntologyEntries = [];
          _pickerOntologyLoading = null;
        });
    }
    _pickerOntologyLoading.then(() => {
      if (renderSeq !== _pickerOntologyRenderSeq) return;
      const picker = document.getElementById('agent-picker');
      if (!picker || picker.style.display === 'none' || _agentPickerTab !== 'ontology') return;
      const search = document.getElementById('agent-picker-search');
      _renderOntologyPickerList(listEl, search ? search.value : filterText, anchorId);
    });
    return;
  }

  const allEntries = _pickerOntologyEntries || [];
  // 搜索匹配条目标签或分组标签：分组名命中时保留该分组全部条目（与收归前
  // 「模板名命中保留该模板全部预置组」的行为一致），单一过滤路径。
  const filtered = q
    ? (() => {
        const hitParents = new Set(
          allEntries.filter((e) => e.parentLabel && _matchPickerItem(q, e.parentLabel, '', ''))
            .map((e) => e.parentId),
        );
        return allEntries
          .filter((e) => _matchPickerItem(q, e.label, '', '') || (e.parentId && hitParents.has(e.parentId)))
          .sort((a, b) => _pickerMatchScore(q, a.label) - _pickerMatchScore(q, b.label));
      })()
    : allEntries;

  if (!filtered.length) {
    const key = allEntries.length ? 'agent_picker.ontology_no_match' : 'agent_picker.ontology_empty';
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t(key))}</div>`;
    return;
  }

  const target = _targetFromPickerAnchor(anchorId);
  const selectedIds = new Set(
    (typeof getChatUseOntologyGroups === 'function' ? getChatUseOntologyGroups(target) : [])
      .map((sel) => sel.id),
  );
  listEl.innerHTML = _ontologyPickerSectionsHtml(filtered, selectedIds);
  _bindAgentPickerTemplateToggles(listEl);
  _bindAgentPickerListItems(listEl, anchorId);
}

/** 多选模式：勾选会话成员 / 插入本条点名标记。点选不关闭列表（FR-001 连续多选）。 */
function _bindComposerMemberRows(listEl, target, mode) {
  const members = window.composerMembers;
  if (!members) return;
  for (const el of listEl.querySelectorAll('[data-composer-member]')) {
    el.addEventListener('click', () => {
      const key = el.dataset.composerMember || '';
      const kind = el.dataset.memberKind || 'agent';
      const name = el.dataset.memberName || key;
      const member = kind === 'commander' ? members.commanderMember() : { kind, id: key, name };
      const picker = document.getElementById('agent-picker');
      if (mode === 'mentions' || kind === 'contact') {
        // 联系人只属于当前草稿；本地 Agent 保留原有显式增员行为。
        if (kind !== 'contact' && !members.isMember(target, key)) members.addMember(target, member);
        const pendingAt = (_atKeyMark && _atKeyMark.inputId === members.inputIdOf(target))
          ? _atKeyMark.posAfter - 1
          : null;
        members.insertMention(target, member, { pendingAt });
        _atKeyMark = null;
      } else if (members.isMember(target, key)) {
        members.removeMember(target, key);
        members.removeMentions(target, key);
      } else {
        members.addMember(target, member);
        members.insertMention(target, member);
      }
      const search = document.getElementById('agent-picker-search');
      _renderAgentPickerList(search ? search.value : '');
      if (mode === 'members') search?.focus();
    });
  }
  _setAgentPickerActive(0);
}

function _bindAgentPickerListItems(listEl, anchorId) {
  for (const el of listEl.querySelectorAll('[data-id]')) {
    el.addEventListener('click', async () => {
      // "本体" rows are checkboxes, not click-to-trigger-and-close — this is
      // the one behavioral difference from the other four tabs (§3.7). Toggle
      // the checked state and keep the picker open so the user can multi-select.
      if (el.dataset.kind === 'ontology_group') {
        await _triggerPickerItem('ontology_group', el.dataset.id, el.dataset.name, anchorId, el.dataset);
        return;
      }
      _closeAgentPicker();
      await _triggerPickerItem(el.dataset.kind || 'agent', el.dataset.id, el.dataset.name, anchorId, el.dataset);
    });
    el.addEventListener('mouseenter', () => {
      const all = listEl.querySelectorAll('.skill-picker-item[data-id]');
      const idx = Array.prototype.indexOf.call(all, el);
      if (idx >= 0) _setAgentPickerActive(idx);
    });
  }
  _setAgentPickerActive(0);
}

// ── Agent picker keyboard navigation ─────────────────────────────────────

// 可选行选择器：既有 tab 行是 [data-id]，多 Agent 成员行是 [data-composer-member]。
// active 变体单独写死——用字符串拼接会拼出非法的双点选择器（querySelector 抛错）。
const _PICKER_ROW_SELECTOR = '.skill-picker-item[data-id], .composer-member-row[data-composer-member]';
const _PICKER_ROW_ACTIVE_SELECTOR = '.skill-picker-item.active[data-id], .composer-member-row.active[data-composer-member]';

function _setAgentPickerActive(idx) {
  const listEl = document.getElementById('agent-picker-list');
  if (!listEl) return;
  const items = listEl.querySelectorAll(_PICKER_ROW_SELECTOR);
  if (!items.length) return;
  const clamped = Math.max(0, Math.min(items.length - 1, idx));
  items.forEach((el, i) => el.classList.toggle('active', i === clamped));
  items[clamped].scrollIntoView({ block: 'nearest' });
}

function _moveAgentPickerActive(delta) {
  const listEl = document.getElementById('agent-picker-list');
  if (!listEl) return;
  const items = listEl.querySelectorAll(_PICKER_ROW_SELECTOR);
  if (!items.length) return;
  let cur = -1;
  items.forEach((el, i) => { if (el.classList.contains('active')) cur = i; });
  const next = cur < 0 ? 0 : (cur + delta + items.length) % items.length;
  _setAgentPickerActive(next);
}

function _targetFromPickerAnchor(anchorId) {
  if (anchorId === 'new-chat-recipient-chip') return 'new-chat';
  if (anchorId === 'auto-recipient-chip') return 'auto';
  return 'conversation';
}

// ── 产物 / 资产 tab（空间会话 @ 引用：复用任务引用 task_references）─────────────

function _sameTaskRefKey(r) {
  return r && r.kind === 'asset'
    ? `asset:${r.asset_id || ''}`
    : `artifact:${r.source_cid || ''}:${r.file_name || ''}`;
}

async function _loadArtifactPickerRows(spaceId) {
  const [artRes, convRes] = await Promise.all([
    window.cogseed.invoke('spaces.artifacts.list', { spaceId }).catch(() => ({})),
    window.cogseed.invoke('spaces.conversations.list', { spaceId }).catch(() => ({})),
  ]);
  const titles = new Map();
  for (const c of (convRes && convRes.conversations) || []) {
    if (c && c.conversation_id) titles.set(c.conversation_id, c.title || '');
  }
  _pickerArtifactTitles = titles;
  return Array.isArray(artRes && artRes.artifacts) ? artRes.artifacts : [];
}

async function _loadAssetPickerRows(spaceId) {
  // 空间会话走空间口；普通会话/新建普通任务走全局口（2026-09-25 US-601：
  // 空间隔离已废止，资产对普通会话开放）。
  // **不按 active 过滤**：暂停/撤回的资产照样列出来并标状态，选中时才拦并说明
  // 规则——藏起来的话用户只看到"找不到"，AC4 要求的「阻止并显示明确原因」在
  // @ 入口就永远不可达。归档/已删/已清除除外：它们根本无法被引用，列出来只是噪声。
  const notReferenceable = ['archived', 'deleted', 'purged'];
  try {
    const res = spaceId
      ? await window.cogseed.invoke('cognition.assets.list', { spaceId })
      : await window.cogseed.invoke('cognition.assets.list', {});
    return Array.isArray(res && res.assets)
      ? res.assets
        .filter((a) => !notReferenceable.includes(String((a && a.status) || 'active')))
        .map((a) => ({
          asset_id: a.id,
          title: a.title,
          asset_type: a.type,
          status: String(a.status || 'active'),
          // 选中时显示"名称 · vN"用（AC2）；真正冻结的版本以挂载响应为准。
          version: String(a.activeVersion || a.version || ''),
        }))
      : [];
  } catch (err) {
    _agentsLog.warn('asset picker load failed', err);
    return [];
  }
}

function _renderArtifactsPickerList(listEl, filterText, anchorId) {
  const q = (filterText || '').toLowerCase();
  const renderSeq = ++_pickerArtifactRenderSeq;
  const spaceId = _agentPickerSpaceId(anchorId);
  if (!spaceId) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t('agent_picker.artifacts_empty'))}</div>`;
    return;
  }
  if (!_pickerArtifactRows) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t('common.loading'))}</div>`;
    const openSeq = _agentPickerOpenSeq;
    if (!_pickerArtifactLoading) {
      _pickerArtifactLoading = _loadArtifactPickerRows(spaceId)
        .then((rows) => {
          // 会话守卫：picker 已关闭/重开则丢弃过期结果
          if (openSeq !== _agentPickerOpenSeq) return;
          _pickerArtifactRows = rows || [];
          _pickerArtifactLoading = null;
        })
        .catch((err) => {
          if (openSeq !== _agentPickerOpenSeq) return;
          _agentsLog.warn('artifact picker load failed', err);
          _pickerArtifactRows = [];
          _pickerArtifactLoading = null;
        });
    }
    _pickerArtifactLoading.then(() => {
      if (openSeq !== _agentPickerOpenSeq) return;
      if (renderSeq !== _pickerArtifactRenderSeq) return;
      const picker = document.getElementById('agent-picker');
      if (!picker || picker.style.display === 'none' || _agentPickerTab !== 'artifacts') return;
      const search = document.getElementById('agent-picker-search');
      _renderArtifactsPickerList(listEl, search ? search.value : filterText, anchorId);
    });
    return;
  }
  const rows = _pickerArtifactRows || [];
  const filtered = q ? rows.filter((a) => _matchPickerItem(q, a.name, a.sourceSessionId || '', a.ext || '')) : rows;
  if (!filtered.length) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(q ? t('agent_picker.artifacts_no_match') : t('agent_picker.artifacts_empty'))}</div>`;
    return;
  }
  listEl.innerHTML = `<div class="skill-picker-group-label">${escapeHtml(t('agent_picker.artifacts_group'))}</div>` +
    filtered.map((a) => {
      const sub = `${a.type === 'artifact' ? escapeHtml(t('agent_picker.artifact_confirmed')) : escapeHtml(t('agent_picker.artifact_attachment'))}${a.ext ? ` · ${escapeHtml(a.ext)}` : ''}`;
      return `
      <div class="skill-picker-item" data-kind="artifact"
           data-id="${escapeHtml(a.name)}" data-name="${escapeHtml(a.name)}"
           data-source-cid="${escapeHtml(a.sourceSessionId || '')}"
           data-source-title="${escapeHtml(_pickerArtifactTitles.get(a.sourceSessionId) || '')}"
           data-file-name="${escapeHtml(a.name)}">
        <div class="skill-picker-item-name">${escapeHtml(a.name)}</div>
        <div class="skill-picker-item-desc">${sub}</div>
      </div>`;
    }).join('');
  _bindAgentPickerListItems(listEl, anchorId);
}

/** 拦截原因文案住在 cognition-assets/core.js（懒加载特性组 recall）。与 skills
 *  tab 同一套做法：用到之前先把特性组拉起来，否则资产被拦时只能说"不可引用"，
 *  说不出是哪条规则（US-604 AC1）。拉不起来也不阻塞列表——兜底文案仍在。 */
async function _ensureAssetBlockReasonText() {
  if (window.CogAssets && typeof window.CogAssets.blockReasonText === 'function') return;
  const loader = typeof loadRendererFeature === 'function' ? loadRendererFeature : window.loadRendererFeature;
  if (typeof loader !== 'function') return;
  try {
    await loader('recall');
  } catch (err) {
    _agentsLog.warn('recall feature load failed', err);
  }
}

/** 资产状态标记：走共享 uiTag（AGENTS.md：非交互元数据用 uiTag，不落裸控件）；
 *  共享件缺席时退回同形态 span——两条路径都不引入裸控件。 */
function _pickerAssetStatusTag(label, status) {
  const className = `skill-picker-asset-status is-${status}`;
  if (typeof window.uiTag === 'function') return ` · ${window.uiTag({ label, className })}`;
  return ` · <span class="ui-tag ${escapeHtml(className)}">${escapeHtml(label)}</span>`;
}

function _renderAssetsPickerList(listEl, filterText, anchorId) {
  const q = (filterText || '').toLowerCase();
  const renderSeq = ++_pickerAssetRenderSeq;
  const spaceId = _agentPickerSpaceId(anchorId);
  if (!_pickerAssetRows) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(t('common.loading'))}</div>`;
    const openSeq = _agentPickerOpenSeq;
    if (!_pickerAssetLoading) {
      _pickerAssetLoading = _ensureAssetBlockReasonText()
        .then(() => _loadAssetPickerRows(spaceId))
        .then((rows) => {
          // 会话守卫：picker 已关闭/重开则丢弃过期结果
          if (openSeq !== _agentPickerOpenSeq) return;
          _pickerAssetRows = rows || [];
          _pickerAssetLoading = null;
        })
        .catch(() => {
          if (openSeq !== _agentPickerOpenSeq) return;
          _pickerAssetRows = [];
          _pickerAssetLoading = null;
        });
    }
    _pickerAssetLoading.then(() => {
      if (openSeq !== _agentPickerOpenSeq) return;
      if (renderSeq !== _pickerAssetRenderSeq) return;
      const picker = document.getElementById('agent-picker');
      if (!picker || picker.style.display === 'none' || _agentPickerTab !== 'assets') return;
      const search = document.getElementById('agent-picker-search');
      _renderAssetsPickerList(listEl, search ? search.value : filterText, anchorId);
    });
    return;
  }
  const rows = _pickerAssetRows || [];
  const filtered = q ? rows.filter((a) => _matchPickerItem(q, a.title || '', a.asset_id || '', a.asset_type || '')) : rows;
  if (!filtered.length) {
    listEl.innerHTML = `<div class="skill-picker-empty">${escapeHtml(q ? t('agent_picker.assets_no_match') : t('agent_picker.assets_empty'))}</div>`;
    return;
  }
  // 组名区分空间/全局：普通会话列的是全部认知资产，不是"空间资产"。
  const groupLabel = spaceId ? t('agent_picker.assets_group') : t('agent_picker.assets_group_all');
  listEl.innerHTML = `<div class="skill-picker-group-label">${escapeHtml(groupLabel)}</div>` +
    filtered.map((a) => {
      const typeLabel = a.asset_type ? ` · ${escapeHtml(a.asset_type)}` : '';
      const status = String(a.status || 'active');
      const statusLabel = status === 'paused'
        ? t('agent_picker.asset_status_paused')
        : (status === 'revoked' ? t('agent_picker.asset_status_revoked') : '');
      // 标题缺失时给泛称，不拿内部 id 当名字上屏。
      const title = String(a.title || '').trim() || t('agent_picker.asset_unnamed');
      return `
      <div class="skill-picker-item" data-kind="asset"
           data-id="${escapeHtml(a.asset_id)}" data-name="${escapeHtml(title)}"
           data-asset-id="${escapeHtml(a.asset_id)}" data-asset-type="${escapeHtml(a.asset_type || '')}"
           data-asset-status="${escapeHtml(status)}" data-asset-version="${escapeHtml(a.version || '')}">
        <div class="skill-picker-item-name">${escapeHtml(title)}</div>
        <div class="skill-picker-item-desc">${escapeHtml(t('agent_picker.asset_type'))}${typeLabel}${statusLabel ? _pickerAssetStatusTag(statusLabel, status) : ''}</div>
      </div>`;
    }).join('');
  _bindAgentPickerListItems(listEl, anchorId);
}

// ── 任务引用 chips（composer 引用条）───────────────────────────────────────

function _renderTaskRefChips(el, refs, cid) {
  if (!el) return;
  if (!refs || !refs.length) { el.style.display = 'none'; el.innerHTML = ''; return; }
  el.style.display = '';
  el.innerHTML = refs.map((r, i) => {
    const isAsset = r.kind === 'asset';
    const version = String(r.version || '');
    // 名称缺失给泛称，不拿 asset_id 当名字上屏（内部 id 不进主文案）。
    const name = String(r.name || '').trim() || t('agent_picker.ref_asset_unnamed');
    const projectionId = String(r.projection_id || '');
    const kindLabel = isAsset
      ? escapeHtml(t('agent_picker.ref_asset'))
      : escapeHtml(t('agent_picker.ref_artifact'));
    return `
    <span class="chat-taskref-chip ${isAsset ? 'is-asset' : 'is-artifact'}">
      <em>${kindLabel}</em>
      <span title="${escapeHtml(name)}">${escapeHtml(name)}${isAsset && version ? ` · v${escapeHtml(version)}` : ''}</span>
      ${typeof uiIconButton === 'function' ? uiIconButton({
        label: t('agent_picker.ref_remove'),
        icon: 'x',
        variant: 'danger',
        className: 'chat-taskref-remove',
        attrs: {
          'data-cid': cid || '',
          'data-index': i,
          'data-kind': r.kind || '',
          // 资产挂载走投影通道：移除 = 撤销挂载（需要 projectionId，不是 index）。
          ...(projectionId ? { 'data-projection-id': projectionId } : {}),
          'data-key': _sameTaskRefKey(r),
        },
      }) : ''}
    </span>`;
  }).join('');
  el.querySelectorAll('.chat-taskref-remove').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const c = btn.dataset.cid;
      const idx = Number(btn.dataset.index);
      const projectionId = String(btn.dataset.projectionId || '');
      try {
        if (projectionId) {
          // 资产挂载是"持续生效"的（每轮注入都会重判），不是一次性消息引用：
          // 移除即撤销，下一轮起不再带入，历史与使用记录保留（US-601 AC3）。
          await window.cogseed.invoke('recall.projections.revokePinned', { projectionId });
        } else if (c) {
          await window.cogseed.invoke('conversations.taskRefs.remove', { cid: c, index: idx });
        } else {
          _pendingNewChatRefs = (_pendingNewChatRefs || []).filter((_, i) => i !== idx);
        }
      } catch (err) {
        _agentsLog.warn('task ref remove failed', err);
      }
      renderChatTaskRefChips();
    });
  });
}

/** 渲染两个 composer 的引用条：conversation = 已挂载资产（投影）+ task_references
 *  产物；new-chat = pending。资产挂载不在 task_references 里（它走投影通道），
 *  两类必须一起显示，否则用户挂上去的东西在 composer 里看不见。 */
function renderChatTaskRefChips() {
  const cid = (typeof currentCid === 'string') ? currentCid : '';
  const convEl = document.getElementById('chat-taskrefs');
  if (convEl) {
    if (!cid) { convEl.style.display = 'none'; convEl.innerHTML = ''; }
    else {
      (async () => {
        try {
          const [res, pinned] = await Promise.all([
            window.cogseed.invoke('conversations.taskRefs.list', { cid }),
            window.cogseed.invoke('recall.projections.pinnedAssets', { cid }).catch(() => null),
          ]);
          const refs = Array.isArray(res && res.references) ? res.references : [];
          const assets = (Array.isArray(pinned && pinned.items) ? pinned.items : []).map((item) => ({
            kind: 'asset',
            name: String(item.title || ''),
            asset_id: String(item.assetId || ''),
            version: String(item.version || ''),
            projection_id: String(item.projectionId || ''),
          }));
          _renderTaskRefChips(convEl, [...assets, ...refs], cid);
        } catch (_) { convEl.style.display = 'none'; }
      })();
    }
  }
  const ncEl = document.getElementById('new-chat-taskrefs');
  if (ncEl) _renderTaskRefChips(ncEl, _pendingNewChatRefs || [], '');
}

/** 发送后清空 composer 引用条（视觉反馈：引用已随消息发出；服务端 task_references 保留）。 */
function clearChatTaskRefChips() {
  const convEl = document.getElementById('chat-taskrefs');
  if (convEl) { convEl.style.display = 'none'; convEl.innerHTML = ''; }
  const ncEl = document.getElementById('new-chat-taskrefs');
  if (ncEl) { ncEl.style.display = 'none'; ncEl.innerHTML = ''; }
}

/** new-chat 提交：把 @ 选的 pending 引用落地到新建会话（发送前调用）。
 *  产物 → task_references（发送时后端并入 AI 可读）；资产 → 投影挂载
 *  （attach 需要 cid，所以必须等会话建好；版本在此刻冻结）。 */
async function commitNewChatTaskRefs(convId) {
  const refs = _pendingNewChatRefs || [];
  // 先清缓冲再逐条落地：任何一条失败都不留半冻结状态（Edge Case：引用在
  // 发送前被暂停/撤权 → 如实说明，chip 不残留）。
  _pendingNewChatRefs = [];
  renderChatTaskRefChips();
  if (!convId || !refs.length) return;
  for (const r of refs.slice(0, 20)) {
    if (r.kind === 'asset') {
      const res = await window.cogseed.invoke('recall.projections.attachToConversation', {
        assetId: String(r.asset_id || ''),
        conversationId: convId,
      }).catch((err) => {
        _agentsLog.warn('asset attach for new chat failed', err);
        return null;
      });
      if (!res || res.ok === false) await _reportAssetRefBlocked(res || {}, r.name);
      continue;
    }
    try {
      await window.cogseed.invoke('conversations.taskRefs.add', { cid: convId, reference: r });
    } catch (err) {
      _agentsLog.warn('taskRefs.add for new chat failed', err);
    }
  }
  renderChatTaskRefChips();
}

async function _commitTaskRef(reference, anchorId) {
  const target = _targetFromPickerAnchor(anchorId);
  if (target === 'conversation') {
    const cid = (typeof currentCid === 'string') ? currentCid : '';
    if (!cid) return false;
    try {
      const res = await window.cogseed.invoke('conversations.taskRefs.add', { cid, reference });
      if (res && res.error) throw new Error(res.error);
    } catch (err) {
      _agentsLog.warn('taskRefs.add failed', err);
      if (typeof uiToast === 'function') uiToast(t('agent_picker.ref_add_failed', '添加引用失败'), { variant: 'warning' });
      return false;
    }
    renderChatTaskRefChips();
    return true;
  }
  if (target === 'new-chat') {
    const pending = _pendingNewChatRefs || [];
    const dup = pending.some((r) => _sameTaskRefKey(r) === _sameTaskRefKey(reference));
    if (!dup) {
      if (pending.length >= 20) {
        if (typeof uiToast === 'function') uiToast(t('agent_picker.ref_too_many', '引用数量已达上限'), { variant: 'warning' });
        return false;
      }
      pending.push(reference);
      _pendingNewChatRefs = pending;
    }
    renderChatTaskRefChips();
    return true;
  }
  return false;
}

async function _triggerArtifactRef(itemName, dataset, anchorId) {
  const target = _targetFromPickerAnchor(anchorId);
  const name = dataset.fileName || dataset.name || itemName || '';
  if (!name) return;
  _agentsTrackClick(target === 'auto' ? 'auto_artifact_select' : 'chat_artifact_select', { target, name });
  _consumeAtKeyChar();
  const reference = {
    kind: 'artifact',
    name,
    ...(dataset.sourceCid ? { source_cid: dataset.sourceCid } : {}),
    ...(dataset.sourceTitle ? { source_title: dataset.sourceTitle } : {}),
    file_name: dataset.fileName || name,
  };
  const ok = await _commitTaskRef(reference, anchorId);
  const inputId = target === 'new-chat' ? 'new-chat-input' : 'chat-input';
  _focusInput(document.getElementById(inputId));
  if (ok && typeof uiToast === 'function') {
    uiToast(t('agent_picker.ref_added', '已添加引用'), { variant: 'success', timeoutMs: 1500 });
  }
}

/** 引用被拦/失败的统一出口（US-601 AC4 / US-604 AC1：阻止必须可见并说明是
 *  哪条规则，不静默）。优先用认知资产模块的码表（blockRule → 四语规则名，
 *  只给标题与规则，不上屏主进程英文原文、不露内部 id、不含正文）；模块还没
 *  加载时退回一句通用说明——宁可笼统，也不把 `not eligible: aa-xxx` 甩给用户。 */
async function _reportAssetRefBlocked(result, title) {
  const detail = {
    code: String((result && result.code) || ''),
    blockRule: String((result && result.blockRule) || ''),
  };
  const ns = window.CogAssets;
  if (ns && typeof ns.reportBlocked === 'function') {
    await ns.reportBlocked(detail, title);
    return;
  }
  if (typeof uiToast === 'function') {
    uiToast(t('agent_picker.ref_blocked'), { variant: 'warning', timeoutMs: 6000 });
  }
}

/** 已有会话：@ 选中即挂载（confirmed 投影 + 冻结在用版 + 回执卡 + 可撤销）。
 *  不走 task_references——那条通道无版本、无权限校验、无回执、无撤销，且会与
 *  投影注入在同一次模型调用里把同一资产塞两遍。 */
async function _attachAssetRef(reference) {
  const cid = (typeof currentCid === 'string') ? currentCid : '';
  const assetId = String(reference.asset_id || '');
  if (!cid || !assetId) return false;
  // 接收者已知就把 agentId 一起送进准入判定：目标 Agent 白名单当场生效，
  //  不必等到发送那一轮才被静默丢掉（US-604 AC2）。
  const recipient = typeof getChatRecipient === 'function' ? getChatRecipient() : null;
  const agentId = recipient && recipient.kind === 'agent' ? String(recipient.id || '') : '';
  let res = null;
  try {
    res = await window.cogseed.invoke('recall.projections.attachToConversation', {
      assetId,
      conversationId: cid,
      ...(agentId ? { agentId } : {}),
    });
  } catch (err) {
    _agentsLog.warn('asset attach failed', err);
    await _reportAssetRefBlocked({}, reference.name);
    return false;
  }
  if (!res || res.ok === false) {
    await _reportAssetRefBlocked(res || {}, reference.name);
    return false;
  }
  const frozen = (res.projection && res.projection.assetVersions) || {};
  const version = String(frozen[assetId] || reference.version || '');
  renderChatTaskRefChips();
  if (typeof uiToast === 'function') {
    // 注意 t 的签名是 (key, vars)：内联中文只作缺键兜底时的第二参（会被当 vars
    // 忽略），要带占位符必须走 vars 对象。
    uiToast(version
      ? t('agent_picker.ref_attached_version', { title: reference.name, version })
      : t('agent_picker.ref_attached', { title: reference.name }),
    { variant: 'success', timeoutMs: 1500 });
  }
  return true;
}

/** 新建任务：还没有 cid，挂载进 pending 缓冲，会话建好后由
 *  commitNewChatTaskRefs 统一落地。 */
function _queuePendingAssetRef(reference) {
  const pending = _pendingNewChatRefs || [];
  const dup = pending.some((r) => _sameTaskRefKey(r) === _sameTaskRefKey(reference));
  if (!dup) {
    if (pending.length >= 20) {
      if (typeof uiToast === 'function') uiToast(t('agent_picker.ref_too_many'), { variant: 'warning' });
      return false;
    }
    pending.push(reference);
    _pendingNewChatRefs = pending;
  }
  renderChatTaskRefChips();
  if (!dup && typeof uiToast === 'function') {
    uiToast(t('agent_picker.ref_added'), { variant: 'success', timeoutMs: 1500 });
  }
  return true;
}

async function _triggerAssetRef(itemName, dataset, anchorId) {
  const target = _targetFromPickerAnchor(anchorId);
  const name = dataset.name || itemName || '';
  if (!name) return;
  _consumeAtKeyChar();
  const reference = {
    kind: 'asset',
    name,
    ...(dataset.assetId ? { asset_id: dataset.assetId } : {}),
    ...(dataset.assetType ? { asset_type: dataset.assetType } : {}),
    ...(dataset.assetVersion ? { version: String(dataset.assetVersion) } : {}),
    ...(dataset.assetStatus ? { status: String(dataset.assetStatus) } : {}),
  };
  const ok = target === 'new-chat'
    ? _queuePendingAssetRef(reference)
    : await _attachAssetRef(reference);
  const inputId = target === 'new-chat' ? 'new-chat-input' : 'chat-input';
  _focusInput(document.getElementById(inputId));
  return ok;
}

async function _triggerPickerItem(kind, itemId, itemName, anchorId, dataset) {
  const target = _targetFromPickerAnchor(anchorId);
  if (kind === 'skill') {
    const skillId = String(itemId || itemName || '');
    _agentsTrackClick(target === 'auto' ? 'auto_skill_select' : 'chat_skill_select', {
      target,
      skill_id: skillId,
    });
    _consumeAtKeyChar();
    setChatSkill(target, itemId, itemName || itemId);
    const inputId = target === 'new-chat'
      ? 'new-chat-input'
      : (target === 'auto' ? 'auto-task-input' : 'chat-input');
    _focusInput(document.getElementById(inputId));
    return;
  }
  if (kind === 'connector') {
    _consumeAtKeyChar();
    setChatConnector(target, itemId, itemName || itemId);
    const inputId = target === 'new-chat'
      ? 'new-chat-input'
      : (target === 'auto' ? 'auto-task-input' : 'chat-input');
    _focusInput(document.getElementById(inputId));
    return;
  }
  if (kind === 'library') {
    await _triggerLibraryFile(dataset || {}, anchorId);
    return;
  }
  if (kind === 'ontology_group') {
    _triggerOntologyGroup(itemId, itemName, anchorId);
    return;
  }
  if (kind === 'artifact') {
    await _triggerArtifactRef(itemName, dataset || {}, anchorId);
    return;
  }
  if (kind === 'asset') {
    await _triggerAssetRef(itemName, dataset || {}, anchorId);
    return;
  }
  await _triggerAgent(itemId, itemName, anchorId);
}

/**
 * 本体分组行的点击处理：不走 _triggerAgent/_triggerLibraryFile 那种"触发即关闭
 * picker"的分支，而是切换该分组的勾选状态（类似多选下拉）。第一次选中会顺带
 * 消费掉输入框里那个 `@` 字符（跟其余 tab 一致）；之后的多选不会再有 `@` 可消费
 * （_consumeAtKeyChar 在标记已清空时是安全的空操作）。选中/取消不关闭 picker，
 * 也不 focus 回输入框——用户还在挑选，focus 跳走会打断多选操作。
 */
function _triggerOntologyGroup(groupId, groupTitle, anchorId) {
  const target = _targetFromPickerAnchor(anchorId);
  const alreadySelected = (typeof getChatUseOntologyGroups === 'function')
    ? getChatUseOntologyGroups(target).some((sel) => sel.id === groupId)
    : false;
  _consumeAtKeyChar();
  if (alreadySelected) {
    if (typeof removeChatUseOntologyGroup === 'function') removeChatUseOntologyGroup(target, groupId);
  } else {
    if (typeof addChatUseOntologyGroup === 'function') addChatUseOntologyGroup(target, groupId, groupTitle);
  }
  // Re-render just the list so the checkbox reflects the new state; the
  // search input keeps focus and the picker stays open for further picks.
  const listEl = document.getElementById('agent-picker-list');
  const search = document.getElementById('agent-picker-search');
  if (listEl) _renderOntologyPickerList(listEl, search ? search.value : '', anchorId);
}

function _libraryPickerInputIdForTarget(target) {
  if (target === 'new-chat') return 'new-chat-input';
  if (target === 'auto') return 'auto-task-input';
  return 'chat-input';
}

function _libraryPickerDraftCidFor(anchorId, target) {
  if (target === 'new-chat') return window.COMMANDER_DRAFT_CID;
  if (target === 'conversation') {
    return (typeof currentCid !== 'undefined') ? (currentCid || '') : '';
  }
  return '';
}

async function _triggerLibraryFile(dataset, anchorId) {
  const target = _targetFromPickerAnchor(anchorId);
  // 空间化后仅全局上下文库（contexts）可挂草稿；project scope 已删。
  const scope = 'global';
  const rel = dataset.libraryRel || '';
  if (!rel) return;
  if (target === 'auto') {
    try {
      if (typeof window._autoAttachLibraryFile !== 'function') throw new Error('auto_attach_unavailable');
      await window._autoAttachLibraryFile({ scope, rel });
      _consumeAtKeyChar();
      _focusInput(document.getElementById('auto-task-input'));
    } catch (err) {
      const reason = String((err && err.message) || err || 'failed');
      if (typeof uiAlert === 'function') await uiAlert(t('agent_picker.library_attach_failed', { reason }));
    }
    return;
  }
  const cid = _libraryPickerDraftCidFor(anchorId, target);
  if (!cid) return;

  const channel = 'contexts.attachToDraft';
  const payload = { relPath: rel };
  const inputId = _libraryPickerInputIdForTarget(target);
  const telemetry = {
    target,
    scope,
    has_project: false,
  };
  try {
    const attached = await window.attachKbFileToDraft(
      channel,
      payload,
      cid,
      () => {
        if (target === 'new-chat' && typeof setView === 'function') setView('new-chat');
      },
    );
    if (attached === false) return;
    _agentsTrackEvent('chat_library_attach_result', { ...telemetry, result: 'success' });
    _consumeAtKeyChar();
    _focusInput(document.getElementById(inputId));
  } catch (err) {
    const reason = String((err && err.message) || err || 'failed');
    _agentsTrackEvent('chat_library_attach_result', { ...telemetry, result: 'failure' });
    _agentsTrackError('chat_library_attach', {
      ...telemetry,
      error_type: 'operation',
      error_message: 'library_attach_failed',
    });
    if (typeof uiAlert === 'function') await uiAlert(t('agent_picker.library_attach_failed', { reason }));
  }
}

// Route an agent selection to the right behaviour based on which button
// triggered the picker:
//   - recipient chip / @ picker → update the persistent recipient chip.
//   - other anchors → spin up a fresh conversation for that agent.
async function _triggerAgent(agentId, agentName, anchorId) {
  if (anchorId === 'auto-recipient-chip') {
    // Auto modal owns its own recipient state; route the picked agent
    // (or commander) to its registered handler instead of touching any
    // conversation-scoped chat state.
    const rec = (agentId === '__commander__')
      ? { kind: 'commander' }
      : { kind: 'agent', id: agentId, name: agentName || agentId };
    const resourceAgentId = rec.kind === 'commander' ? _COMMANDER_AGENT_ID : String(agentId || '');
    _agentsTrackClick('auto_agent_select', {
      target: 'auto',
      recipient_type: rec.kind,
      agent_id: rec.kind === 'agent' ? String(agentId || '') : '',
    });
    if (typeof window !== 'undefined' && typeof window._autoOnRecipientPicked === 'function') {
      window._autoOnRecipientPicked(rec);
    }
    _consumeAtKeyChar();
    _focusInput(document.getElementById('auto-task-input'));
    return;
  }
  const isRecipientAnchor = anchorId === 'chat-recipient-chip'
    || anchorId === 'new-chat-recipient-chip';
  if (isRecipientAnchor) {
    const target = _targetFromPickerAnchor(anchorId);
    const resourceAgentId = agentId === '__commander__' ? _COMMANDER_AGENT_ID : String(agentId || '');
    _agentsTrackClick('chat_agent_select', {
      target,
      recipient_type: agentId === '__commander__' ? 'commander' : 'agent',
      agent_id: agentId === '__commander__' ? '' : String(agentId || ''),
    });
    if (agentId === '__commander__') {
      setChatRecipient(target, { kind: 'commander' });
    } else {
      setChatRecipient(target, { kind: 'agent', id: agentId, name: agentName || agentId });
    }
    // If the picker was opened by the user typing `@` in the textarea, that
    // `@` is now redundant (the chip carries the recipient) and would also
    // leak into the sent text — strip it.
    _consumeAtKeyChar();
    const inputId = target === 'new-chat' ? 'new-chat-input' : 'chat-input';
    _focusInput(document.getElementById(inputId));
    return;
  }
  // Sidebar / agent-detail "use" button → spin up a fresh conversation
  await useAgent(agentId);
}

// `@`-keystroke bookkeeping so a successful picker selection can remove the
// `@` the user just typed. Cleared on every open; consumed on selection.
let _atKeyMark = null; // { inputId, posAfter } | null

function _consumeAtKeyChar() {
  const m = _atKeyMark;
  _atKeyMark = null;
  if (!m) return null;
  const ta = document.getElementById(m.inputId);
  if (!ta) return null;
  const atIdx = m.posAfter - 1;
  if (atIdx < 0 || ta.value.charAt(atIdx) !== '@') return null;
  ta.value = ta.value.slice(0, atIdx) + ta.value.slice(atIdx + 1);
  try { ta.setSelectionRange(atIdx, atIdx); } catch (_) {}
  if (typeof autoGrow === 'function') autoGrow(ta, 200);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  return ta;
}

function _focusInput(input) {
  // Defer to the next tick so the picker's outside-click handler can finish
  // closing first; otherwise focus jumps back to the picker on some browsers.
  setTimeout(() => {
    try {
      if (typeof focusChatRichComposer === 'function' && focusChatRichComposer(input)) return;
      input.focus();
    } catch (_) {}
  }, 0);
}

// Recipient chip + composer textarea anchor pairs. Three sticky composers
// (commander conversation, new-chat landing, project detail) get bound at
// boot from this table; the auto modal calls `bindRecipientAnchor`
// directly when it mounts so its DOM ID joins the wiring on the fly.
const _RECIPIENT_ANCHOR_PAIRS = [
  { chip: 'chat-recipient-chip',         input: 'chat-input' },
  { chip: 'new-chat-recipient-chip',     input: 'new-chat-input' },
];

// Backspace right after a `@<name>` token (with or without the trailing
// space the picker inserts) removes the whole mention as one unit —
// character-by-character deletion of `@<CJK-name> ` is annoying when the
// user picked the wrong agent. Matches the bus mention regex's charset so
// CJK names work.
const _MENTION_DELETE_RE = /@[A-Za-z0-9_一-鿿-]+ ?$/u;

function _recipientTextareaFromEventTarget(target) {
  if (!target) return null;
  const inputId = target.dataset?.richInputId || target.id || '';
  if (inputId) {
    const input = document.getElementById(inputId);
    if (input) return input;
  }
  return target;
}

/** 纯 textarea 兜底路径的标记删除（无富编辑器时使用）。
 *  富编辑器**不得**走这里：contenteditable 里的标记是不可编辑原子节点，Chromium
 *  的原生删除会把它整块移除并进入 undo 栈，而这里会 preventDefault + 直接改写
 *  value，撤销栈就断了（验收报告 MA-06）。 */
function _onMentionBackspace(e) {
  if (e.key !== 'Backspace') return;
  if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
  const ta = _recipientTextareaFromEventTarget(e.currentTarget);
  if (!ta || typeof ta.selectionStart !== 'number') return;
  if (ta.selectionStart !== ta.selectionEnd) return; // user has a selection — let default handle
  const caret = ta.selectionStart;
  if (caret === 0) return;
  const left = ta.value.slice(0, caret);
  const m = _MENTION_DELETE_RE.exec(left);
  if (!m) return;
  const start = caret - m[0].length;
  e.preventDefault();
  ta.value = ta.value.slice(0, start) + ta.value.slice(caret);
  try { ta.setSelectionRange(start, start); } catch (_) {}
  if (typeof autoGrow === 'function') autoGrow(ta, 200);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

function _atKeyOpener(chipId) {
  return (e) => {
    if (e.key !== '@') return;
    const btn = document.getElementById(chipId);
    if (!btn) return;
    const ta = _recipientTextareaFromEventTarget(e.currentTarget);
    if (!ta) return;
    setTimeout(() => {
      try {
        if (typeof getChatRichComposerSelection === 'function') getChatRichComposerSelection(ta);
      } catch (_) {}
      _atKeyMark = {
        inputId: ta.id || '',
        posAfter: typeof ta.selectionStart === 'number' ? ta.selectionStart : 0,
      };
      // 正文 `@`：本条点名模式（勾选即插入点名标记，不再改写接收者）。
      const composerMode = _composerMemberModeForChip(chipId);
      if (composerMode) _openAgentPicker(btn, { mode: 'mentions' });
      else _openAgentPicker(btn);
    }, 0);
  };
}

/** auto 弹窗的接收者入口保持旧的单选语义（它有自己的接收者状态与回调）；
 *  两个主 composer（会话 / 新建任务）才走多 Agent 模式。 */
function _composerMemberModeForChip(chipId) {
  if (chipId === 'auto-recipient-chip') return false;
  return typeof window.composerMembers === 'object' && window.composerMembers !== null;
}

// Wire (chip → click opens picker) + (textarea → `@` opens picker,
// Backspace deletes whole mention). Guarded with dataset flags so calling
// this twice for the same anchor is a no-op. Called at boot for the three
// sticky composers AND on demand by `modules/auto.js` when its modal
// mounts (registers the 4th `'auto-recipient-chip'` anchor).
function bindRecipientAnchor(chipId, inputId) {
  const btn = document.getElementById(chipId);
  if (btn && btn.dataset.bound !== '1') {
    btn.dataset.bound = '1';
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      _atKeyMark = null; // chip click is not a `@`-keystroke trigger
      const picker = document.getElementById('agent-picker');
      if (picker && picker.style.display !== 'none' && picker.dataset.anchorId === chipId) {
        _closeAgentPicker();
      } else {
        // 底部 Agent 入口管理「会话成员」（多选）。
        _openAgentPicker(btn, _composerMemberModeForChip(chipId) ? { mode: 'members' } : {});
      }
    });
  }
  const ta = document.getElementById(inputId);
  const bindInput = (el) => {
    if (!el || el.dataset.atBound === '1') return;
    el.dataset.atBound = '1';
    el.addEventListener('keydown', _atKeyOpener(chipId));
    el.addEventListener('keydown', _onMentionBackspace);
  };
  bindInput(ta);
  if (typeof getChatRichComposerEditor === 'function') {
    try {
      const rich = getChatRichComposerEditor(inputId);
      if (rich && rich.dataset.atBound !== '1') {
        rich.dataset.atBound = '1';
        // 富编辑器只绑 `@` 打开器：标记是不可编辑的原子节点，删除交给 Chromium
        // 原生处理才会进入原生 undo 栈（conversation.js 的 editor keydown 明确
        // 不拦截 Backspace/Delete）。旧的 textarea 版 Backspace 处理会
        // preventDefault 并直接改写 value，绕过 undo 栈——真机现象：从成员列表
        // 选 Codex 后按 Backspace 删掉标记，Cmd+Z 无法恢复（验收报告 MA-06）。
        rich.addEventListener('keydown', _atKeyOpener(chipId));
      }
    } catch (_) {}
  }
}

/** 当前可派发的 Agent 目录（picker 列表与 composer 候选共用同一口径）：
 *  禁用的、management_only 的、以及运行时既非进程内也非已知 CLI 的不进候选；
 *  外接 Agent（cli / p3394-gateway）由运行时可执行性判定（executableCliRuntimes
 *  覆盖 p3394-gateway 实例的 cli 名），与派发侧豁免口径不冲突。 */
function _executableAgentCatalog() {
  const executableCliRuntimes = new Set(['claude', 'codex', 'openclaw', 'opencode', 'hermes', 'workbuddy']);
  return (_agentsCache || []).filter((a) => {
    if (a.enabled === false || a.interaction_mode === 'management_only') return false;
    const runtime = a.runtime;
    return !runtime || runtime.kind === 'in_process' || executableCliRuntimes.has(runtime.cli);
  });
}

/** 多 Agent 候选的空间作用域拆分 —— 列表与候选共用的唯一事实来源。
 *
 *  内部 Task Agent 受空间派生集约束（空间的「能力配置」语义）；
 *  **外接 Agent（cli / p3394-gateway）恒放行**，与主进程派发侧同口径：
 *  features/group_chat/bus.ts 的空间过滤显式豁免外接 Agent（它们有独立凭据、
 *  由用户显式选择，按空间丢弃只会把消息退回指挥官）。渲染层若继续一刀切过滤，
 *  就会出现「智能体页面可见、`@` 候选里静默消失」——界面藏了一个运行时愿意
 *  执行的成员。
 *
 *  @param list 只读 Agent 目录（window.getComposerAgentList）
 *  @param boundAgentIds 空间派生集；null = 无空间作用域（全局可见）
 *  @returns {{ candidates: any[], outOfScope: any[] }} outOfScope 仍需展示原因，
 *           不允许静默丢弃。 */
function splitComposerAgentCandidates(list, boundAgentIds) {
  const candidates = [];
  const outOfScope = [];
  for (const agent of (Array.isArray(list) ? list : [])) {
    if (!agent || !agent.agent_id) continue;
    if (!boundAgentIds || _isExternalCliAgent(agent) || boundAgentIds.has(agent.agent_id)) {
      candidates.push(agent);
      continue;
    }
    outOfScope.push(agent);
  }
  return { candidates, outOfScope };
}

if (typeof window !== 'undefined') {
  window.bindRecipientAnchor = bindRecipientAnchor;
  window.refreshAgentPickerContext = refreshAgentPickerContext;
  window.renderChatTaskRefChips = renderChatTaskRefChips;
  window.commitNewChatTaskRefs = commitNewChatTaskRefs;
  window.clearChatTaskRefChips = clearChatTaskRefChips;
  window.updateAgentPickerPlaceholders = updateAgentPickerPlaceholders;
  // 多 Agent 选择（composer-members.js）需要的只读 Agent 目录：身份解析、
  // 点名标记、按来源分组都读它（**不过滤**——否则跨会话恢复的成员会被误判成
  // 内部成员）。候选列表单独走下面的 candidates，与既有 Agents 页签同口径。
  window.getComposerAgentList = () => (Array.isArray(_agentsCache) ? _agentsCache : []);
  // 候选列表：与 picker 相同的「可派发」口径（enabled/management_only/可执行
  // 运行时）+ 空间作用域过滤；被排除的内部 Task Agent 单独回报，让列表
  // 显示原因而不是静默消失（PRD AC-04）。
  window.getComposerAgentCandidates = () => (
    splitComposerAgentCandidates(_executableAgentCatalog(), _pickerBoundAgentIds).candidates
  );
  window.getComposerOutOfScopeAgents = () => (
    splitComposerAgentCandidates(_executableAgentCatalog(), _pickerBoundAgentIds).outOfScope
  );
  // 纯函数测试缝（唯一的拆分事实来源，picker 列表与 composer 候选共用）。
  window.splitComposerAgentCandidates = splitComposerAgentCandidates;
  // P1-A：受控导航入口。目标由原管理/空间页再次验证；不接受任意 URL/路径，
  // 不在选择器内启用、确认授权或发送，且保留当前会话、空间与草稿。
  window.openAssistantAvailabilityTarget = async (action, agentId) => {
    const act = String(action || '');
    const id = String(agentId || '');
    // Leave the composer picker through its owning popover close path so a
    // stale overlay never covers the destination page. `closeAll` takes an
    // exception kind, so call it with no argument to close every chooser.
    try { if (typeof window.closeComposerPopovers === 'function') window.closeComposerPopovers(); } catch (_) { /* ignore */ }
    if (act === 'manage_space') {
      if (typeof setView === 'function') setView('workspace');
      return true;
    }
    if (act === 'manage_agent' || act === 'manage_connection' || act === 'review_permission') {
      if (typeof setView === 'function') setView('agents');
      if (id && Array.isArray(_agentsCache) && _agentsCache.some((entry) => entry && entry.agent_id === id)) {
        try { await selectAgent(id); } catch (_) { /* 原管理页保留自己的失败提示 */ }
      }
      return true;
    }
    return false;
  };
  // 项目没有任何绑定 Agent 时，候选列表要给出与 Agents 页签相同的提示。
  window.getComposerMemberScopeHint = () => (
    _pickerBoundAgentIds && _pickerBoundAgentIds.size === 0 ? t('agents.no_project_agents') : ''
  );
}

function bindAgentPickers() {
  // Re-bindable helper: wire the recipient chips on both chat panels +
  // under anchorIds. Guarded with dataset.bound so a second call is a no-op.
  document.querySelectorAll('[data-agent-picker-tab]').forEach((btn) => {
    if (btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      _setAgentPickerTab(btn.dataset.agentPickerTab || 'agents');
    });
  });
  const searchInput = document.getElementById('agent-picker-search');
  searchInput?.addEventListener('input', () => {
    _renderAgentPickerList(searchInput.value);
  });
  searchInput?.addEventListener('keydown', (e) => {
    // IME composition guard (CLAUDE.md §8): Enter / Arrow keys belong to
    // the IME while a Chinese / Japanese / Korean candidate is being
    // composed; without this early-return, pressing Enter to commit an
    // English candidate would also fire our select-active-item handler.
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { _atKeyMark = null; _closeAgentPicker({ returnFocus: true }); e.preventDefault(); return; }
    if ((e.key === 'Backspace' || e.key === 'Delete') && !searchInput.value && _atKeyMark) {
      const input = _consumeAtKeyChar();
      _closeAgentPicker();
      if (input) _focusInput(input);
      e.preventDefault();
      return;
    }
    if (e.key === 'ArrowRight') { _moveAgentPickerTab(1); e.preventDefault(); return; }
    if (e.key === 'ArrowLeft')  { _moveAgentPickerTab(-1); e.preventDefault(); return; }
    if (e.key === 'ArrowDown') { _moveAgentPickerActive(1); e.preventDefault(); return; }
    if (e.key === 'ArrowUp')   { _moveAgentPickerActive(-1); e.preventDefault(); return; }
    if (e.key === 'Enter') {
      const listEl = document.getElementById('agent-picker-list');
      const active = listEl?.querySelector(_PICKER_ROW_ACTIVE_SELECTOR)
        || listEl?.querySelector(_PICKER_ROW_SELECTOR);
      if (active) { active.click(); e.preventDefault(); }
    }
  });
  // 多选模式的底部「完成」：收起列表并把焦点还给输入框（PRD FR-006）。
  const pickerEl = document.getElementById('agent-picker');
  if (pickerEl && pickerEl.dataset.membersFootBound !== '1') {
    pickerEl.dataset.membersFootBound = '1';
    pickerEl.addEventListener('click', (e) => {
      if (!e.target.closest('[data-composer-members-done]')) return;
      e.stopPropagation();
      _closeAgentPicker({ returnFocus: true });
    });
  }
  for (const { chip, input } of _RECIPIENT_ANCHOR_PAIRS) {
    bindRecipientAnchor(chip, input);
  }
  // One global click handler is enough — guard with a flag on the picker.
  const picker = document.getElementById('agent-picker');
  if (picker && !picker.dataset.outsideBound) {
    picker.dataset.outsideBound = '1';
    document.addEventListener('click', (e) => {
      if (!picker || picker.style.display === 'none') return;
      // 勾选成员后候选列表会被重建，事件目标随之脱离 DOM —— 此时
      // `picker.contains(e.target)` 为 false，「选中一项」会被误判成外部点击而关闭
      // 弹窗（验收报告 MA-07：选 CogSeed 后列表立即关闭，连续多选做不下去）。
      // composedPath() 在派发时捕获路径，节点被移除也不受影响。
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (path.includes(picker) || picker.contains(e.target)) return;
      const anchorId = picker.dataset.anchorId;
      const anchorEl = anchorId ? document.getElementById(anchorId) : null;
      if (anchorEl && anchorEl.contains(e.target)) return;
      _atKeyMark = null;
      _closeAgentPicker();
    });
    window.addEventListener('i18n-change', () => {
      _updateAgentPickerChrome();
      if (picker.style.display !== 'none') {
        const search = document.getElementById('agent-picker-search');
        _renderAgentPickerList(search ? search.value : '');
      }
    });
  }

}
