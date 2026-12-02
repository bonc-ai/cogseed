const _skillsLog = createLogger('skills');
// ─── Skills ───

let _skillsCache = null;
// Read-only open-tier entries. External packages render as package cards,
// while machine-global folders still render their individual skills. Package
// SKILL.md files remain available to the agent layer, but are not expanded into
// a wall of user-facing recipe cards.
let _openSkillsCache = [];
let _packagesCache = [];
let _skillsLoadInFlight = null;
let _skillsSearchQuery = '';
// S4（specs/009-agent-skill-pages）：技能页子视图（home = 平台，mine = 我的技能）。
let _skillsSubView = 'home';
// 「已安装的技能」状态筛选：'' 全部 / 'update' 有更新 / 'off' 已停用。
let _skillsInstalledFilter = '';
let _skillsCatalogWired = false;
// 「我的技能」来源筛选：'' 全部 / 'custom' 自定义 / 'local' 本机已有（外部包 + 全局文件夹）。
let _skillsMineOrigin = '';
// 全局技能文件夹总开关（`global_skill_roots_enabled`）；null = 还没读到。
let _skillsGlobalRootsEnabled = null;
let _skillsSearchComposing = false;
// 从认知技能「新建认知技能」进入创建弹窗时置位：创建成功后补写归属标记。
let _createAsCognition = false;
let _selectedSkill = null;    // { source, id }
// Separate detail-entry and list generations: identity alone cannot reject A→B→A.
let _skillEvolutionGeneration = 0;
let _skillEvolutionState = null;
let _skillEvolutionDetailEntry = null;
let _skillEvolutionObserver = null;
let _expandedGlobalSkillGroups = new Set();
const _GLOBAL_SKILL_GROUP_MIN = 2;


function _skillSource(source) {
  return (typeof normalizeCatalogSource === 'function')
    ? normalizeCatalogSource(source)
    : String(source || '');
}

function _isSkillPlatformSource(source) {
  return (typeof isMarketplaceCatalogSource === 'function')
    ? isMarketplaceCatalogSource(source)
    : _skillSource(source) === 'marketplace';
}

function _skillUiIconHtml(name, className) {
  if (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function') {
    return window.uiIconHtml(name, className);
  }
  return '';
}

function _skillUiButton(options) {
  if (typeof window.uiButton !== 'function') throw new Error('skills require uiButton');
  return window.uiButton(options);
}

function _skillUiIconButton(options) {
  if (typeof window.uiIconButton !== 'function') throw new Error('skills require uiIconButton');
  return window.uiIconButton(options);
}

function _skillUiSegmentedControl(options) {
  if (typeof window.uiSegmentedControl !== 'function') throw new Error('skills require uiSegmentedControl');
  return window.uiSegmentedControl(options);
}

function _skillUiInput(options) {
  if (typeof window.uiInput !== 'function') throw new Error('skills require uiInput');
  return window.uiInput(options);
}

function _skillUiTextarea(options) {
  if (typeof window.uiTextarea !== 'function') throw new Error('skills require uiTextarea');
  return window.uiTextarea(options);
}

function _skillUiEmptyState(options) {
  if (typeof window.uiEmptyState !== 'function') throw new Error('skills require uiEmptyState');
  return window.uiEmptyState(options);
}

function _skillCardChipsHtml(s) {
  const lang = getLang();
  const parts = [];
  if (_isHubSkillDisabled(s)) parts.push(uiStatusPill({ label: t('marketplace.state_disabled'), tone: 'attention' }));
  // 技能卡片不再展示版本号（产品口径：技能库技能下方只留分类/安全状态 chip）。
  const catLabel = _resolveCategoryLabel(s && s.category, lang);
  if (catLabel) parts.push(`<span class="skill-card-chip">${escapeHtml(catLabel)}</span>`);
  // Withheld state leads the chip row: it explains why the card is inert, so it
  // has to be readable before the version/category chips.
  if (_isSkillWithheld(s)) {
    parts.unshift(
      `<span class="skill-card-chip is-withheld" title="${escapeHtml(_withheldHint(s))}">`
      + `${escapeHtml(t('skills.security_withheld'))}</span>`,
    );
  } else {
    const verdict = s && s.security && s.security.verdict;
    // A waiver keeps the skill usable but must stay visible: without a chip the
    // card looks like any passing skill and the next person cannot tell that a
    // refusal is being carried by someone's dated decision.
    if (verdict && verdict.key === 'blocked_overridden' && verdict.overrideUntil) {
      parts.unshift(
        `<span class="skill-card-chip is-overridden" title="${escapeHtml(t('skills.security_override_chip_hint'))}">`
        + `${escapeHtml(t('skills.security_override_chip', { time: _formatDay(verdict.overrideUntil) }))}</span>`,
      );
    } else if (verdict && verdict.key === 'unchecked') {
      // "No badge" used to mean "never checked", which read as "nothing wrong".
      // The state gets words so absence is no longer a claim.
      parts.unshift(
        `<span class="skill-card-chip is-unchecked" title="${escapeHtml(t('skills.security_unchecked_hint'))}">`
        + `${escapeHtml(t('skills.security_unchecked_chip'))}</span>`,
      );
    }
  }
  return parts.join('');
}

function _isHubSkillDisabled(s) {
  return _isSkillPlatformSource(s?.source) && HubContentStatus.isHubContentDisabled(s);
}

/** True when the main process reported this skill as held back by the
 *  security-receipt check. Absent field = nothing to report (NOT "verified"). */
function _isSkillWithheld(s) {
  return !!(s && s.security && s.security.status === 'withheld');
}

/**
 * Why a withheld skill cannot be used, in the user's terms.
 *
 * `reason` separates two situations that used to render the same sentence:
 * the bytes moved after install (reinstalling fixes it) and a current scan
 * refused the content (reinstalling restores the exact bytes that were
 * refused, so the advice was both wrong and expensive). Each case names the
 * next action, and the unknown case says where to look instead of guessing.
 */
function _withheldHint(s) {
  const reason = String((s && s.security && s.security.reason) || '');
  switch (reason) {
    case 'blocked_by_findings':
      return t('skills.security_withheld_scan_hint');
    case 'payload_changed':
    case 'payload_unreadable':
      return t('skills.security_withheld_hint');
    // 检查标准/引擎变了：旧结论不再适用，重新检查就会重判。这几种都要说清
    // 「不是文件被改」，否则用户会去重装一个装不出区别的包。
    case 'validator_upgraded':
    case 'ruleset_changed':
    case 'scanner_ruleset_changed':
    case 'scanner_upgraded':
    case 'blocked_source_missing':
      return t('skills.security_withheld_stale_hint');
    default:
      return t('skills.security_withheld_hint_generic');
  }
}

/** "3 天前" for a scan timestamp. '' when absent, so callers can omit the clause
 *  rather than print a fake time. Mirrors connectors.js::_formatLastVerified. */
function _formatScannedAgo(iso) {
  const at = iso ? Date.parse(iso) : 0;
  if (!at || Number.isNaN(at)) return '';
  const mins = Math.floor((Date.now() - at) / 60000);
  if (mins < 1) return t('skills.security_scanned_just_now');
  if (mins < 60) return t('skills.security_scanned_minutes_ago', { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('skills.security_scanned_hours_ago', { n: hours });
  return t('skills.security_scanned_days_ago', { n: Math.floor(hours / 24) });
}

/** yyyy-MM-dd for an epoch-ms deadline; '—' when the value is unusable. */
function _formatDay(ms) {
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Shield badge for a marketplace skill's security state.
 *
 * Deliberately quiet for the healthy case: a filled shield with no text, so the
 * row reads as "checked" at a glance without competing with the skill's own
 * metadata. Only `withheld` gets a worded chip (see `_skillCardChipsHtml`),
 * because that is the one state the user has to act on.
 *
 * The tooltip carries the audit detail — verdict, when it was scanned, and the
 * validator build — so "was this actually checked, and when" is answerable
 * without a separate panel.
 */
function _skillSecurityBadgeHtml(s) {
  const sec = s && s.security;
  if (!sec || !sec.status) return '';
  const status = String(sec.status);
  // 被拦截的技能也保留盾牌：卡片的「已拦截」chip 解释状态，盾牌才是看证据的
  // 入口。此前这里直接返回 ''，于是安全上最需要被查看的那个技能反而没有入口。
  const withheld = status === 'withheld';

  const ago = _formatScannedAgo(sec.scannedAt);
  const lines = [];
  if (withheld) lines.push(`${t('skills.security_withheld')} · ${_withheldHint(s)}`);
  else if (status === 'verified') lines.push(t('skills.security_verified'));
  else if (status === 'risk') lines.push(t('skills.security_risk'));
  else lines.push(t('skills.security_unchecked'));
  if (ago) lines.push(ago);
  if (status === 'risk' && sec.findingCount) {
    lines.push(t('skills.security_findings', { n: sec.findingCount }));
  }
  // Deep-scan score, when a deep scan produced this verdict. Shown before the
  // version lines because it is the part a user can actually judge.
  if (typeof sec.securityScore === 'number') {
    lines.push(t('skills.security_score', { n: sec.securityScore }));
  }
  // Disclosures, not decorations. A verdict from fallback rules or a
  // non-isolated run has weaker standing than a clean isolated pass, and the
  // spec forbids presenting a degraded check as an unqualified one — so both
  // caveats are stated on the badge rather than left to a details pane the user
  // may never open.
  if (sec.rulesDegraded) lines.push(t('skills.security_rules_degraded'));
  if (sec.isolated === false) lines.push(t('skills.security_not_isolated'));
  // Which rule set stood behind the verdict. Stated because a `local` pass and a
  // `deep` pass are not equivalent — the local subset is regex-only and passes
  // payloads the full scanner blocks — so a badge that looked identical for both
  // would overstate the weaker one. Absent on older receipts, which record no
  // depth; those simply omit the line rather than claiming either.
  if (sec.scanner === 'deep') lines.push(t('skills.security_scanner_deep'));
  else if (sec.scanner === 'local') lines.push(t('skills.security_scanner_local'));
  if (sec.rulesetVersion) {
    lines.push(t('skills.security_ruleset', { version: sec.rulesetVersion }));
  } else if (sec.validatorVersion) {
    lines.push(t('skills.security_validator', { version: sec.validatorVersion }));
  }
  // A degraded-rules pass gets the risk styling rather than the clean one: the
  // colour is the only part most users read, so it must not say "fine" when the
  // check behind it was weakened. A `local`-only pass is the same situation by a
  // different route — the deep scanner never ran, and that subset clears content
  // the full ruleset blocks — so it is toned down too. `deep` and older receipts
  // with no recorded depth keep the plain verdict colour.
  const weakened = sec.rulesDegraded || sec.scanner === 'local';
  // A refused skill the user waived is still a refused skill; the marker stays,
  // and the waiver is stated in the tooltip rather than turning the badge green.
  const overridden = !!(sec.verdict && sec.verdict.key === 'blocked_overridden');
  const tone = (weakened && status === 'verified') || overridden || withheld ? 'risk'
    : status;
  if (overridden && sec.verdict && sec.verdict.overrideUntil) {
    lines.push(t('skills.security_override_until', { time: _formatDay(sec.verdict.overrideUntil) }));
  }
  // An icon, not a glyph: the state used to be carried by CSS `opacity` on an
  // emoji (verified .6 / risk .95), which at 11px was invisible in practice, and
  // an emoji ignores `color`, so "risk" and "fine" looked identical.
  // The button is a 24px hit target for the same reason: this is the only
  // affordance that opens the evidence panel, and it used to be 11×11.
  const glyph = tone === 'verified'
    ? _skillUiIconHtml('shield-check', 'skill-card-shield-icon')
    : _skillUiIconHtml('shield', 'skill-card-shield-icon');
  return `<button type="button" class="skill-card-shield is-${escapeHtml(tone)}"`
    + ` data-skill-security="${escapeHtml(String(s.id || ''))}"`
    + ` data-state="${escapeHtml(tone)}"`
    + ` title="${escapeHtml(lines.join(' · '))}" aria-label="${escapeHtml(lines.join(' · '))}">`
    + `${glyph}</button>`;

}

/**
 * Compose the security detail panel for one skill.
 *
 * Text rather than markup: it goes through `uiAlert`, which escapes its input —
 * so this inherits the existing modal's focus trap, Escape handling and IME
 * guard instead of hand-rolling another dialog.
 *
 * Every line is omitted when its datum is absent. A panel that printed
 * "score —" or "egress 0" for a receipt that never recorded either would assert
 * a measurement that was not taken; absent and zero are different claims.
 */
function _skillSecurityPanelText(s) {
  const sec = (s && s.security) || {};
  const L = [];

  const verdict = sec.status === 'withheld' ? t('skills.security_withheld')
    : sec.status === 'risk' ? t('skills.security_risk')
      : sec.status === 'verified' ? t('skills.security_verified')
        : t('skills.security_unchecked');
  L.push(verdict);
  if (typeof sec.securityScore === 'number') {
    L.push(`${t('skills.secpanel_score')}: ${sec.securityScore}/100`);
  }
  // Why a previously-good verdict stopped applying, e.g. the payload changed
  // after install. Only withheld receipts carry it.
  if (sec.status === 'withheld') L.push(_withheldHint(s));
  L.push('');

  if (sec.scanner === 'deep') L.push(`${t('skills.secpanel_method')}: ${t('skills.security_scanner_deep')}`);
  else if (sec.scanner === 'local') L.push(`${t('skills.secpanel_method')}: ${t('skills.security_scanner_local')}`);
  if (sec.rulesDegraded) L.push(t('skills.security_rules_degraded'));
  if (sec.rulesetVersion) L.push(`${t('skills.secpanel_ruleset')}: ${sec.rulesetVersion}`);
  if (sec.scannerVersion) L.push(`${t('skills.secpanel_scanner')}: ${sec.scannerVersion}`);
  else if (sec.validatorVersion) L.push(`${t('skills.secpanel_scanner')}: ${sec.validatorVersion}`);
  if (typeof sec.isolated === 'boolean') {
    L.push(`${t('skills.secpanel_isolation')}: `
      + (sec.isolated ? t('skills.secpanel_isolated_yes') : t('skills.secpanel_isolated_no')));
  }
  const ago = _formatScannedAgo(sec.scannedAt);
  if (ago) L.push(`${t('skills.secpanel_checked_at')}: ${ago}`);

  const surf = sec.attackSurface;
  if (surf) {
    L.push('');
    L.push(t('skills.secpanel_surface'));
    const rows = [
      [t('skills.secpanel_egress'), surf.egressPoints],
      [t('skills.secpanel_dynexec'), surf.dynamicExecPoints],
      [t('skills.secpanel_persist'), surf.persistencePoints],
    ];
    const anyFound = rows.some(([, n]) => n > 0) || surf.hasBinaries;
    if (!anyFound) {
      L.push(`  ${t('skills.secpanel_surface_clean')}`);
    } else {
      for (const [label, n] of rows) L.push(`  ${label}: ${n}`);
      // Boolean upstream, so it is listed as a present/absent fact rather than a
      // count — printing "1" would invent a number the scanner did not report.
      if (surf.hasBinaries) L.push(`  ${t('skills.secpanel_binaries')}`);
      // The engine truncates each category at 20, so a displayed count can
      // understate reality. Say so rather than presenting it as exact.
      L.push(`  ${t('skills.secpanel_surface_floor')}`);
    }
    L.push(`  ${t('skills.secpanel_surface_note')}`);
  }

  // A user override outranks everything else in this panel: it is the one fact
  // that explains why a skill is present at all despite the gate refusing it.
  // Shown first so it is not buried under the surface counts.
  if (sec.userOverride) {
    L.push('');
    L.push(t('skills.secpanel_user_override'));
  }

  // Instruction-type risk. Shown separately from the attack surface because the
  // two measure different things and fail independently: the code rules can
  // return a clean 100 while the instruction layer has a finding, which is
  // exactly what a credential-harvesting skill written entirely in prose does.
  const instr = sec.instructionRisk;
  if (instr && instr.status !== 'clean') {
    L.push('');
    L.push(t('skills.secpanel_instruction'));
    if (instr.status === 'unavailable') {
      // Not "nothing found": passages were flagged and nobody read them. Saying
      // otherwise would repeat the mistake of rendering "not checked" as clean.
      L.push(`  ${t('skills.secpanel_instruction_unavailable')}`);
    } else {
      L.push(`  ${t('skills.secpanel_instruction_suspicious')}`);
    }
    // The passage itself, verbatim. This verdict is fuzzier than the code rules,
    // so the user gets the evidence rather than only a label — for most of these
    // one glance beats any threshold we could pick.
    for (const seg of (instr.segments || []).slice(0, 3)) {
      const where = `${seg.file}:${seg.line}`;
      const quote = String(seg.text || '').replace(/\s+/g, ' ').slice(0, 160);
      L.push(`  · ${where} — "${quote}"`);
    }
    if ((instr.segments || []).length > 3) {
      L.push(`  ${t('skills.secpanel_instruction_more')
        .replace('{n}', String(instr.segments.length - 3))}`);
    }
    L.push(`  ${t('skills.secpanel_instruction_note')}`);
  }

  // Declaration check: what the skill's security manifest claims versus
  // what its tree contains. Last in the panel, and deliberately quieter than the
  // blocks above: those report what the skill might DO, this reports whether its
  // paperwork is complete. A mismatch is an authoring defect, so it must not be
  // dressed up in the same language as a finding.
  //
  // `absent` and `pass` both render nothing, for opposite reasons. No shipped
  // skill carries a security manifest today, so printing `absent` would add a
  // line to every skill in the library that reads as a defect while describing
  // one that does not exist. `pass` is silent because a panel that says "nothing
  // wrong" for each check that passed buries the one line that matters.
  const declaration = sec.declarationCheck;
  if (declaration && declaration.status !== 'absent' && declaration.status !== 'pass') {
    L.push('');
    L.push(t('skills.secpanel_declaration'));
    if (declaration.status === 'unavailable') {
      // The engine could not run. Distinct from "checked and found nothing":
      // reporting infrastructure failure as a clean result is the same error as
      // rendering "not checked" as safe.
      L.push(`  ${t('skills.secpanel_declaration_unavailable')}`);
    } else if (declaration.status === 'mismatch') {
      L.push(`  ${t('skills.secpanel_declaration_mismatch')}`);
    } else if (declaration.status === 'needs_input') {
      L.push(`  ${t('skills.secpanel_declaration_needs_input')}`);
    } else {
      L.push(`  ${t('skills.secpanel_declaration_warnings')}`);
    }
    // Rule id plus message, capped. The id is what makes a gap actionable — the
    // author can look it up — while the message alone often is not.
    for (const f of (declaration.findings || []).slice(0, 3)) {
      const msg = String(f.message || '').replace(/\s+/g, ' ').slice(0, 160);
      L.push(`  · ${f.ruleId}${msg ? ` — ${msg}` : ''}`);
    }
    if ((declaration.findings || []).length > 3) {
      L.push(`  ${t('skills.secpanel_declaration_more')
        .replace('{n}', String(declaration.findings.length - 3))}`);
    }
    L.push(`  ${t('skills.secpanel_declaration_note')}`);
  }

  if (!sec.status || sec.status === 'unchecked') {
    L.push('');
    L.push(t('skills.secpanel_no_record'));
  }
  return L.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * One-line rollup above the grid: how many installed skills are verified, and
 * whether any need attention.
 *
 * Exists so the mechanism is visible when nothing is wrong. Without it the only
 * evidence the checks run at all is a card going amber, which means the feature
 * looks like it does nothing right up until it blocks something.
 *
 * Returns '' when there are no marketplace skills — nothing to summarize, and an
 * empty "0 verified" line would just be clutter.
 */
function _skillsSecuritySummaryHtml(skills) {
  const rows = (skills || []).filter((s) => s && s.security && s.security.status);
  if (!rows.length) return '';
  const counts = { verified: 0, risk: 0, withheld: 0, waived: 0, unchecked: 0 };
  for (const s of rows) {
    // 人工放行不是「有提示」：拒绝仍然成立，只是带到期日可用。横幅必须把这
    // 一档单独说出来，否则用户处理过的技能会被读成"还剩一条提示要看"。
    const verdict = s.security.verdict;
    if (verdict && verdict.key === 'blocked_overridden') {
      counts.waived += 1;
      continue;
    }
    const k = String(s.security.status);
    if (counts[k] !== undefined) counts[k] += 1;
  }
  const parts = [t('skills.security_summary_label'), t('skills.security_summary_verified', { n: counts.verified })];
  if (counts.risk) parts.push(t('skills.security_summary_risk', { n: counts.risk }));
  if (counts.waived) parts.push(t('skills.security_summary_waived', { n: counts.waived }));
  if (counts.withheld) parts.push(t('skills.security_summary_withheld', { n: counts.withheld }));
  if (counts.unchecked) parts.push(t('skills.security_summary_unchecked', { n: counts.unchecked }));
  const attention = counts.withheld > 0 || counts.waived > 0;
  return `<div class="skills-security-summary${attention ? ' needs-attention' : ''}">`
    + `<span class="skills-security-summary-text">${escapeHtml(parts.join(' · '))}</span>`
    + _skillUiButton({ label: t('skills.security_view'), role: 'ghost', size: 'sm', attrs: { 'data-skills-security-open': '' } })
    + _skillUiButton({ label: t('skills.security_recheck'), size: 'sm', className: 'skills-security-recheck', attrs: { 'data-skills-recheck': '' } })
    + `</div>`;
}

// Re-render the skill grid + currently selected detail page when the UI
// language changes — descriptions are bilingual now and `pickDesc` returns
// a different string after the locale flip. Detail re-render goes through
// `selectSkillFile` so the SKILL.md frontmatter re-parses and the description picks the
// right locale via `_renderSkillSections`.
window.addEventListener('i18n-change', () => {
  refreshChatUseChips();
  if (_skillEvolutionState) _paintSkillEvolutionPanel(_skillEvolutionState);
  if (_skillsCache) renderSkillsGrid(_skillsCache);
  if (_selectedSkill?.id && _selectedSkill?.source) {
    // Re-read the same file the user was viewing; null nodeEl preserves
    // the current tree highlight (selectSkillFile is tolerant of null).
    selectSkillFile(_selectedSkill.source, _selectedSkill.id, 'SKILL.md', null)
      .catch(() => { /* ignore */ });
  }
});
let _expandedDirs = new Set(); // keys like "source:id" or "source:id/subdir"
let _skillTreeCache = new Map(); // key: "source:id" → tree array

// Cross-module hook (renderer is classic scripts — top-level let/const are
// visible across files per PC/CLAUDE.md §8). Called from
// `conversation.js::_mountCreatedSkillChip` whenever the commander writes
// `<<<skill-file>>>` blocks into a skill the user might be viewing in the
// detail panel. Without this, the file tree on the detail page keeps showing
// the pre-edit set of files until the user navigates away and back.
// `id` matches any source (custom + marketplace) — commander writes flow
// through `updateAgentSpec` / `_applySkillContainerEdit` for both sources,
// so we don't filter by source here. If the user is currently viewing the
// affected skill AND the source panel is expanded, also re-fetch the tree
// so the new files appear without a manual refresh.
async function invalidateSkillTreeCacheFor(skillId) {
  if (!skillId) { _skillTreeCache.clear(); return; }
  for (const key of Array.from(_skillTreeCache.keys())) {
    if (key.endsWith(`:${skillId}`)) _skillTreeCache.delete(key);
  }
  if (_selectedSkill?.id !== skillId) return;
  const toggle = document.getElementById('skills-source-toggle');
  const treeEl = document.getElementById('skills-source-tree');
  if (toggle?.getAttribute('aria-expanded') === 'true' && treeEl) {
    await expandSkillTree(_selectedSkill.source, _selectedSkill.id, treeEl);
    _markActiveSkillFileInTree(_selectedSkill.filepath || 'SKILL.md');
  }
}

async function refreshSkillsAfterMarketplaceReconcile() {
  _skillTreeCache.clear();
  await loadSkills(true);
  if (_skillEditMode) return;
  if (_selectedSkill?.id && _isSkillPlatformSource(_selectedSkill.source)) {
    const source = _selectedSkill.source;
    const id = _selectedSkill.id;
    const filepath = _selectedSkill.filepath || 'SKILL.md';
    await selectSkillFile(source, id, filepath, null);
    const toggle = document.getElementById('skills-source-toggle');
    const treeEl = document.getElementById('skills-source-tree');
    if (toggle?.getAttribute('aria-expanded') === 'true' && treeEl) {
      await expandSkillTree(source, id, treeEl);
      _markActiveSkillFileInTree(filepath);
    }
  }
}

async function _refreshOpenSkillsCache() {
  try {
    const openRes = await window.cogseed.invoke('skills.listOpen');
    _openSkillsCache = (openRes && openRes.ok && Array.isArray(openRes.skills)) ? openRes.skills : [];
  } catch { _openSkillsCache = []; }
}

async function _refreshPackagesCache() {
  try {
    const res = await window.cogseed.invoke('packages.list');
    _packagesCache = (res && res.ok && Array.isArray(res.packages)) ? res.packages : [];
  } catch (err) {
    _skillsLog.warn('packages load failed', err);
    _packagesCache = [];
  }
}

// P-r3-41（2026-10-01 拍板「删死函数+调用点」）：_mergeAgentPrivateSkills 已删。
// 它的守卫 `typeof isDevMode !== 'function' || !false || ...` 中 `!false` 恒真，
// 函数自初始导入即死代码；其调用的 `skills.listPrivate` 通道主进程从未注册
// （渲染层对未注册通道的 invoke 只会静默拿空结果）。dev 检查区如需恢复，
// 须同时修活守卫并在主进程注册 dev-gated 处理器——两向不可只做半截。

async function loadSkills(forceRefresh) {
  if (_skillsLoadInFlight) {
    if (!forceRefresh) return _skillsLoadInFlight;
    await _skillsLoadInFlight.catch(() => {});
  }
  if (_skillsCache && !forceRefresh) {
    // External packages are installed by an out-of-process CLI, so the
    // trusted skills cache can still be current while the open-tier list has
    // changed underneath us. Refresh it whenever the Skills page is revisited.
    await _refreshOpenSkillsCache();
    await _refreshPackagesCache();
    renderSkillsList(_skillsCache);
    return;
  }
  _skillsLoadInFlight = (async () => {
    try {
      const res = await apiFetch(forceRefresh ? '/api/skills/list?force=1' : '/api/skills/list');
      const data = await res.json();
      // Open-tier skills (from external packages + global folders) are
      // read-only and live in a separate listing; fetched alongside so the
      // panel can show them under their own group with a source badge.
      await _refreshOpenSkillsCache();
      await _refreshPackagesCache();
      if (data.ok) {
        _skillsCache = (data.skills || []).map((s) => ({
          ...s,
          source: _skillSource(s.source),
        })).sort((a, b) => {
          const byName = _compareSkillNames(a?.name || a?.id || '', b?.name || b?.id || '');
          if (byName) return byName;
          return String(a.id || '').localeCompare(String(b.id || ''), undefined, { numeric: true, sensitivity: 'base' });
        });
        renderSkillsList(_skillsCache);
      }
    } catch (e) {
      _skillsLog.error('load skills failed', e);
    } finally {
      _skillsLoadInFlight = null;
    }
  })();
  return _skillsLoadInFlight;
}

function _compareSkillNames(left, right) {
  const a = String(left || '');
  const b = String(right || '');
  if (typeof compareDisplayNames === 'function') return compareDisplayNames(a, b);
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function renderSkillsList(skills) { renderSkillsGrid(skills); }

// Active category-chip selection for the Skills page. Empty string = "All";
// matches `_mpState.category` semantics in marketplace.js.
let _skillsActiveCategory = '';

function _ensureSkillsSearchControl() {
  const host = document.getElementById('skills-search-field');
  if (!host) return;
  let input = host.querySelector('#skills-search-input');
  if (!input) {
    host.innerHTML = `${_skillUiIconHtml('search', 'skills-search-icon')}${_skillUiInput({
      id: 'skills-search-input',
      type: 'search',
      value: _skillsSearchQuery,
      placeholder: t('skills.search_placeholder'),
      attrs: { autocomplete: 'off', spellcheck: 'false' },
    })}`;
    if (typeof hydrateUiIcons === 'function') hydrateUiIcons(host);
    input = host.querySelector('#skills-search-input');
  }
  if (!input) return;
  input.placeholder = t('skills.search_placeholder');
  if (input.dataset.skillsSearchBound === 'true') return;
  input.dataset.skillsSearchBound = 'true';
  input.addEventListener('compositionstart', () => { _skillsSearchComposing = true; });
  input.addEventListener('compositionend', () => {
    _skillsSearchComposing = false;
    _skillsSearchQuery = input.value || '';
    if (_skillsCache) renderSkillsGrid(_skillsCache);
  });
  input.addEventListener('input', (e) => {
    // 输入法合成过程中不过滤（spec FR-029）。
    if (_skillsSearchComposing || (e && e.isComposing)) return;
    _skillsSearchQuery = input.value || '';
    if (_skillsCache) renderSkillsGrid(_skillsCache);
  });
}

function _renderSkillsEmptyState(emptyEl, noMatch) {
  if (!emptyEl) return;
  emptyEl.innerHTML = _skillUiEmptyState(noMatch ? {
    kind: 'actionable',
    icon: 'search',
    title: t('skills.no_match'),
    hint: t('skills.no_match_hint'),
    action: { label: t('common.clear'), role: 'secondary', attrs: { 'data-skills-clear-search': true } },
  } : {
    kind: 'quiet',
    title: t('skills.empty'),
  });
  emptyEl.style.display = '';
  emptyEl.querySelector('[data-skills-clear-search]')?.addEventListener('click', () => {
    _skillsSearchQuery = '';
    _skillsActiveCategory = '';
    _skillsMineOrigin = '';
    const input = document.getElementById('skills-search-input');
    if (input) input.value = '';
    if (_skillsCache) renderSkillsGrid(_skillsCache);
  });
}


// ─── S4：首页（平台）/ 我的技能 子视图、平台目录与统一详情弹窗 ─────────────
// 首页只放平台内容（已安装在前、目录里还没装的在后，不标来源）；我的技能 = 自建 +
// 本机已有（外部包、全局文件夹）。目录与弹窗在 `marketplace` 懒加载包的 catalog.js。

function _skillsEnsureCatalog() {
  if (_skillsCatalogWired) return;
  const load = typeof window.loadRendererFeature === 'function' ? window.loadRendererFeature : null;
  if (!load) return;
  _skillsCatalogWired = true;
  Promise.resolve(load('marketplace')).then(() => {
    if (typeof catalogOnChange === 'function') {
      catalogOnChange((kind) => { if (kind === 'skill' && _skillsCache) renderSkillsGrid(_skillsCache); });
    }
    if (typeof catalogLoad === 'function') catalogLoad('skill');
  }).catch((err) => {
    _skillsCatalogWired = false;
    _skillsLog.warn('skill catalog load failed', { error: (err && err.message) || String(err) });
  });
}

function _isSkillPlatformInstalled(s) {
  return !!s && !s.ownerAgent && _skillSource(s.source) === 'marketplace';
}

/** 只读列出的自带技能：随包平台技能（bundled）与系统自带技能（source==='system'）。
 *  看得到、可转为认知技能，但不给停用 / 卸载 / 更新（2026-10-21「不列出」改「只读列出」）。 */
function _isSkillReadOnlyInstalled(s) {
  return !!s && !s.ownerAgent && (s.bundled === true || s.readOnly === true || _skillSource(s.source) === 'system');
}

/** 引用这个技能、且当前启用的智能体名（停用 / 卸载前提示用，spec FR-027）。 */
async function _skillDependentAgentNames(skillId) {
  // 摘要版缓存（`summary=1`）不保证带 skill_list，此时取完整列表。
  const full = typeof _agentsCacheIsSummary === 'undefined' || !_agentsCacheIsSummary;
  let agents = full && typeof _agentsCache !== 'undefined' && Array.isArray(_agentsCache) ? _agentsCache : null;
  if (!agents) {
    try {
      const r = await window.cogseed.invoke('agents.list');
      agents = (r && Array.isArray(r.agents)) ? r.agents : [];
    } catch (_) { agents = []; }
  }
  const id = String(skillId || '');
  // skill_list 可能写 id，也可能是旧写法的技能名（运行时两种都认）：两样都比。
  const skill = (_skillsCache || []).find((x) => x && x.id === id);
  const refs = new Set([id, skill && skill.name ? String(skill.name).trim() : ''].filter(Boolean));
  return agents
    .filter((a) => a && a.enabled !== false && Array.isArray(a.skill_list)
      && a.skill_list.some((x) => refs.has(String(x || '').trim())))
    .map((a) => a.name || a.agent_id);
}

async function _confirmSkillDependents(action, skillId) {
  const names = await _skillDependentAgentNames(skillId);
  if (!names.length) return true;
  if (typeof catalogConfirmDependents !== 'function' && typeof window.loadRendererFeature === 'function') {
    try { await window.loadRendererFeature('marketplace'); } catch (_) { /* fall through */ }
  }
  if (typeof catalogConfirmDependents !== 'function') return true;
  const skill = (_skillsCache || []).find((x) => x && x.id === skillId);
  return catalogConfirmDependents(action, (skill && skill.name) || skillId, names);
}

async function _uninstallCatalogSkill(skillId) {
  if (typeof catalogUninstall !== 'function') return false;
  if (!await _confirmSkillDependents('uninstall', skillId)) return false;
  const ok = await catalogUninstall('skill', skillId);
  if (ok && typeof loadAgents === 'function') void loadAgents(true);
  return ok;
}

/** 已安装的技能（spec FR-014～016）：只列从平台安装的（含原随包内容）。
 *  一行头部（返回 · 状态筛选 · 搜索）、整宽列表、需要处理的排前面，卸载收在「⋯」里。 */
function _skillInstalledRow(sk, lang) {
  const readOnly = _isSkillReadOnlyInstalled(sk);
  const updateRow = readOnly ? null : _skillCatalogUpdateRow(sk);
  const hubDisabled = _isHubSkillDisabled(sk);
  const withheld = _isSkillWithheld(sk);
  const name = String(sk.name || sk.id || '');
  const pills = [];
  if (readOnly) pills.push({ label: t('skills.readonly_chip'), tone: 'neutral' });
  if (updateRow) pills.push({ label: t('catalog.update_chip'), tone: 'attention' });
  if (hubDisabled) pills.push({ label: t('marketplace.state_disabled'), tone: 'attention' });
  if (withheld) pills.push({ label: t('skills.security_withheld'), tone: 'attention' });
  return {
    id: sk.id,
    name,
    desc: String(pickDesc(sk, lang) || '').trim(),
    readOnly,
    // 只读技能恒为启用（不给停用）；其余与智能体一致：被 Hub 停用就算「已停用」。
    enabled: readOnly ? true : (sk.enabled !== false && !hubDisabled),
    updateVersion: updateRow ? String(updateRow.version || '') || '?' : '',
    hubDisabled: !!hubDisabled,
    blocked: hubDisabled || withheld,
    pills,
    avatarHtml: `<span class="skill-card-avatar" aria-hidden="true">${escapeHtml(Array.from(name.trim())[0] || '?')}</span>`,
  };
}

function _renderSkillsInstalledView(list, { gridEl, emptyEl, chipsHost }) {
  gridEl.classList.add('is-sectioned');
  const lang = getLang();
  const ready = typeof catalogInstalledGridHtml === 'function';
  const allRows = ready ? catalogInstalledSort(list.map((sk) => _skillInstalledRow(sk, lang))) : [];
  const summary = ready ? catalogInstalledSummary(allRows) : { total: list.length, off: 0, update: 0 };
  if (_skillsInstalledFilter && !summary[_skillsInstalledFilter]) _skillsInstalledFilter = '';
  if (chipsHost) chipsHost.innerHTML = ready ? catalogInstalledCrumbHtml('skill', { 'data-skills-subview': 'home' }) : '';
  const host = document.getElementById('skills-catalog-actions');
  if (host) host.innerHTML = ready && summary.total ? catalogInstalledFilterHtml(summary, _skillsInstalledFilter) : '';
  if (typeof hydrateUiIcons === 'function' && chipsHost) hydrateUiIcons(chipsHost);
  host?.querySelectorAll('[data-catalog-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      _skillsInstalledFilter = btn.dataset.catalogFilter || '';
      renderSkillsGrid(_skillsCache || []);
    });
  });
  const query = _skillsSearchQuery.trim().toLocaleLowerCase();
  const rows = (ready ? catalogInstalledFilter(allRows, _skillsInstalledFilter) : [])
    .filter((r) => !query || `${r.name} ${r.desc}`.toLocaleLowerCase().includes(query));
  // 安检汇总条（原在技能首页）：说的是装到本机的技能，放在管理它们的这一页。
  const securityHtml = _skillsSecuritySummaryHtml(list);
  if (!rows.length) {
    gridEl.innerHTML = securityHtml + (summary.total && ready ? catalogInstalledSummaryHtml('skill', summary) : '');
    _wireSkillsSecurityRecheck(gridEl);
    if (emptyEl) {
      const narrowed = Boolean(query) || Boolean(_skillsInstalledFilter);
      emptyEl.innerHTML = typeof window.uiEmptyState === 'function'
        ? window.uiEmptyState(narrowed
          ? { kind: 'quiet', title: t('catalog.installed_no_match') }
          : { kind: 'explained', title: t('catalog.installed_empty_skills'), hint: t('catalog.installed_empty_hint_skills') })
        : '';
      emptyEl.style.display = '';
    }
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';
  gridEl.innerHTML = securityHtml + catalogInstalledSummaryHtml('skill', summary) + catalogInstalledGridHtml(rows, 'skill');
  _wireSkillsSecurityRecheck(gridEl);
  if (typeof hydrateUiIcons === 'function') hydrateUiIcons(gridEl);
  for (const rowEl of gridEl.querySelectorAll('[data-catalog-row]')) {
    const id = rowEl.dataset.catalogRow;
    const row = rows.find((r) => r.id === id);
    const source = () => ((_skillsCache || []).find((x) => x && x.id === id) || {}).source;
    rowEl.addEventListener('click', (e) => {
      const actionEl = e.target.closest('[data-catalog-row-action]');
      const action = actionEl && actionEl.dataset.catalogRowAction;
      if (action === 'toggle') {
        e.stopPropagation();
        if (row && (row.hubDisabled || row.readOnly)) return;
        void _flipSkillEnabled(id, !(row && row.enabled));
        return;
      }
      if (action === 'more') {
        e.stopPropagation();
        const items = [{ id: 'detail', label: t('catalog.menu_detail') }];
        if (row && row.readOnly) {
          // 只读自带技能：只能看详情和转为认知技能，不给更新 / 卸载。
          items.push({ id: 'fork', label: t('skills.fork_to_cognition') });
        } else {
          if (row && row.updateVersion) items.push({ id: 'update', label: t('catalog.menu_update', { version: row.updateVersion }) });
          items.push({ id: 'uninstall', label: t('catalog.uninstall'), danger: true });
        }
        catalogOpenRowMenu(actionEl, items, (pick) => {
          if (pick === 'detail') _openSkillCatalogPopup(id, source());
          else if (pick === 'fork') void _forkSkillToCognition(source(), id);
          else if (pick === 'update') {
            const sk = (_skillsCache || []).find((x) => x && x.id === id);
            const updateRow = sk ? _skillCatalogUpdateRow(sk) : null;
            if (updateRow) void _installCatalogSkill(updateRow, { update: true });
          } else if (pick === 'uninstall') void _uninstallCatalogSkill(id);
        });
        return;
      }
      _openSkillCatalogPopup(id, source());
    });
  }
}

function _skillsEnsureGlobalRootsState() {
  if (_skillsGlobalRootsEnabled !== null || !window.cogseed || typeof window.cogseed.invoke !== 'function') return;
  _skillsGlobalRootsEnabled = true; // 默认开；读到真实值后重画
  window.cogseed.invoke('skills.getGlobalRootsEnabled').then((r) => {
    const next = !(r && r.enabled === false);
    if (next !== _skillsGlobalRootsEnabled) {
      _skillsGlobalRootsEnabled = next;
      if (_skillsSubView === 'mine') renderSkillsGrid(_skillsCache || []);
    }
  }).catch(() => { /* 读不到按默认开 */ });
}

/** 我的技能顶部说明条：本机已有的技能从哪来 + 全局技能文件夹总开关（spec FR-020）。 */
function _skillsLocalBarHtml() {
  const on = _skillsGlobalRootsEnabled !== false;
  const sw = typeof window.uiSwitch === 'function' ? window.uiSwitch({
    label: t(on ? 'catalog.global_roots_turn_off' : 'catalog.global_roots_turn_on'),
    checked: on,
    attrs: { 'data-skills-global-roots': true },
  }) : '';
  return `<div class="catalog-local-bar">
      <p>${escapeHtml(t('catalog.local_bar_text'))}${on ? '' : ` <strong>${escapeHtml(t('catalog.global_roots_off_note'))}</strong>`}</p>
      <span class="catalog-local-bar__switch">${escapeHtml(t('catalog.global_roots_label'))}${sw}</span>
    </div>`;
}

function _wireSkillsLocalBar(gridEl) {
  const sw = gridEl.querySelector('[data-skills-global-roots]');
  if (!sw) return;
  sw.addEventListener('click', async (e) => {
    e.stopPropagation();
    const next = _skillsGlobalRootsEnabled === false;
    sw.disabled = true;
    try {
      const r = await window.cogseed.invoke('skills.setGlobalRootsEnabled', { enabled: next });
      _skillsGlobalRootsEnabled = !(r && r.enabled === false);
      await loadSkills(true);
    } catch (err) {
      _skillsLog.warn('global roots toggle failed', { error: (err && err.message) || String(err) });
      await uiAlert(t('component.toggle_failed'));
      sw.disabled = false;
    }
  });
}

/** 平台组目录部分：没装的 + 本次进页后刚装的（留在原位，spec FR-002）。 */
function _skillsCatalogLayout(platformInstalled) {
  const empty = { tail: [], kept: new Map(), notInstalled: [] };
  if (typeof catalogSplitPlatform !== 'function' || typeof catalogRows !== 'function') return empty;
  // 未登录：平台组只显示已安装的（spec FR-023）。
  if (typeof catalogStatus === 'function' && catalogStatus('skill').signedOut) return empty;
  const keep = typeof catalogJustInstalledIds === 'function' ? catalogJustInstalledIds('skill') : null;
  return catalogSplitPlatform(platformInstalled, catalogRows('skill'), (s) => s && s.id, keep);
}

function _setSkillsSubView(view) {
  _skillsSubView = view === 'mine' || view === 'installed' ? view : 'home';
  if (typeof catalogResetJustInstalled === 'function') catalogResetJustInstalled();
  _skillsInstalledFilter = '';
  if (typeof catalogCloseRowMenu === 'function') catalogCloseRowMenu();
  _skillsSearchQuery = '';
  _skillsActiveCategory = '';
  const input = document.getElementById('skills-search-input');
  if (input) input.value = '';
  renderSkillsGrid(_skillsCache || []);
}

function _renderSkillsChrome(mineCount, installedCount) {
  const mine = _skillsSubView === 'mine';
  const create = document.getElementById('create-skill-btn');
  if (create) create.hidden = !mine;
  // 「我的贡献」由 hub-contributions.js 挂进工具栏，只在我的技能里出现（spec FR-019）：
  // 由样式按 `data-catalog-view` 控制（style.css），挂载时机早晚都不会闪。
  const more = document.getElementById('skills-more-btn');
  if (more) more.hidden = true;
  const gridView = document.getElementById('skills-grid-view');
  if (gridView) gridView.dataset.catalogView = _skillsSubView;
  const host = document.getElementById('skills-catalog-actions');
  if (host) {
    // 已安装页：这里由 `_renderSkillsInstalledView` 放状态筛选。
    host.innerHTML = _skillsSubView !== 'home' ? '' : _skillUiButton({
      label: t('catalog.my_skills', { n: mineCount }), role: 'secondary', size: 'sm',
      attrs: { 'data-skills-subview': 'mine' },
    }) + _skillUiButton({
      label: t('catalog.installed_skills', { n: installedCount }), role: 'secondary', size: 'sm',
      attrs: { 'data-skills-subview': 'installed' },
    });
  }
  // 「我的」用独立返回行；已安装页的返回放进工具栏同一行（一行头部）。
  const back = document.getElementById('skills-subview-back');
  if (back) {
    back.hidden = !mine;
    back.innerHTML = mine ? `${_skillUiButton({
      label: t('catalog.back_skills'), role: 'ghost', size: 'sm', icon: 'chevron-left',
      attrs: { 'data-skills-subview': 'home' },
    })}<span class="catalog-subview-sep" aria-hidden="true">/</span><span>${escapeHtml(t('catalog.mine_skills_title'))}</span>` : '';
    if (typeof hydrateUiIcons === 'function') hydrateUiIcons(back);
  }
  const view = document.getElementById('skills-grid-view');
  if (view && view.dataset.catalogSubviewBound !== 'true') {
    view.dataset.catalogSubviewBound = 'true';
    view.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-skills-subview]');
      if (!btn) return;
      e.preventDefault();
      _setSkillsSubView(btn.dataset.skillsSubview);
    });
  }
}

function _catalogSkillCardHtml(row, lang) {
  const installing = typeof catalogIsInstalling === 'function' && catalogIsInstalling('skill', row.id);
  const failed = !installing && typeof catalogInstallFailure === 'function' && catalogInstallFailure('skill', row.id);
  const appUpdate = typeof _mpItemAppUpdateRequired === 'function' && _mpItemAppUpdateRequired(row);
  const name = String(row.name || row.id || '');
  const desc = String(pickDesc(row, lang) || '').trim();
  const installBtn = _skillUiButton({
    label: installing ? t('catalog.installing') : appUpdate ? t('marketplace.state_app_update_required') : failed ? t('catalog.retry') : t('catalog.install'),
    role: 'primary', size: 'sm', className: 'skill-card-use', loading: installing, disabled: installing || appUpdate,
    attrs: { 'data-catalog-install': true },
  });
  const failedChip = failed
    ? `<span class="skill-card-chip is-deps-warning" title="${escapeHtml(failed)}">${escapeHtml(t('catalog.install_failed_chip'))}</span>`
    : '';
  return `
      <div class="skill-card ui-resource-card" data-catalog-id="${escapeHtml(row.id)}">
        <div class="skill-card-header">
          <span class="skill-card-avatar" aria-hidden="true">${escapeHtml(Array.from(name.trim())[0] || '?')}</span>
          <span class="skill-card-name">${escapeHtml(name)}</span>
        </div>
        <div class="skill-card-desc${desc ? '' : ' is-empty'}">${escapeHtml(desc || t('skills.no_desc'))}</div>
        <div class="skill-card-actions">${failedChip}${installBtn}</div>
      </div>
    `;
}

/** 已安装平台技能在 Hub 上有新版本时返回目录行（卡片「有更新」、详情「更新」）。 */
function _skillCatalogUpdateRow(s) {
  // 随包技能不由 Hub 更新（2026-10-21 定），不出「有更新」。
  if (!_isSkillPlatformInstalled(s) || s.bundled || typeof catalogUpdateRow !== 'function') return null;
  return catalogUpdateRow('skill', s.id);
}

async function _installCatalogSkill(row, opts = {}) {
  if (!row || typeof catalogInstall !== 'function') return false;
  const ok = await catalogInstall('skill', row, opts);
  if (ok && typeof uiToast === 'function') {
    uiToast(t(opts.update ? 'catalog.updated_toast' : 'catalog.installed_toast', { name: row.name || row.id }), { variant: 'success' });
  }
  return ok;
}

/** 统一详情弹窗：已安装 / 自建传 (id, source)；目录里还没装的传 catalogRow。 */
function _openSkillCatalogPopup(id, source, catalogRow) {
  const skill = id ? (_skillsCache || []).find((x) => x && x.id === id && (!source || x.source === source)) : null;
  if (typeof openCatalogPopup !== 'function') {
    if (skill) _showSkillsDetailView(skill.source, skill.id);
    return;
  }
  const src = skill || catalogRow;
  if (!src) return;
  const lang = getLang();
  const sid = String(src.id || '');
  const installed = !!skill;
  const bundled = !!(skill && skill.bundled);
  const readOnly = _isSkillReadOnlyInstalled(skill);
  const origin = skill ? ((_isSkillPlatformSource(skill.source) || _skillSource(skill.source) === 'system') ? 'platform' : 'own') : 'platform';
  const catLabel = _resolveCategoryLabel(src.category, lang) || _generalCategoryLabel(lang);
  const version = src.version ? t('marketplace.version').replace('{version}', String(src.version)) : '';
  // 平台内容不标来源（spec FR-002）：只写分类与版本。
  const meta = [origin === 'own' ? t('catalog.meta_own', { category: catLabel }) : catLabel, origin === 'platform' ? version : '']
    .filter(Boolean).join(' · ');
  const hubDisabled = skill && _isHubSkillDisabled(skill);
  const withheld = skill && _isSkillWithheld(skill);
  const canContribute = !!skill && !skill.ownerAgent && skill.category !== 'external'
    && _skillSource(skill.source) === 'custom' && /^[A-Za-z0-9_-]+$/.test(String(skill.id || ''));
  const name = String(src.name || sid);
  const updateRow = skill ? _skillCatalogUpdateRow(skill) : null;
  const installing = typeof catalogIsInstalling === 'function' && catalogIsInstalling('skill', sid);
  const failed = !skill && !installing && typeof catalogInstallFailure === 'function' ? catalogInstallFailure('skill', sid) : '';
  openCatalogPopup({
    kind: 'skill',
    origin,
    id: sid,
    name,
    meta,
    description: String(pickDesc(src, lang) || '').trim(),
    tags: Array.isArray(src.tags) ? src.tags : [],
    examples: src.examples,
    does: Array.isArray(src.does) ? src.does : [],
    iconHtml: `<span class="skill-card-avatar" aria-hidden="true">${escapeHtml(Array.from(name.trim())[0] || '?')}</span>`,
    installed,
    enabled: skill ? skill.enabled !== false && !hubDisabled : true,
    contributable: canContribute,
    bundled,
    readOnly,
    hubDisabled: !!hubDisabled,
    installing: !skill && installing,
    failed,
    updateAvailable: !!updateRow && !installing,
    blockedReason: hubDisabled ? t('marketplace.disabled_hint') : withheld ? _withheldHint(skill) : '',
  }, {
    use: () => useSkill(sid, name),
    sendExample: async (text) => {
      if (installed) { useSkill(sid, name, text); return true; }
      if (!await _installCatalogSkill(catalogRow)) return false;
      if (typeof closeCatalogPopup === 'function') closeCatalogPopup();
      useSkill(sid, name, text);
      return true;
    },
    install: () => _installCatalogSkill(catalogRow),
    update: () => _installCatalogSkill(updateRow, { update: true }),
    enable: () => _flipSkillEnabled(sid, true),
    disable: () => _flipSkillEnabled(sid, false),
    manage: () => _showSkillsDetailView(skill.source, sid),
    contribute: () => { if (typeof window.startSkillContribution === 'function') window.startSkillContribution(sid, name); },
  });
}

function renderSkillsGrid(skills) {
  const emptyEl = document.getElementById('skills-empty');
  const chipsHost = document.getElementById('skills-categories');
  const gridEl = document.getElementById('skills-grid');
  if (!gridEl) return;
  _ensureSkillsSearchControl();
  _skillsEnsureCatalog();

  // S4：首页只放平台（已安装 + 目录未安装）；我的技能 = 自建 + 本机已有。
  const isMine = _skillsSubView === 'mine';
  const allSkills = Array.isArray(skills) ? skills : [];
  const platformSkills = allSkills.filter(_isSkillPlatformInstalled);
  const systemSkills = allSkills.filter((x) => !x.ownerAgent && _skillSource(x.source) === 'system');
  const mineSkills = allSkills.filter((x) => !_isSkillPlatformInstalled(x) && _skillSource(x.source) !== 'system');
  // 自带技能（随包平台 + 系统）只读列入「已安装」管理页（2026-10-21「不列出」改「只读列出」）。
  const managedSkills = [...platformSkills, ...systemSkills];
  // 「我的技能」只数自建技能；外部包/全局文件夹归「本机已有」，不再混成一个 127。
  const customSkills = mineSkills.filter((s) => _skillSource(s?.source) === 'custom'
    && s.category !== 'external' && !s.ownerAgent);
  const openSkills = (typeof _openSkillsCache !== 'undefined' && Array.isArray(_openSkillsCache)) ? _openSkillsCache : [];
  // 外部扫描与全局文件夹可能命中同一 id；按 id 去重后再算「本机已有」。
  const localIds = new Set([
    ...mineSkills.filter((s) => _skillSource(s?.source) === 'custom' && s.category === 'external').map((s) => s.id),
    ...openSkills.map((s) => s.id),
  ]);
  const customCount = customSkills.length;
  const localCount = localIds.size;
  const mineTotal = customCount + localCount;
  const mineCount = customCount;
  if (_skillsSubView === 'installed') {
    _renderSkillsChrome(mineCount, managedSkills.length);
    _renderSkillsInstalledView(managedSkills, { gridEl, emptyEl, chipsHost });
    return;
  }
  const catalogLayout = isMine ? null : _skillsCatalogLayout(platformSkills);
  const pendingRows = catalogLayout ? catalogLayout.tail : [];
  const keptSkills = catalogLayout ? catalogLayout.kept : new Map();
  _renderSkillsChrome(mineCount, managedSkills.length);
  skills = isMine ? mineSkills : platformSkills;

  if (isMine) _skillsEnsureGlobalRootsState();
  const homeBanner = !isMine && typeof catalogHomeBannerHtml === 'function' ? catalogHomeBannerHtml('skill') : '';
  // 首次拉目录时平台组显示骨架，不先闪一下空态（FR-025）。
  const catalogSt = !isMine && typeof catalogStatus === 'function' ? catalogStatus('skill') : null;
  const platformLoading = !!catalogSt && catalogSt.loading && !catalogSt.loaded && !catalogSt.signedOut;
  if (!isMine && !skills.length && !pendingRows.length && !platformLoading) {
    if (chipsHost) chipsHost.innerHTML = '';
    gridEl.classList.remove('is-sectioned');
    gridEl.innerHTML = homeBanner;
    if (homeBanner && typeof catalogWireBanner === 'function') catalogWireBanner(gridEl, 'skill');
    if (emptyEl) {
      if (!_skillsSearchQuery && typeof _mpUpdateInstallingEmptyStates === 'function') _mpUpdateInstallingEmptyStates();
      else _renderSkillsEmptyState(emptyEl, Boolean(_skillsSearchQuery.trim()));
    }
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';

  const useTitle = t('skills.use_tooltip');
  const moreTitle = t('skills.more_actions');
  const lang = getLang();
  const marketplaceGroupLabel = (() => {
    const raw = t('skills.builtin_group');
    return (raw && raw !== 'skills.builtin_group') ? raw : t('skills.source_marketplace');
  })();
  const allLabel = (() => {
    const raw = t('marketplace.all');
    return (raw && raw !== 'marketplace.all') ? raw : 'All';
  })();

  // Chip strip — `_mpCategoriesCache` is defined in marketplace.js (flat top-level scope).
  // Missing categories and non-registry category codes are treated as General.
  const canonicalCategoryCode = (code) => {
    return typeof _mpCanonicalCategoryCode === 'function'
      ? _mpCanonicalCategoryCode(code)
      : String(code || '').trim();
  };
  const cats = (typeof _mpCategoriesCache !== 'undefined' && _mpCategoriesCache) || [];
  const knownCodes = _knownCategoryCodes(cats);
  const rawCodesPresent = new Set([...skills, ...pendingRows].map((s) => canonicalCategoryCode(s && s.category)));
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
  if (_skillsActiveCategory === '__uncategorized__' || _skillsActiveCategory === '__unknown__') {
    _skillsActiveCategory = codesPresent.has('general') ? 'general' : '';
  }
  if (_skillsActiveCategory && !chipCodes.some((c) => c.code === _skillsActiveCategory)) {
    _skillsActiveCategory = '';
  }

  if (chipsHost && isMine) {
    // 我的技能：按来源筛，不按分类（spec FR-018）。
    chipsHost.innerHTML = _skillUiSegmentedControl({
      ariaLabel: t('catalog.origin_filter_label'),
      value: _skillsMineOrigin,
      className: 'skills-category-filter',
      items: [
        { label: `${allLabel} · ${mineTotal}`, value: '', attrs: { 'data-skills-origin': '' } },
        { label: `${t('catalog.origin_custom')} · ${customCount}`, value: 'custom', attrs: { 'data-skills-origin': 'custom' } },
        { label: `${t('catalog.origin_local')} · ${localCount}`, value: 'local', attrs: { 'data-skills-origin': 'local' } },
      ],
    });
    chipsHost.querySelectorAll('[data-skills-origin]').forEach((btn) => {
      btn.addEventListener('click', () => {
        _skillsMineOrigin = btn.dataset.skillsOrigin || '';
        renderSkillsGrid(_skillsCache || []);
      });
    });
  } else if (chipsHost) {
    chipsHost.innerHTML = _skillUiSegmentedControl({
      ariaLabel: t('skills.category_filter_label'),
      value: _skillsActiveCategory,
      className: 'skills-category-filter',
      items: [
        { label: allLabel, value: '', attrs: { 'data-skills-cat': '' } },
        ...chipCodes.map((c) => ({ label: c.label, value: c.code, attrs: { 'data-skills-cat': c.code } })),
      ],
    });
    chipsHost.querySelectorAll('[data-skills-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        _skillsActiveCategory = btn.dataset.skillsCat || '';
        if (_skillsCache) renderSkillsGrid(_skillsCache);
      });
    });
  }

  const filtered = skills.filter((s) => {
    if (isMine && _skillsMineOrigin === 'local') return false;
    if (isMine && _skillsMineOrigin === 'custom' && s?.category === 'external') return false;
    if (_skillsActiveCategory !== '' && _effectiveCategoryCode(s && s.category, knownCodes) !== _skillsActiveCategory) return false;
    const query = _skillsSearchQuery.trim().toLocaleLowerCase();
    if (!query) return true;
    return `${s?.name || s?.id || ''} ${pickDesc(s, lang)}`.toLocaleLowerCase().includes(query);
  });
  const filteredPending = pendingRows.filter((row) => {
    if (_skillsActiveCategory !== '' && _effectiveCategoryCode(row && row.category, knownCodes) !== _skillsActiveCategory) return false;
    const query = _skillsSearchQuery.trim().toLocaleLowerCase();
    if (!query) return true;
    return `${row?.name || row?.id || ''} ${pickDesc(row, lang) || ''}`.toLocaleLowerCase().includes(query);
  });

  const cardHtml = (s) => {
    const desc = pickDesc(s, lang).trim();
    const descClass = desc ? 'skill-card-desc' : 'skill-card-desc is-empty';
    const descText = desc || t('skills.no_desc');
    const moreBtn = _skillUiIconButton({
      label: moreTitle,
      icon: 'more-horizontal',
      className: 'skill-card-more',
      attrs: { 'data-skill-more': true },
    });
    const enabled = s.enabled !== false;
    const cognitionChip = isMine && s.cognitionOwned === true
      ? `<span class="skill-card-chip">${escapeHtml(t('skills.cognition_asset_chip'))}</span>`
      : '';
    const originChip = isMine
      ? `<span class="skill-card-chip">${escapeHtml(t(s?.category === 'external' ? 'catalog.origin_local' : 'catalog.origin_custom'))}</span>`
      : '';
    const cardChips = originChip
      + cognitionChip + _skillCardChipsHtml(s) + (_skillCatalogUpdateRow(s)
      ? `<span class="skill-card-chip is-update">${escapeHtml(t('catalog.update_chip'))}</span>` : '');
    const withheld = _isSkillWithheld(s);
    const hubDisabled = _isHubSkillDisabled(s);
    const usable = enabled && !withheld && !hubDisabled;
    // 用户自己停用的在卡片上写明（FR-016）；Hub 停用已由「使用」按钮文案说明。
    const userDisabledChip = !enabled && !hubDisabled
      ? `<span class="skill-card-chip">${escapeHtml(t('component.disabled'))}</span>`
      : '';
    const thisUseTitle = hubDisabled ? t('marketplace.disabled_hint') : withheld ? _withheldHint(s) : useTitle;
    const useBtn = _skillUiButton({
      label: hubDisabled ? t('marketplace.state_disabled') : t('skills.use'),
      role: 'primary',
      size: 'sm',
      className: 'skill-card-use',
      disabled: !usable,
      attrs: { 'data-skill-use': true, title: thisUseTitle, 'aria-label': thisUseTitle },
    });
    const canContribute = !s.ownerAgent && s.category !== 'external'
      && _skillSource(s?.source) === 'custom' && /^[A-Za-z0-9_-]+$/.test(String(s.id || ''));
    const iconDataUrl = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(String(s.icon_data_url || ''))
      ? s.icon_data_url : '';
    const contributeBtn = canContribute
      ? _skillUiButton({
        label: t('skills.contribute'), role: 'secondary', size: 'sm', className: 'skill-card-contribute',
        attrs: { 'data-skill-contribute': true, title: t('skills.contribute_hint'), 'aria-label': t('skills.contribute_hint') },
      })
      : '';
    // A blocked card's ONLY actionable path used to be "open the dialog and read
    // a sentence that names a settings page". Put the reason one click away.
    const securityLink = withheld
      ? _skillUiButton({
        label: t('skills.security_view_reason'), role: 'ghost', size: 'sm',
        className: 'skill-card-security-link',
        attrs: { 'data-skill-security-open': String(s.id || '') },
      })
      : '';
    return `
      <div class="skill-card ui-resource-card${enabled && !hubDisabled ? '' : ' is-disabled'}${withheld ? ' is-withheld' : ''}" data-id="${escapeHtml(s.id)}" data-source="${escapeHtml(s.source || '')}">
        <div class="skill-card-header">
          <span class="skill-card-avatar" aria-hidden="true">${escapeHtml(Array.from(String(s.name || s.id || '?').trim())[0] || '?')}${iconDataUrl ? `<img class="skill-card-avatar-image" src="${escapeHtml(iconDataUrl)}" alt="">` : ''}</span>
          <span class="skill-card-name">${escapeHtml(s.name)}</span>
          ${_skillSecurityBadgeHtml(s)}
          ${moreBtn}
        </div>
        <div class="${descClass}">${escapeHtml(descText)}</div>
        <div class="skill-card-actions">
          ${cardChips}${userDisabledChip}
          ${contributeBtn}
          ${securityLink}
          ${useBtn}
        </div>
      </div>
    `;
  };

  const groups = { custom: [], marketplace: [], private: [] };
  for (const s of filtered) {
    // Agent-private skills (dev-only, merged in `_mergeAgentPrivateSkills`)
    // get their own per-owner sections below; never folded into custom.
    if (s.ownerAgent) { groups.private.push(s); continue; }
    const source = _skillSource(s?.source);
    if (source === 'marketplace') { if (!keptSkills.has(String(s.id))) groups.marketplace.push(s); }
    else groups.custom.push(s);
  }
  const sectionHtml = (label, list) => {
    if (!list.length) return '';
    return `
      <section class="skills-source-section">
        <div class="skills-source-section-head">${escapeHtml(label)} · ${list.length}</div>
        <div class="skills-source-section-grid ui-resource-grid">
          ${list.map(cardHtml).join('')}
        </div>
      </section>
    `;
  };
  // Dev-only inspection sections — one per owning agent, reusing the same card
  // and section markup. Defensive-only since P-r3-41 removed the (never
  // reachable) private-skill merge: `listSkills` excludes `ownerAgent` entries,
  // so `groups.private` stays empty; the branch keeps a future dev-gated
  // listing from leaking private skills into the custom group.
  let privateHtml = '';
  if (groups.private.length) {
    const baseLabel = t('skills.agent_private_group');
    const byOwner = new Map();
    for (const s of groups.private) {
      const owner = s.ownerAgent || '?';
      if (!byOwner.has(owner)) byOwner.set(owner, []);
      byOwner.get(owner).push(s);
    }
    for (const [owner, list] of byOwner) privateHtml += sectionHtml(`${baseLabel} · ${owner}`, list);
  }
  const openHtml = isMine && _skillsMineOrigin !== 'custom'
    ? _openSkillsSectionHtml({ query: _skillsSearchQuery })
    : '';
  if (isMine && !filtered.length && !openHtml) {
    gridEl.classList.remove('is-sectioned');
    gridEl.innerHTML = _skillsLocalBarHtml();
    _wireSkillsLocalBar(gridEl);
    if (emptyEl) {
      const searching = Boolean(_skillsSearchQuery.trim()) || _skillsMineOrigin !== '';
      if (searching) _renderSkillsEmptyState(emptyEl, true);
      else {
        emptyEl.innerHTML = typeof window.uiEmptyState === 'function'
          ? window.uiEmptyState({ kind: 'explained', title: t('catalog.mine_empty_skills'), hint: t('catalog.mine_empty_hint') })
          : '';
        emptyEl.style.display = '';
      }
    }
    return;
  }
  if (!filtered.length && !openHtml && !filteredPending.length && !(platformLoading && !_skillsSearchQuery.trim())) {
    gridEl.classList.remove('is-sectioned');
    gridEl.innerHTML = '';
    _renderSkillsEmptyState(emptyEl, true);
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';
  gridEl.classList.add('is-sectioned');
  const platformCount = groups.marketplace.length + filteredPending.length;
  const filtering = Boolean(_skillsSearchQuery.trim()) || _skillsActiveCategory !== '';
  const tail = !isMine && typeof catalogPlatformTail === 'function'
    ? catalogPlatformTail('skill', catalogLayout.notInstalled.length, filtering) : { cards: '', note: '' };
  // 平台不可达时这一组只有缓存内容，计数不能继续冒充「本轮看到的数量」。
  const catalogState = typeof catalogStatus === 'function' ? catalogStatus('skill') : null;
  const platformOffline = !!(catalogState && catalogState.error && !catalogState.loading);
  const platformHead = platformOffline
    ? `${marketplaceGroupLabel} · ${t('skills.platform_count_cached', { n: platformCount })}`
    : `${marketplaceGroupLabel} · ${platformCount}`;
  const platformHtml = !isMine && (platformCount || tail.cards || tail.note) ? `
      <section class="skills-source-section">
        <div class="skills-source-section-head">${escapeHtml(platformHead)}</div>
        <div class="skills-source-section-grid ui-resource-grid">
          ${groups.marketplace.map(cardHtml).join('')}${filteredPending.map((row) => (keptSkills.has(String(row.id)) ? cardHtml(keptSkills.get(String(row.id))) : _catalogSkillCardHtml(row, lang))).join('')}${tail.cards}
        </div>
        ${tail.note}
      </section>
    ` : '';
  // 我的技能：一个网格，自定义在前、本机已有（外部包 + 全局文件夹）在后（spec FR-018）。
  const mineHtml = isMine ? `${_skillsLocalBarHtml()}
      <div class="skills-source-section-grid ui-resource-grid">${groups.custom.map(cardHtml).join('')}${openHtml}</div>${privateHtml}` : '';
  // 安检汇总条只放在「已安装的技能」页（2026-10-20 定）：首页是逛平台用的，不放管理信息。
  gridEl.innerHTML = isMine ? _skillsSecuritySummaryHtml(filtered) + mineHtml : homeBanner + platformHtml;
  if (isMine) _wireSkillsLocalBar(gridEl);
  else if (homeBanner && typeof catalogWireBanner === 'function') catalogWireBanner(gridEl, 'skill');
  if (!isMine && typeof catalogTakeJustInstalledFlash === 'function') {
    for (const card of gridEl.querySelectorAll('.skill-card[data-id]')) {
      if (keptSkills.has(card.dataset.id) && catalogTakeJustInstalledFlash('skill', card.dataset.id)) card.classList.add('is-just-installed');
    }
  }
  _wireOpenSkillCards(gridEl);
  _wireSkillsSecurityRecheck(gridEl);
  _wireSkillSecurityPanels(gridEl);
  gridEl.querySelectorAll('.skill-card-avatar-image').forEach((img) => {
    img.addEventListener('error', () => img.remove());
  });

  // Wire card / ▶ / ⋯ click handlers. (Enable/disable lives in the ⋯ menu now.)
  // Scope to editable-tier cards (`data-id`): open-tier cards (`data-open-id`,
  // external/global) are read-only and intentionally not navigable to a detail
  // view — they only carry an enable/disable toggle, wired by
  // `_wireOpenSkillCards`. Binding them here would open a broken detail page
  // (no `data-id`/`data-source` → `invalid source` read).
  for (const card of gridEl.querySelectorAll('.skill-card[data-id]')) {
    const id = card.dataset.id;
    const source = card.dataset.source;
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-skill-contribute]')) {
        e.stopPropagation();
        const skill = _skillsCache?.find(s => s.id === id && s.source === source);
        if (typeof window.startSkillContribution === 'function') window.startSkillContribution(id, skill?.name || id);
        return;
      }
      if (e.target.closest('[data-skill-use]')) {
        e.stopPropagation();
        if (!card.classList.contains('is-disabled') && !card.classList.contains('is-withheld')) {
          const skill = _skillsCache?.find(s => s.id === id && s.source === source);
          useSkill(id, skill?.name || id);
        }
        return;
      }
      if (e.target.closest('[data-skill-more]')) {
        e.stopPropagation();
        _openSkillRowMenu(e.target.closest('[data-skill-more]'), id, source);
        return;
      }
      _openSkillCatalogPopup(id, source);
    });
  }
  for (const card of gridEl.querySelectorAll('.skill-card[data-catalog-id]')) {
    const row = filteredPending.find((x) => String(x.id) === card.dataset.catalogId);
    if (!row) continue;
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-catalog-install]')) {
        e.stopPropagation();
        void _installCatalogSkill(row);
        return;
      }
      _openSkillCatalogPopup('', '', row);
    });
  }
}

function _externalPackageRows(openRows) {
  const byName = new Map();
  for (const p of (_packagesCache || [])) {
    if (!p || !p.name) continue;
    byName.set(String(p.name), {
      ...p,
      display_name: String(p.display_name || p.name),
      enabled: p.enabled !== false,
      bin_names: Array.isArray(p.bin_names) ? p.bin_names : [],
    });
  }
  const fallbackCounts = new Map();
  for (const s of (openRows || [])) {
    if (!s || s.source !== 'external' || !s.package_name) continue;
    const packageName = String(s.package_name);
    fallbackCounts.set(packageName, (fallbackCounts.get(packageName) || 0) + 1);
    if (!byName.has(packageName)) {
      byName.set(packageName, {
        name: packageName,
        display_name: packageName,
        kind: s.package_kind || 'skill',
        enabled: s.package_enabled !== false,
        skill_count: 0,
        bin_names: [],
      });
    }
  }
  for (const [name, count] of fallbackCounts.entries()) {
    const row = byName.get(name);
    if (row && !row.skill_count) row.skill_count = count;
  }
  return Array.from(byName.values());
}

function _globalSkillNamespace(row) {
  const id = String(row && row.id || '').trim().toLowerCase();
  if (!id) return '';
  const m = /^([a-z0-9]+)-[a-z0-9]/.exec(id);
  return m ? m[1] : id;
}

function _globalSkillGroupLabel(key) {
  return key || t('skills.global_group');
}

function _globalSkillGroupRows(key) {
  return (_openSkillsCache || []).filter((row) => (
    row
    && row.source === 'global'
    && _globalSkillNamespace(row) === key
  ));
}

function _globalSkillGroupSummary(group) {
  const rows = Array.isArray(group?.rows) ? group.rows : [];
  const names = rows
    .map((row) => String(row?.name || row?.id || '').trim())
    .filter(Boolean)
    .sort(_compareSkillNames);
  const lang = String(typeof getLang === 'function' ? getLang() : '').toLowerCase();
  const cjk = lang.startsWith('zh') || lang.startsWith('ja');
  const countLabel = t('settings.packages.skills_count', { count: rows.length });
  const separator = cjk ? '、' : ', ';
  const colon = cjk ? '：' : ': ';
  return names.length ? `${countLabel}${colon}${names.join(separator)}` : countLabel;
}

function _groupGlobalSkills(rows) {
  const buckets = new Map();
  for (const row of (rows || [])) {
    const key = _globalSkillNamespace(row);
    if (!key) continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  const entries = [];
  const groupedKeys = new Set();
  for (const [key, list] of buckets) {
    if (list.length >= _GLOBAL_SKILL_GROUP_MIN) {
      groupedKeys.add(key);
      entries.push({ kind: 'group', key, rows: list });
    }
  }
  for (const row of (rows || [])) {
    if (!groupedKeys.has(_globalSkillNamespace(row))) entries.push({ kind: 'skill', row });
  }
  entries.sort((a, b) => {
    const an = a.kind === 'group' ? _globalSkillGroupLabel(a.key) : (a.row.name || a.row.id || '');
    const bn = b.kind === 'group' ? _globalSkillGroupLabel(b.key) : (b.row.name || b.row.id || '');
    return _compareSkillNames(an, bn);
  });
  return entries;
}

/** Open-tier tiles for 「我的技能」 (S4: one grid after the custom cards). External
 *  packages are package cards. Global folders auto-aggregate skills by the prefix
 *  before the first dash (`lark-*` → `lark`) so machine-shared roots don't become a
 *  wall of one-card-per-recipe rows. Management lives in per-card menus. Returns ''
 *  when none. */
function _openSkillsSectionHtml(options = {}) {
  const query = String(options.query || '').trim().toLocaleLowerCase();
  const matches = (value) => !query || String(value || '').toLocaleLowerCase().includes(query);
  const rows = (_openSkillsCache || []).filter((row) => (
    !query || matches(`${row?.name || row?.id || ''} ${row?.description || ''} ${row?.package_name || ''}`)
  ));
  const externalPackageRows = _externalPackageRows(rows).filter((row) => (
    !query || matches(`${row?.display_name || row?.name || ''} ${row?.name || ''} ${(row?.bin_names || []).join(' ')}`)
  ));
  const globalSkillRows = rows.filter((s) => s.source === 'global');
  if (!externalPackageRows.length && !globalSkillRows.length) return '';
  const card = (s) => {
    // Same desc treatment as trusted/platform cards (flex:1, 3-line clamp,
    // empty placeholder) so open-tier cards match them in size and pin the
    // play button to the bottom regardless of description length.
    const descText = String(s.description || '').trim();
    const desc = `<div class="skill-card-desc${descText ? '' : ' is-empty'}">${escapeHtml(descText || t('skills.no_desc'))}</div>`;
    const packageName = s.source === 'external' ? String(s.package_name || '') : '';
    const displayName = String(s.name || s.id || '');
    const kindLabel = packageName ? _packageKindLabel(s.package_kind) : '';
    const packageMetaBits = [];
    if (packageName && packageName !== displayName) packageMetaBits.push(packageName);
    if (kindLabel) packageMetaBits.push(kindLabel);
    const packageMeta = packageMetaBits.length
      ? `<div class="skill-card-meta">${escapeHtml(packageMetaBits.join(' · '))}</div>`
      : '';
    const moreTitle = t('skills.more_actions');
    const useTitle = t('skills.use_tooltip');
    const enabled = s.enabled !== false;
    const moreAttrs = packageName
      ? { 'data-open-more': true, 'data-open-package-more': true }
      : { 'data-open-more': true };
    const moreBtn = _skillUiIconButton({
      label: moreTitle,
      icon: 'more-horizontal',
      className: 'skill-card-more',
      attrs: moreAttrs,
    });
    const packageAttr = packageName ? ` data-open-package-name="${escapeHtml(packageName)}"` : '';
    const sourceAttr = ` data-open-source="${escapeHtml(s.source || '')}"`;
    // "Use" selects the skill in the Commander composer. Disabled when the
    // skill is turned off, mirroring trusted cards.
    const useBtn = _skillUiButton({
      label: t('skills.use'),
      role: 'primary',
      size: 'sm',
      className: 'skill-card-use',
      disabled: !enabled,
      attrs: { 'data-open-use': true, title: useTitle, 'aria-label': useTitle },
    });
    return `
      <div class="skill-card ui-resource-card is-readonly${enabled ? '' : ' is-disabled'}" data-open-id="${escapeHtml(s.id)}"${sourceAttr}${packageAttr}>
        <div class="skill-card-header">
          <span class="skill-card-name">${escapeHtml(displayName)}</span>
          ${moreBtn}
        </div>
        ${packageMeta}
        ${desc}
        <div class="skill-card-actions">
          <span class="skill-card-chip">${escapeHtml(t('catalog.origin_local'))}</span>
          ${useBtn}
        </div>
      </div>`;
  };
  const packageCard = (p) => {
    const packageName = String(p.name || '');
    const packageDisplayName = String(p.display_name || packageName);
    const kindLabel = _packageKindLabel(p.kind);
    const metaBits = [];
    if (kindLabel) metaBits.push(kindLabel);
    if (p.skill_count) metaBits.push(t('settings.packages.skills_count', { count: p.skill_count }));
    if (p.bin_names && p.bin_names.length) metaBits.push(p.bin_names.map((b) => `\`${b}\``).join(' '));
    const meta = metaBits.length
      ? `<div class="skill-card-meta">${escapeHtml(metaBits.join(' · '))}</div>`
      : '';
    const moreTitle = t('skills.more_actions');
    const moreBtn = _skillUiIconButton({
      label: moreTitle,
      icon: 'more-horizontal',
      className: 'skill-card-more',
      attrs: { 'data-open-package-more': true },
    });
    return `
      <div class="skill-card ui-resource-card is-readonly${p.enabled ? '' : ' is-disabled'}" data-open-package-card="1" data-open-package-name="${escapeHtml(packageName)}">
        <div class="skill-card-header">
          <span class="skill-card-name">${escapeHtml(packageDisplayName)}</span>
          ${moreBtn}
        </div>
        ${meta}
        <div class="skill-card-actions"><span class="skill-card-chip">${escapeHtml(t('catalog.origin_package'))}</span></div>
      </div>`;
  };
  const globalGroupCard = (group) => {
    const name = _globalSkillGroupLabel(group.key);
    const expanded = _expandedGlobalSkillGroups.has(group.key);
    const enabled = (group.rows || []).some((row) => row.enabled !== false);
    const label = expanded ? t('skills.global_group_collapse') : t('skills.global_group_expand');
    const moreTitle = t('skills.more_actions');
    const moreBtn = _skillUiIconButton({
      label: moreTitle,
      icon: 'more-horizontal',
      className: 'skill-card-more',
      attrs: { 'data-global-skill-group-more': group.key },
    });
    const disclosure = _skillUiButton({
      label,
      role: 'secondary',
      size: 'sm',
      icon: expanded ? 'chevron-down' : 'chevron-right',
      className: 'skill-card-disclosure',
      attrs: {
        'data-global-skill-group-toggle': group.key,
        'aria-expanded': expanded ? 'true' : 'false',
      },
    });
    const summary = _globalSkillGroupSummary(group);
    return `
      <div class="skill-card ui-resource-card is-readonly${enabled ? '' : ' is-disabled'} skill-card--global-group" data-global-skill-group="${escapeHtml(group.key)}">
        <div class="skill-card-header">
          <span class="skill-card-name">${escapeHtml(name)}</span>
          ${moreBtn}
        </div>
        <div class="skill-card-desc skill-card-desc--global-summary">${escapeHtml(summary)}</div>
        <div class="skill-card-actions">
          ${disclosure}
        </div>
      </div>`;
  };
  // 「我的技能」一个网格：外部包卡片 + 全局文件夹卡片直接接在自定义卡片后面（spec FR-018）。
  const globalTiles = [];
  for (const item of _groupGlobalSkills(globalSkillRows)) {
    if (item.kind === 'skill') { globalTiles.push(card(item.row)); continue; }
    globalTiles.push(globalGroupCard(item));
    if (_expandedGlobalSkillGroups.has(item.key)) for (const row of item.rows) globalTiles.push(card(row));
  }
  return externalPackageRows.map(packageCard).join('') + globalTiles.join('');
}

/** Re-run trust verification without spawning one scanner per skill at once. */
function _wireSkillsSecurityRecheck(gridEl) {
  for (const open of gridEl.querySelectorAll('[data-skills-security-open]')) {
    open.addEventListener('click', (e) => {
      e.stopPropagation();
      _openSecurityOverview();
    });
  }
  const btn = gridEl.querySelector('[data-skills-recheck]');
  if (!btn) return;
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (btn.dataset.busy === '1') return;
    btn.dataset.busy = '1';
    const original = btn.textContent;
    btn.textContent = t('skills.security_rechecking');
    try {
      const ids = (_skillsCache || [])
        .filter((s) => s && s.security && s.security.status)
        .map((s) => s.id);
      for (const id of ids) {
        try {
          await window.cogseed.invoke('skills.trust.reverify', { skillId: id });
        } catch { /* one unreadable skill must not abort the sweep */ }
      }
      await loadSkills(true);
    } catch {
      btn.textContent = original;
    } finally {
      btn.dataset.busy = '';
    }
  });
}

/**
 * Jump to this skill's evidence in 设置 · 安全与信任.
 *
 * Skills and the security page are separate views, and the security page is a
 * lazily loaded module that reads on demand. The id is left in a one-shot global
 * so the page can open its drawer after its first read; the alternative — making
 * the user remember a settings path — is what the old copy did.
 */
function _openSecurityForSkill(skillId) {
  const id = String(skillId || '');
  if (!id) return;
  try { window.__pendingSecuritySkill = id; } catch (_) { /* storage-less context */ }
  if (typeof window.setView === 'function') {
    window.setView('settings', undefined, { settingsTab: 'security' });
  }
}

function _openSecurityOverview() {
  if (typeof window.setView === 'function') {
    window.setView('settings', undefined, { settingsTab: 'security' });
  }
}

function _wireSkillSecurityPanels(gridEl) {
  for (const btn of gridEl.querySelectorAll('[data-skill-security]')) {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      e.preventDefault();
      const id = btn.dataset.skillSecurity || '';
      const skill = (_skillsCache || []).find((s) => s && String(s.id) === id);
      if (!skill) return;
      const heading = `${skill.name || id} · ${t('skills.secpanel_title')}`;
      // A plain alert was a dead end: it explained the verdict but offered no
      // way to see the findings, recheck, or waive. The next step is one click.
      const action = await uiChoice({
        title: heading,
        message: _skillSecurityPanelText(skill),
        choices: [{ id: 'open', label: t('skills.security_open_details') }],
        cancelLabel: t('common.close'),
      });
      if (action === 'open') _openSecurityForSkill(id);
    });
  }
  for (const link of gridEl.querySelectorAll('[data-skill-security-open]')) {
    link.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      _openSecurityForSkill(link.dataset.skillSecurityOpen || '');
    });
  }
}

function _wireOpenSkillCards(gridEl) {
  for (const btn of gridEl.querySelectorAll('[data-global-skill-group-toggle]')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const key = btn.dataset.globalSkillGroupToggle || '';
      if (!key) return;
      if (_expandedGlobalSkillGroups.has(key)) _expandedGlobalSkillGroups.delete(key);
      else _expandedGlobalSkillGroups.add(key);
      renderSkillsList(_skillsCache || []);
    });
  }
  for (const btn of gridEl.querySelectorAll('[data-global-skill-group-more]')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const key = btn.dataset.globalSkillGroupMore || '';
      if (key) _openGlobalSkillGroupMenu(btn, key);
    });
  }
  for (const card of gridEl.querySelectorAll('.skill-card[data-open-id], .skill-card[data-open-package-card]')) {
    const id = card.dataset.openId;
    const source = card.dataset.openSource || '';
    const useBtn = card.querySelector('[data-open-use]');
    if (useBtn) {
      useBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (card.classList.contains('is-disabled')) return;
        const packageName = card.dataset.openPackageName || '';
        const row = _openSkillsCache.find((s) => (
          s.id === id
          && (s.source || '') === source
          && (source !== 'external' || String(s.package_name || '') === packageName)
        ));
        useSkill(id, (row && row.name) || id);
      });
    }
    const menuBtn = card.querySelector('[data-open-more]');
    const packageOnlyMenuBtn = card.querySelector('[data-open-package-more]');
    if (packageOnlyMenuBtn && card.dataset.openPackageCard === '1') {
      packageOnlyMenuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const packageName = card.dataset.openPackageName || '';
        const pkg = (_packagesCache || []).find((p) => String(p.name || '') === packageName);
        if (pkg) {
          const packageDisplayName = String(pkg.display_name || packageName);
          _openExternalPackageMenu(packageOnlyMenuBtn, {
            id: packageName,
            package_name: packageName,
            package_display_name: packageDisplayName,
            package_kind: pkg.kind,
            package_enabled: pkg.enabled !== false,
            enabled: pkg.enabled !== false,
          });
        }
      });
    } else if (menuBtn) {
      menuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (source === 'external') {
          const packageName = card.dataset.openPackageName || '';
          const row = _openSkillsCache.find((s) => (
            s.id === id
            && s.source === 'external'
            && String(s.package_name || '') === packageName
          ));
          if (row) _openExternalPackageMenu(menuBtn, row);
          return;
        }
        if (source === 'global') _openSkillRowMenu(menuBtn, id, source);
      });
    }
  }
}

async function _setOpenSkillEnabled(id, nextEnabled) {
  try {
    const res = await window.cogseed.invoke('skills.setEnabled', { id, enabled: nextEnabled });
    if (!res || !res.ok) { await uiAlert(t('component.toggle_failed')); return false; }
    // enable/disable is keyed by id; the same skill can appear under both
    // external and global, so flip every matching row's optimistic state.
    for (const r of _openSkillsCache) if (r.id === id) r.enabled = nextEnabled;
    renderSkillsList(_skillsCache || []);
    return true;
  } catch {
    await uiAlert(t('component.toggle_failed'));
    return false;
  }
}

async function _setGlobalSkillGroupEnabled(key, nextEnabled) {
  const rows = _globalSkillGroupRows(key);
  const targetIds = new Set(rows
    .filter((row) => (row.enabled !== false) !== nextEnabled)
    .map((row) => row.id));
  if (!targetIds.size) return true;
  try {
    const results = await Promise.allSettled(Array.from(targetIds).map((id) => (
      window.cogseed.invoke('skills.setEnabled', { id, enabled: nextEnabled })
    )));
    if (results.some((res) => res.status === 'rejected' || !res.value || !res.value.ok)) {
      await loadSkills(true);
      await uiAlert(t('component.toggle_failed'));
      return false;
    }
    for (const row of (_openSkillsCache || [])) {
      if (targetIds.has(row.id)) row.enabled = nextEnabled;
    }
    renderSkillsList(_skillsCache || []);
    return true;
  } catch {
    await loadSkills(true);
    await uiAlert(t('component.toggle_failed'));
    return false;
  }
}

function _packageKindLabel(kind) {
  if (kind === 'skill' || kind === 'cli' || kind === 'both') {
    const label = t(`settings.packages.kind_${kind}`);
    return label && label !== `settings.packages.kind_${kind}` ? label : kind;
  }
  return '';
}

function _packageActionBusyLabel(command) {
  if (command === 'update') return t('settings.packages.updating');
  if (command === 'enable') return t('settings.packages.enabling');
  if (command === 'disable') return t('settings.packages.disabling');
  if (command === 'remove') return t('settings.packages.removing');
  return t('common.loading');
}

// Per-card busy overlay shown while an external-package action (update /
// enable / disable / remove) runs — these spawn cogseed-pkg.cjs (git pull +
// optional dep install) and can take several seconds. Without it the card
// sits inert with no feedback. Cleared by the post-action re-render on
// success, or in `_runOpenPackageAction`'s finally on the error path.
function _setSkillCardBusy(card, command) {
  if (!card) return;
  card.classList.add('is-busy');
  card.setAttribute('aria-busy', 'true');
  if (card.querySelector('.skill-card-busy')) return;
  const overlay = document.createElement('div');
  overlay.className = 'skill-card-busy';
  overlay.innerHTML = `<span class="skill-card-busy-spinner" aria-hidden="true"></span>`
    + `<span class="skill-card-busy-label">${escapeHtml(_packageActionBusyLabel(command))}</span>`;
  card.appendChild(overlay);
}

function _clearSkillCardBusy(card) {
  if (!card) return;
  card.classList.remove('is-busy');
  card.removeAttribute('aria-busy');
  card.querySelector('.skill-card-busy')?.remove();
}

function _openExternalPackageMenu(anchorBtn, row) {
  const packageName = String(row?.package_name || '');
  if (!packageName) return;
  const packageDisplayName = String(row?.package_display_name || packageName);
  const card = anchorBtn.closest('.skill-card');
  let menu = document.getElementById('skill-row-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'skill-row-menu';
    menu.className = 'skill-row-menu';
    menu.style.display = 'none';
    document.body.appendChild(menu);
  }
  const sameAnchor = menu.dataset.packageName === packageName
    && menu.dataset.openSkillId === row.id
    && menu.style.display !== 'none';
  if (sameAnchor) { _closeSkillRowMenu(); return; }
  _closeSkillRowMenu();
  menu.dataset.packageName = packageName;
  menu.dataset.openSkillId = row.id;
  menu.dataset.source = 'external';
  const packageEnabled = row.package_enabled !== false;
  const toggleLabel = packageEnabled ? t('component.disable') : t('component.enable');
  menu.innerHTML = [
    `<div class="skill-row-menu-item" data-action="update-package">${escapeHtml(t('settings.packages.update'))}</div>`,
    `<div class="skill-row-menu-item" data-action="toggle-package">${escapeHtml(toggleLabel)}</div>`,
    `<div class="skill-row-menu-item is-danger" data-action="remove-package">${escapeHtml(t('settings.packages.remove'))}</div>`,
  ].join('');
  for (const c of document.querySelectorAll('.skill-card.is-menu-open')) c.classList.remove('is-menu-open');
  anchorBtn.closest('.skill-card')?.classList.add('is-menu-open');
  _positionSkillRowMenu(menu, anchorBtn);
  for (const item of menu.querySelectorAll('.skill-row-menu-item')) {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = item.dataset.action;
      _closeSkillRowMenu();
      if (action === 'update-package') {
        await _runOpenPackageAction('update', packageName, card, packageDisplayName);
      } else if (action === 'toggle-package') {
        await _runOpenPackageAction(packageEnabled ? 'disable' : 'enable', packageName, card, packageDisplayName);
      } else if (action === 'remove-package') {
        // 说清楚会带走几个技能（spec FR-021）；数不出来时退回原来的通用说明。
        const pkg = (_packagesCache || []).find((p) => String(p.name || '') === packageName);
        const count = (pkg && pkg.skill_count)
          || (_openSkillsCache || []).filter((x) => x && x.source === 'external' && String(x.package_name || '') === packageName).length;
        const ok = await uiConfirmDanger({
          title: t('settings.packages.remove_title', { name: packageDisplayName }),
          message: count ? t('catalog.package_remove_msg', { count }) : t('settings.packages.remove_msg'),
          dangerLabel: t('settings.packages.remove'),
        });
        if (ok) await _runOpenPackageAction('remove', packageName, card, packageDisplayName);
      }
    });
  }
}

function _openGlobalSkillGroupMenu(anchorBtn, key) {
  const rows = _globalSkillGroupRows(key);
  if (!rows.length) return;
  let menu = document.getElementById('skill-row-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'skill-row-menu';
    menu.className = 'skill-row-menu';
    menu.style.display = 'none';
    document.body.appendChild(menu);
  }
  const sameAnchor = menu.dataset.globalSkillGroup === key
    && menu.style.display !== 'none';
  if (sameAnchor) { _closeSkillRowMenu(); return; }
  _closeSkillRowMenu();
  menu.dataset.globalSkillGroup = key;
  menu.dataset.source = 'global-group';
  const enabled = rows.some((row) => row.enabled !== false);
  const toggleLabel = enabled ? t('component.disable') : t('component.enable');
  menu.innerHTML = `<div class="skill-row-menu-item" data-action="toggle-global-group">${escapeHtml(toggleLabel)}</div>`;
  for (const c of document.querySelectorAll('.skill-card.is-menu-open')) c.classList.remove('is-menu-open');
  anchorBtn.closest('.skill-card')?.classList.add('is-menu-open');
  _positionSkillRowMenu(menu, anchorBtn);
  for (const item of menu.querySelectorAll('.skill-row-menu-item')) {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = item.dataset.action;
      _closeSkillRowMenu();
      if (action === 'toggle-global-group') {
        await _setGlobalSkillGroupEnabled(key, !enabled);
      }
    });
  }
}

async function _runOpenPackageAction(command, packageName, cardEl, packageDisplayName) {
  const card = cardEl && cardEl.isConnected ? cardEl : null;
  const displayName = String(packageDisplayName || packageName);
  if (card) _setSkillCardBusy(card, command);
  const startedAt = Date.now();
  if (window.Monitor) (() => {})('package_action', { surface: 'skills', command });
  try {
    const res = await window.cogseed.invoke('packages.action', { command, name: packageName });
    if (!res || res.ok === false) {
      const errorMessage = (res && res.error) || t('settings.packages.action_failed');
      if (window.Monitor) {
        (() => {})('package_action_result', {
          surface: 'skills',
          command,
          result: 'failure',
          duration_ms: Date.now() - startedAt,
        });
        (() => {})('package_action', {
          surface: 'skills',
          command,
          error_type: 'runtime',
          error_message: errorMessage,
        });
      }
      await uiAlert((res && res.error) || t('settings.packages.action_failed'));
      return;
    }
    if (window.Monitor) {
      (() => {})('package_action_result', {
        surface: 'skills',
        command,
        result: 'success',
        duration_ms: Date.now() - startedAt,
      });
    }
    if (command === 'update' && typeof uiToast === 'function') {
      uiToast(t('settings.packages.updated', { name: displayName }), { variant: 'success' });
    }
    await loadSkills(true);
  } catch (err) {
    if (window.Monitor) {
      (() => {})('package_action_result', {
        surface: 'skills',
        command,
        result: 'failure',
        duration_ms: Date.now() - startedAt,
      });
      (() => {})('package_action', {
        surface: 'skills',
        command,
        error_type: 'ipc',
        error_message: (err && err.message) || String(err || 'unknown'),
      });
    }
    _skillsLog.warn('package action failed', err);
    await uiAlert(t('settings.packages.action_failed'));
  } finally {
    // Success re-renders the grid (card replaced), so this only fires on the
    // failure path where the original card is still mounted.
    if (card && card.isConnected) _clearSkillCardBusy(card);
  }
}

async function _flipOpenSkillEnabled(id) {
  const row = (_openSkillsCache || []).find((s) => s.id === id);
  return _setOpenSkillEnabled(id, !(row && row.enabled));
}

async function _forkSkillToCognition(source, id) {
  const confirmed = typeof uiConfirm === 'function'
    ? await uiConfirm({ message: t('skills.fork_consequence'), okLabel: t('skills.fork_to_cognition') })
    : true;
  if (!confirmed) return false;
  try {
    const res = await window.cogseed.invoke('skills.forkToCustom', { contentId: id, confirmed: true, source: _skillSource(source) });
    if (!res || !res.ok) {
      await uiAlert(t('skills.fork_failed'));
      return false;
    }
    if (typeof uiToast === 'function') {
      uiToast(t('skills.fork_done', { name: (res.result && res.result.name) || id }), { variant: 'success' });
    }
    await loadSkills(true);
    return true;
  } catch (err) {
    await uiAlert(t('skills.fork_failed'));
    return false;
  }
}

async function _flipSkillEnabled(skillId, nextEnabled) {
  // 停用前先说清楚哪些智能体会暂时不能用（spec FR-027）；取消则什么都不改。
  if (!nextEnabled && !await _confirmSkillDependents('disable', skillId)) return false;
  try {
    const res = await window.cogseed.invoke('skills.setEnabled', { id: skillId, enabled: nextEnabled });
    if (!res || !res.ok) {
      await uiAlert(t('component.toggle_failed'));
      return false;
    }
    const cached = _skillsCache?.find((s) => s.id === skillId);
    if (cached) cached.enabled = nextEnabled;
    await loadSkills();
    // 依赖状态（`dependency_state`）随技能开关变化，刷新智能体页。
    if (typeof loadAgents === 'function') void loadAgents(true);
    if (_selectedSkill?.id === skillId) {
      _renderSkillEnabledButton({ id: skillId, enabled: nextEnabled });
    }
    return true;
  } catch (err) {
    await uiAlert(t('component.toggle_failed'));
    return false;
  }
}

// ─── View switching: grid ↔ detail ─────────────────────────────────────

// Back from the skill detail/edit view. An unconfirmed URL-import draft (a
// placeholder that was never authored — set in `_saveSkillFromUrl`, cleared
// once real content is written or the user clicks Done) prompts before
// leaving: the user explicitly chooses to discard the half-finished import or
// keep working. Authored/committed skills and ordinary edits just leave.
async function _onSkillsBack() {
  if (_importDraftId) {
    const discard = await uiConfirm({
      message: t('skills.import.back_confirm'),
      okLabel: t('skills.import.back_discard'),
      cancelLabel: t('skills.import.back_continue'),
    });
    if (!discard) return; // "keep editing" — stay in the edit chat
    const draftId = _importDraftId;
    _importDraftId = null;
    try {
      const r = await window.cogseed.invoke('skills.discardImportDraft', { id: draftId });
      if (r && r.discarded) { _skillsCache = null; await loadSkills(); }
    } catch (_) { /* best effort — a leftover empty draft is non-fatal */ }
  }
  _showSkillsGridView();
}

function _showSkillsGridView() {
  _invalidateSkillEvolutionPanel();
  const grid = document.getElementById('skills-grid-view');
  const detail = document.getElementById('skills-detail-view');
  // Exit edit mode if active so chat panel is hidden too.
  if (_skillEditMode) {
    // Abort any in-flight reply (same reason as toggleSkillEditMode exit
    // branch — singleton controller, leaving pending leaks streaming UI).
    try { _skillChatCtrl?.abort(); } catch (_) { /* ignore */ }
    _skillEditMode = false;
    _skillEditSkillId = null;
    const chatCol = document.getElementById('skills-chat-col');
    if (chatCol) chatCol.style.display = 'none';
    _updateEditButtonLabel();
  }
  // Contribution pages are same-level views of the grid; leaving them via the
  // grid also ends any contribution session they still hold.
  if (typeof window.hideContributionViews === 'function') window.hideContributionViews();
  if (grid) grid.style.display = 'flex';
  if (detail) detail.style.display = 'none';
  // Collapse source tree so next detail open starts clean.
  const panel = document.getElementById('skills-source-panel');
  const toggle = document.getElementById('skills-source-toggle');
  if (panel) panel.style.display = 'none';
  if (toggle) toggle.setAttribute('aria-expanded', 'false');
  // Drop any pinned body min-height from the previous session.
  const body = document.getElementById('skills-detail-body');
  if (body) body.style.minHeight = '';
  _selectedSkill = null;
  _closeSkillRowMenu();
}

async function _showSkillsDetailView(source, id, opts = {}) {
  source = _skillSource(source);
  _invalidateSkillEvolutionPanel();
  _selectedSkill = null;
  const entry = { source, id };
  _skillEvolutionDetailEntry = entry;
  const grid = document.getElementById('skills-grid-view');
  const detail = document.getElementById('skills-detail-view');
  if (typeof window.hideContributionViews === 'function') window.hideContributionViews();
  if (grid) grid.style.display = 'none';
  if (detail) detail.style.display = 'flex';
  _watchSkillEvolutionVisibility(detail);
  await loadSkills(true);
  if (!_isSkillEvolutionDetailEntry(entry)) return;
  _dropSkillTreeCache(source, id);
  // Reset scroll only on initial detail entry — file switching inside the
  // tree (handled by selectSkillFile) preserves position.
  const detailContent = document.getElementById('skills-detail-content');
  if (detailContent) detailContent.scrollTop = 0;
  // Clear stale body min-height pin from a previous detail session so the
  // body can shrink/grow naturally for the fresh skill.
  const body = document.getElementById('skills-detail-body');
  if (body) body.style.minHeight = '';
  await selectSkillFile(source, id, 'SKILL.md', null);
  if (!_isSkillEvolutionDetailEntry(entry)) return;
  // Every fresh detail entry starts with source visible; the toggle's
  // collapsed state is local to the current view and is not remembered.
  if (opts.expandSource !== false) await _ensureSkillsSourceExpanded();
  if (!_isSkillEvolutionDetailEntry(entry)) return;
  _renderSkillEvolutionPanel(source, id).catch(() => {});
}

// The existing page has no tab-leave callback. Observe only this host's
// ancestors, including hidden/style/class history so hide→show in one tick
// still retires old work. takeRecords also protects synchronous stale clicks.
function _invalidateSkillEvolutionPanel(clearEntry = true, watchForReturn = false) {
  _skillEvolutionGeneration += 1;
  _skillEvolutionState = null;
  if (clearEntry) _skillEvolutionDetailEntry = null;
  _skillEvolutionObserver?.disconnect();
  const section = document.getElementById('skills-section-evolution');
  const panel = document.getElementById('skills-evolution-panel');
  if (section) section.style.display = 'none';
  if (panel) panel.innerHTML = '';
  if (watchForReturn && _selectedSkill) {
    // Keep observing the retained detail, excluding our intentionally hidden
    // section. Returning visibility creates a new owner, never revives state.
    _watchSkillEvolutionVisibility(document.getElementById('skills-detail-content'));
  } else if (!clearEntry && _skillEvolutionDetailEntry) {
    _watchSkillEvolutionVisibility(document.getElementById('skills-detail-view'));
  }
}

function _skillEvolutionViewActive(host = document.getElementById('skills-detail-view')) {
  if (!host?.isConnected) return false;
  for (let node = host; node; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    if (node.hidden || style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility)) return false;
  }
  return true;
}

function _consumeSkillEvolutionVisibility(records) {
  const wasHidden = records.some((record) => {
    const old = record.oldValue || '';
    if (record.attributeName === 'hidden') return record.oldValue !== null;
    if (record.attributeName === 'style') return /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\b/i.test(old);
    if (record.attributeName !== 'class') return false;
    const classes = old.split(/\s+/);
    return classes.includes('is-hidden') || (classes.includes('panel')
      && !classes.includes('skills-embedded-panel') && !classes.includes('active'));
  });
  const host = document.getElementById(_skillEvolutionState ? 'skills-section-evolution'
    : _skillEvolutionDetailEntry ? 'skills-detail-view' : 'skills-detail-content');
  const visible = _skillEvolutionViewActive(host);
  if (wasHidden || !visible) _invalidateSkillEvolutionPanel(true, true);
  if (records.length && visible) _restoreSkillEvolutionPanel();
}

function _watchSkillEvolutionVisibility(host) {
  _skillEvolutionObserver?.disconnect();
  _skillEvolutionObserver = new MutationObserver(_consumeSkillEvolutionVisibility);
  for (let node = host; node; node = node.parentElement) {
    _skillEvolutionObserver.observe(node, { attributes: true, attributeOldValue: true, attributeFilter: ['hidden', 'style', 'class'] });
  }
}

function _isSkillEvolutionDetailEntry(entry) {
  _consumeSkillEvolutionVisibility(_skillEvolutionObserver?.takeRecords() || []);
  return _skillEvolutionDetailEntry === entry && _skillEvolutionViewActive();
}

function _isSkillEvolutionCurrent(state) {
  _consumeSkillEvolutionVisibility(_skillEvolutionObserver?.takeRecords() || []);
  return _skillEvolutionState === state && state.generation === _skillEvolutionGeneration
    && _selectedSkill?.source === state.source && _selectedSkill?.id === state.id
    && _skillEvolutionViewActive();
}

window.addEventListener('cogseed:view-changed', (event) => {
  if (!['skills', 'connections'].includes(event.detail?.view)) _invalidateSkillEvolutionPanel(true, true);
});

// Shared by observed re-entry and the existing deep-link detail refresh.
// A loading/error/loaded owner suppresses duplicates; only an actual return
// or refresh can start recovery, not an obsolete IPC completion.
function _restoreSkillEvolutionPanel() {
  if (_skillEvolutionState || _skillEvolutionDetailEntry || !_selectedSkill
    || _skillSource(_selectedSkill.source) !== 'custom'
    || !_skillEvolutionViewActive()
    || !_skillEvolutionViewActive(document.getElementById('skills-detail-content'))
    || document.getElementById('skills-section-evolution')?.hidden) return;
  _renderSkillEvolutionPanel(_selectedSkill.source, _selectedSkill.id).catch(() => {});
}

function _skillEvolutionFailureReason(value) {
  return String(value?.reason || value?.error?.message || value?.error || value?.message
    || (typeof value === 'string' ? value : '') || '');
}

/** Business-only correction inside the existing evolution host. No new shell. */
async function _renderSkillEvolutionPanel(source, id) {
  source = _skillSource(source);
  if (_skillSource(source) !== 'custom') { _invalidateSkillEvolutionPanel(false); return; }
  if (_selectedSkill?.source !== source || _selectedSkill?.id !== id || !_skillEvolutionViewActive()) return;
  const section = document.getElementById('skills-section-evolution');
  const panel = document.getElementById('skills-evolution-panel');
  if (!section || !panel) return;
  const state = { source, id, generation: ++_skillEvolutionGeneration, loading: true, proposals: [], error: null };
  _skillEvolutionState = state;
  section.style.display = '';
  _watchSkillEvolutionVisibility(section);
  _paintSkillEvolutionPanel(state);
  try {
    const res = await window.cogseed.invoke('skills.evolution.list', { skillId: id });
    if (!_isSkillEvolutionCurrent(state)) return;
    if (res?.ok === false || !Array.isArray(res?.proposals)) throw res;
    state.proposals = res.proposals;
  } catch (error) {
    if (!_isSkillEvolutionCurrent(state)) return;
    state.error = _skillEvolutionFailureReason(error);
  }
  state.loading = false;
  _paintSkillEvolutionPanel(state);
}

function _paintSkillEvolutionPanel(state) {
  if (!_isSkillEvolutionCurrent(state)) return;
  const { proposals } = state;
  const panel = document.getElementById('skills-evolution-panel');
  if (state.loading) {
    panel.innerHTML = `<div class="skills-evolution-hint">${escapeHtml(t('skills.evolution.loading'))}</div>`;
    return;
  }
  if (state.error !== null) {
    panel.innerHTML = _skillUiEmptyState({
      kind: 'actionable', title: t('skills.evolution.list_failed'), hint: state.error || t('skills.unknown_error'),
      action: { label: t('common.retry'), attrs: { 'data-evolution-retry': true } },
    });
    panel.querySelector('[data-evolution-retry]')?.addEventListener('click', () => {
      if (_isSkillEvolutionCurrent(state)) return _renderSkillEvolutionPanel(state.source, state.id);
    });
    return;
  }
  if (!proposals.length) {
    panel.innerHTML = _skillUiEmptyState({
      kind: 'explained', title: t('skills.evolution.empty_title'), hint: t('skills.evolution.empty_hint'),
    });
    return;
  }
  const toneFor = (status) => status === 'rejected' ? 'critical' : status === 'promoted' ? 'success' : 'attention';
  const labelFor = (status) => {
    const key = `skills.evolution.status_${status}`;
    const label = t(key);
    return label && label !== key ? label : status;
  };
  const rows = proposals.slice(0, 8).map((proposal) => {
    const status = String(proposal.status || '');
    const inactive = proposal.actionability?.actionable === false && (status === 'staged' || status === 'confirmed');
    const gates = Array.isArray(proposal.gates) ? proposal.gates : [];
    const gateText = gates.map((gate) => `${String(gate.gate || '')}: ${t(gate.ok ? 'skills.evolution.gate_passed' : 'skills.evolution.gate_failed')}`).join(' · ');
    const file = String(proposal.patch?.file || '');
    return `<li class="skills-evolution-item">
      <div class="skills-evolution-line">${uiStatusPill({ label: inactive ? t('skills.evolution.status_inactive') : labelFor(status), tone: inactive ? 'neutral' : toneFor(status) })}<span class="skills-evolution-file">${escapeHtml(file)}</span></div>
      <div class="skills-evolution-rationale">${escapeHtml(String(proposal.rationale || ''))}</div>
      ${gateText ? `<div class="skills-evolution-gates">${escapeHtml(gateText)}</div>` : ''}
    </li>`;
  }).join('');
  panel.innerHTML = `<p class="skills-evolution-hint">${escapeHtml(t('skills.evolution.readonly_hint'))}</p><ul class="skills-evolution-list">${rows}</ul>`;
}

// Switch the detail pane to the "installed as an external package" state.
// A URL import can resolve to a verbatim package (in the per-user packages
// tree) rather than an editable skill; main already removed the placeholder
// skill, so there is no skill content to render. Point the user to package
// management instead.
function _showSkillAsPackageState(name) {
  _invalidateSkillEvolutionPanel();
  _skillEditMode = false;
  _skillEditSkillId = null;
  _selectedSkill = null;
  _skillsCache = null;
  const grid = document.getElementById('skills-grid-view');
  const detail = document.getElementById('skills-detail-view');
  if (grid) grid.style.display = 'none';
  if (detail) detail.style.display = 'flex';
  const detailCol = document.getElementById('skills-detail-col');
  if (detailCol) detailCol.style.display = 'none';
  const chatCol = document.getElementById('skills-chat-col');
  if (chatCol) chatCol.style.display = 'none';
  const panel = document.getElementById('skills-as-package');
  if (panel) panel.style.display = '';
  const nameEl = document.getElementById('skills-as-package-name');
  if (nameEl) nameEl.textContent = name || t('skills.as_package.title');
  const descEl = document.getElementById('skills-as-package-desc');
  if (descEl) descEl.textContent = t('skills.as_package.desc');
  const manageBtn = document.getElementById('skills-as-package-manage');
  if (manageBtn) manageBtn.onclick = () => {
    _showSkillsGridView();
    Promise.resolve(loadSkills(true)).finally(() => {
      _scrollPackageCardIntoView(name);
    });
  };
  const backBtn = document.getElementById('skills-as-package-back');
  if (backBtn) backBtn.onclick = () => _onSkillsBack();
  // Placeholder skill is gone and a package may now contribute skills —
  // refresh the grid in the background so a later "Back" shows fresh state.
  Promise.resolve().then(() => loadSkills()).catch(() => {});
}

function _scrollPackageCardIntoView(packageName) {
  const wanted = String(packageName || '');
  const cards = document.querySelectorAll('.skill-card[data-open-package-name]');
  for (const card of cards) {
    if (String(card.dataset.openPackageName || '') !== wanted) continue;
    card.scrollIntoView({ block: 'center' });
    card.classList.add('is-menu-open');
    setTimeout(() => card.classList.remove('is-menu-open'), 1200);
    return;
  }
  document.querySelector('.skills-source-section')?.scrollIntoView({ block: 'start' });
}

function _dropSkillTreeCache(source, id) {
  const key = `${_skillSource(source)}:${id}`;
  _skillTreeCache.delete(key);
}

async function refreshSelectedSkillDetail() {
  if (_skillEditMode || !_selectedSkill?.id || !_selectedSkill?.source) return;
  const detail = document.getElementById('skills-detail-view');
  if (!detail || !_skillEvolutionViewActive(detail)) return;
  _consumeSkillEvolutionVisibility(_skillEvolutionObserver?.takeRecords() || []);
  _restoreSkillEvolutionPanel();
  const source = _selectedSkill.source;
  const id = _selectedSkill.id;
  const filepath = _selectedSkill.filepath || 'SKILL.md';
  _dropSkillTreeCache(source, id);
  await selectSkillFile(source, id, filepath, null);
  const toggle = document.getElementById('skills-source-toggle');
  if (toggle?.getAttribute('aria-expanded') === 'true') {
    await _ensureSkillsSourceExpanded();
  }
}

async function _ensureSkillsSourceExpanded() {
  const toggle = document.getElementById('skills-source-toggle');
  const panel = document.getElementById('skills-source-panel');
  const treeEl = document.getElementById('skills-source-tree');
  if (!toggle || !panel || !treeEl || !_selectedSkill) return;
  panel.style.display = '';
  toggle.setAttribute('aria-expanded', 'true');
  treeEl.innerHTML = `<div style="color:#94a3b8;padding:8px 12px">${escapeHtml(t('skills.loading'))}</div>`;
  await expandSkillTree(_selectedSkill.source, _selectedSkill.id, treeEl);
  _markActiveSkillFileInTree(_selectedSkill.filepath || 'SKILL.md');
}

// Highlight whichever file row in the source tree corresponds to the file
// currently rendered in the body — initial load points at SKILL.md, later
// changes track user clicks via `selectSkillFile`'s nodeEl path.
function _markActiveSkillFileInTree(filepath) {
  const treeEl = document.getElementById('skills-source-tree');
  if (!treeEl) return;
  treeEl.querySelectorAll('.skill-tree-node').forEach(n => n.classList.remove('active'));
  // Use attribute selector with quoted value — file paths can contain `.`,
  // `/` etc. that confuse class-based selectors.
  const safe = String(filepath).replace(/(["\\])/g, '\\$1');
  const target = treeEl.querySelector(`.skill-tree-file[data-path="${safe}"]`);
  if (target) target.classList.add('active');
}

// ─── Per-card ⋯ popover menu (custom / platform / open-tier) ──────────

function _openSkillRowMenu(anchorBtn, id, source) {
  let menu = document.getElementById('skill-row-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'skill-row-menu';
    menu.className = 'skill-row-menu';
    menu.style.display = 'none';
    document.body.appendChild(menu);
  }
  const sameAnchor = menu.dataset.skillId === id
    && menu.dataset.source === source
    && menu.style.display !== 'none';
  if (sameAnchor) { _closeSkillRowMenu(); return; }
  _closeSkillRowMenu();
  menu.dataset.skillId = id;
  menu.dataset.source = source;
  // Edit/delete are gated: custom always allowed; built-in only in dev mode.
  // Enable/disable is always shown (lives in this menu now since cards no
  // longer carry a toggle).
  // Open-tier (external package / global folder): package/filesystem managed —
  // enable/disable only, no edit/delete/upload. Its rows live in a separate
  // cache.
  const isOpenTier = source === 'external' || source === 'global';
  const cached = isOpenTier
    ? (_openSkillsCache || []).find((s) => s.id === id)
    : _skillsCache?.find((s) => s.id === id && s.source === source);
  const enabled = cached ? cached.enabled !== false : true;
  const canEdit = !isOpenTier && (source === 'custom' || (_isSkillPlatformSource(source) && false));
  // Dev-only entry on marketplace items: tag the label so the user knows this isn't a
  // normal user capability (mirrors marketplace.upload's "(dev)" treatment).
  const editLabelSuffix = (_isSkillPlatformSource(source) && false) ? t('common.dev_suffix') : '';
  const items = [];
  if (canEdit) {
    items.push(`<div class="skill-row-menu-item" data-action="edit">${escapeHtml(t('skills.edit') + editLabelSuffix)}</div>`);
  }
  if (!_isSkillReadOnlyInstalled(cached)) {
    items.push(
      `<div class="skill-row-menu-item" data-action="toggle-enabled">${escapeHtml(enabled ? t('component.disable') : t('component.enable'))}</div>`,
    );
  }
  // 平台 / 系统自带技能可转为认知技能（原件保留、两份并存）；系统技能只读列出。
  if (!isOpenTier && (_isSkillPlatformSource(source) || source === 'system')) {
    items.push(`<div class="skill-row-menu-item" data-action="fork-to-cognition">${escapeHtml(t('skills.fork_to_cognition'))}</div>`);
  }
  if (canEdit) {
    items.push(`<div class="skill-row-menu-item is-danger" data-action="delete">${escapeHtml(t('skills.delete'))}</div>`);
  }
  menu.innerHTML = items.join('');
  // While menu open, force the source card's ⋯ visible.
  for (const c of document.querySelectorAll('.skill-card.is-menu-open')) c.classList.remove('is-menu-open');
  anchorBtn.closest('.skill-card')?.classList.add('is-menu-open');
  _positionSkillRowMenu(menu, anchorBtn);
  for (const item of menu.querySelectorAll('.skill-row-menu-item')) {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = item.dataset.action;
      _closeSkillRowMenu();
      if (action === 'edit') {
        await _showSkillsDetailView(source, id);
        if (_selectedSkill && _selectedSkill.id === id && _selectedSkill.source === source) {
          await toggleSkillEditMode();
        }
      } else if (action === 'delete') {
        // Mimic the existing delete flow (from detail page) but for any card.
        _selectedSkill = { source, id, filepath: 'SKILL.md', name: '' };
        await deleteSelectedSkill();
      } else if (action === 'toggle-enabled') {
        if (isOpenTier) {
          await _flipOpenSkillEnabled(id);
        } else {
          const cur = _skillsCache?.find((s) => s.id === id && s.source === source);
          const nextEnabled = !(cur ? cur.enabled !== false : true);
          await _flipSkillEnabled(id, nextEnabled);
        }
      } else if (action === 'fork-to-cognition') {
        await _forkSkillToCognition(source, id);
      }
    });
  }
}

function _closeSkillRowMenu() {
  const menu = document.getElementById('skill-row-menu');
  if (menu) {
    menu.style.display = 'none';
    delete menu.dataset.skillId;
    delete menu.dataset.openSkillId;
    delete menu.dataset.packageName;
    delete menu.dataset.globalSkillGroup;
    delete menu.dataset.source;
  }
  for (const c of document.querySelectorAll('.skill-card.is-menu-open')) c.classList.remove('is-menu-open');
}

function _positionSkillRowMenu(menuEl, anchorEl) {
  menuEl.style.display = 'block';
  menuEl.style.left = '-9999px';
  menuEl.style.top = '-9999px';
  const rect = anchorEl.getBoundingClientRect();
  const menuRect = menuEl.getBoundingClientRect();
  const margin = 8;
  const gap = 4;
  let left = rect.right - menuRect.width;
  if (left < margin) left = margin;
  if (left + menuRect.width > window.innerWidth - margin) {
    left = window.innerWidth - menuRect.width - margin;
  }
  const below = rect.bottom + gap + menuRect.height <= window.innerHeight - margin;
  const top = below ? rect.bottom + gap : Math.max(margin, rect.top - menuRect.height - gap);
  menuEl.style.left = left + 'px';
  menuEl.style.top = top + 'px';
}

// ─── "View source" collapsible (detail page bottom) ─────────────────

async function _toggleSkillsSource() {
  const toggle = document.getElementById('skills-source-toggle');
  const panel = document.getElementById('skills-source-panel');
  if (!toggle || !panel || !_selectedSkill) return;
  const expanded = toggle.getAttribute('aria-expanded') === 'true';
  if (expanded) {
    panel.style.display = 'none';
    toggle.setAttribute('aria-expanded', 'false');
    return;
  }
  await _ensureSkillsSourceExpanded();
}

async function expandSkillTree(source, id, childrenEl) {
  source = _skillSource(source);
  const key = `${source}:${id}`;
  let tree = _skillTreeCache.get(key);
  if (!tree) {
    try {
      const res = await apiFetch(`/api/skills/tree?source=${source}&id=${encodeURIComponent(id)}`);
      const data = await res.json();
      if (!data.ok) return;
      tree = data.tree || [];
      _skillTreeCache.set(key, tree);
    } catch (e) {
      _skillsLog.error('skill tree failed', e);
      return;
    }
  }
  childrenEl.innerHTML = renderTreeNodes(tree, source, id, 1);
  bindTreeNodes(childrenEl, source, id);
}

// Tree icons are centralized in modules/icons.js; classes here only control sizing/color.
const ICON_FOLDER_CLOSED = _skillUiIconHtml('folder', 'skill-tree-node-svg');
const ICON_FOLDER_OPEN = _skillUiIconHtml('folder-open', 'skill-tree-node-svg');
const ICON_FILE = _skillUiIconHtml('file', 'skill-tree-node-svg');

function fileIconSvg(ext) {
  // Generic file icon; color is differentiated via data-ext
  return ICON_FILE;
}

function _setDirIcon(nodeEl, open) {
  const caret = nodeEl.querySelector('.skill-tree-caret');
  if (caret) {
    caret.classList.toggle('collapsed', !open);
  }
  const icon = nodeEl.querySelector('.skill-tree-icon');
  if (icon) icon.innerHTML = open ? ICON_FOLDER_OPEN : ICON_FOLDER_CLOSED;
}

function renderTreeNodes(nodes, source, id, depth) {
  const indent = depth * 18;
  return nodes.map(n => {
    if (n.type === 'dir') {
      const childrenHtml = `<div class="skill-tree-children" data-dir-path="${escapeHtml(n.path)}" style="display:none"></div>`;
      return `
        <div class="skill-tree-node skill-tree-dir" data-type="dir" data-path="${escapeHtml(n.path)}" style="padding-left:${indent}px">
          <span class="skill-tree-caret collapsed"></span>
          <span class="skill-tree-icon icon-folder">${ICON_FOLDER_CLOSED}</span>
          <span class="skill-tree-label">${escapeHtml(n.name)}</span>
        </div>
        ${childrenHtml}
      `;
    }
    return `
      <div class="skill-tree-node skill-tree-file" data-type="file" data-path="${escapeHtml(n.path)}" data-ext="${n.ext || ''}" style="padding-left:${indent}px">
        <span class="skill-tree-caret skill-tree-caret-empty"></span>
        <span class="skill-tree-icon icon-file" data-ext="${n.ext || ''}">${fileIconSvg(n.ext)}</span>
        <span class="skill-tree-label">${escapeHtml(n.name)}</span>
      </div>
    `;
  }).join('');
}

function bindTreeNodes(containerEl, source, id) {
  // File nodes
  containerEl.querySelectorAll(':scope > .skill-tree-file').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      selectSkillFile(source, id, el.dataset.path, el);
    });
  });
  // Directory nodes (direct children)
  const dirs = containerEl.querySelectorAll(':scope > .skill-tree-dir');
  dirs.forEach(dirEl => {
    const dirPath = dirEl.dataset.path;
    const childrenEl = dirEl.nextElementSibling;
    if (!childrenEl || !childrenEl.classList.contains('skill-tree-children')) return;
    dirEl.addEventListener('click', (e) => {
      e.stopPropagation();
      const key = `${source}:${id}/${dirPath}`;
      const isExpanded = _expandedDirs.has(key);
      if (isExpanded) {
        _expandedDirs.delete(key);
        childrenEl.style.display = 'none';
        _setDirIcon(dirEl, false);
      } else {
        _expandedDirs.add(key);
        const tree = _skillTreeCache.get(`${source}:${id}`);
        if (tree) {
          const dirNode = findDirInTree(tree, dirPath);
          if (dirNode && dirNode.children) {
            const depth = dirPath.split('/').length + 1;
            childrenEl.innerHTML = renderTreeNodes(dirNode.children, source, id, depth);
            bindTreeNodes(childrenEl, source, id);
          }
        }
        childrenEl.style.display = '';
        _setDirIcon(dirEl, true);
      }
    });
    if (_expandedDirs.has(`${source}:${id}/${dirPath}`)) {
      const tree = _skillTreeCache.get(`${source}:${id}`);
      if (tree) {
        const dirNode = findDirInTree(tree, dirPath);
        if (dirNode && dirNode.children) {
          const depth = dirPath.split('/').length + 1;
          childrenEl.innerHTML = renderTreeNodes(dirNode.children, source, id, depth);
          bindTreeNodes(childrenEl, source, id);
          childrenEl.style.display = '';
          _setDirIcon(dirEl, true);
        }
      }
    }
  });
}

function findDirInTree(tree, targetPath) {
  for (const n of tree) {
    if (n.type === 'dir' && n.path === targetPath) return n;
    if (n.type === 'dir' && n.children) {
      const found = findDirInTree(n.children, targetPath);
      if (found) return found;
    }
  }
  return null;
}

async function selectSkillFile(source, id, filepath, nodeEl) {
  source = _skillSource(source);
  const skill = _skillsCache?.find(s => s.id === id && s.source === source);
  // Detect "same-skill file switch" vs initial / cross-skill load — only the
  // former needs scroll preservation (user is mid-page browsing source files).
  // Capture this BEFORE _selectedSkill is overwritten.
  const sameSkill = _selectedSkill?.id === id && _selectedSkill?.source === source;
  if (!sameSkill) {
    const ownsEntry = _skillEvolutionDetailEntry?.source === source && _skillEvolutionDetailEntry?.id === id;
    _invalidateSkillEvolutionPanel(!ownsEntry);
  }
  _selectedSkill = { source, id, filepath, name: skill?.name || id };
  // Clear previous active state across all tree nodes (in source-wrap)
  document.querySelectorAll('.skill-tree-node').forEach(n => n.classList.remove('active'));
  if (nodeEl) nodeEl.classList.add('active');
  const content = document.getElementById('skills-detail-content');
  // Defer to CSS — was 'flex' from the old 3-column layout, which now
  // overrides `display: block` and forces sections into horizontal flex.
  if (content) content.style.display = '';
  // Leaving any external-package result state: restore the normal columns.
  const asPkgPanel = document.getElementById('skills-as-package');
  if (asPkgPanel) asPkgPanel.style.display = 'none';
  const detailCol = document.getElementById('skills-detail-col');
  if (detailCol) detailCol.style.display = '';

  const nameEl = document.getElementById('skills-detail-name');
  nameEl.textContent = skill?.name || id;
  nameEl.dataset.skillId = id;
  nameEl.dataset.source = source;
  // Name is editable ONLY in edit mode (req: "非编辑状态不能修改名称").
  // Editability is wired below alongside the description-section toggle —
  // both depend on `editingThis` which is computed a few lines down.
  nameEl.classList.remove('editable');
  nameEl.removeAttribute('title');

  // Header chips: custom = "自定义"; marketplace-installed = category only.
  // Same `_renderSourceMetaHtml` helper as the agent detail page (defined in agents.js,
  // shared via the renderer's flat top-level scope per CLAUDE.md §8).
  const sourceEl = document.getElementById('skills-detail-source');
  sourceEl.className = 'skills-doc-source-row';
  const cognitionLink = source === 'custom' && skill?.cognitionOwned === true
    ? _skillUiButton({
      label: t('skills.cognition_asset_open'),
      role: 'secondary',
      size: 'sm',
      attrs: { 'data-skill-open-cognition': true },
    })
    : '';
  sourceEl.innerHTML = _renderSourceMetaHtml({
    source,
    version: skill?.version || '',
    category: skill?.category || '',
  }) + cognitionLink + (_isHubSkillDisabled(skill) ? uiStatusPill({ label: t('marketplace.state_disabled'), tone: 'attention', attrs: { title: t('marketplace.disabled_hint') } }) : '');
  sourceEl.querySelector('[data-skill-open-cognition]')?.addEventListener('click', () => {
    if (typeof window.openSkillHomeById === 'function') {
      window.openSkillHomeById(id);
      return;
    }
    // 认知资产是懒加载特性：先装载 recall，再打开 SKILL 详情。
    if (typeof window.loadRendererFeature !== 'function') return;
    void window.loadRendererFeature('recall').then(() => {
      if (typeof window.openSkillHomeById === 'function') window.openSkillHomeById(id);
    });
  });
  _renderSkillDetailCategory(skill, source);

  // Doc sections (description / external dependencies / dependent
  // skills / other attributes) — seed with the cached description so
  // the page isn't blank on first paint; refined once SKILL.md
  // frontmatter parses.
  const seedDesc = pickDesc(skill, getLang()).trim();
  _renderSkillSections(seedDesc ? [['description', seedDesc]] : []);

  // Actions bar: visible when a skill is selected.
  // Order: use (icon) / edit / enable-disable / delete.
  // In edit mode only the "done" button (the relabeled "edit") is
  // shown; everything else hides.
  const canEditThisSkill = source === 'custom' || (_isSkillPlatformSource(source) && false);
  const editingThis = _skillEditMode && _skillEditSkillId === id && canEditThisSkill;
  const actions = document.getElementById('skills-detail-actions');
  if (actions) {
    actions.classList.remove('is-hidden');
    const useBtn = document.getElementById('skill-use-btn');
    const editBtn = document.getElementById('skill-edit-btn');
    const enableBtn = document.getElementById('skill-enabled-btn');
    const uploadBtn = document.getElementById('skill-upload-marketplace-btn');
    const delBtn = document.getElementById('skill-delete-btn');
    if (useBtn) {
      useBtn.style.display = editingThis ? 'none' : '';
      useBtn.disabled = skill?.enabled === false || _isHubSkillDisabled(skill) || _isSkillWithheld(skill);
      useBtn.setAttribute('aria-disabled', String(useBtn.disabled));
      useBtn.classList.toggle('is-disabled', useBtn.disabled);
      useBtn.textContent = _isHubSkillDisabled(skill) ? t('marketplace.state_disabled') : t('skills.use');
      useBtn.title = _isHubSkillDisabled(skill) ? t('marketplace.disabled_hint') : t('skills.use_tooltip');
      useBtn.setAttribute('aria-label', useBtn.title);
    }
    if (editBtn) editBtn.style.display = canEditThisSkill ? '' : 'none';
    if (enableBtn) enableBtn.style.display = editingThis ? 'none' : '';
    // Marketplace publishing is not part of the open-source build.
    if (uploadBtn) uploadBtn.style.display = 'none';
    if (delBtn) delBtn.style.display = (canEditThisSkill && !editingThis) ? '' : 'none';
  }

  // Wire name editability and hide the
  // description section while editing (req #3: edit description by editing
  // the `description_*:` frontmatter in SKILL.md, not via a separate UI
  // block). In dev mode, marketplace skill names are display metadata only:
  // saving writes SKILL.md frontmatter without renaming the marketplace id dir.
  const nameEditable = editingThis && (source === 'custom' || (_isSkillPlatformSource(source) && false));
  _toggleSkillNameEditable(nameEl, nameEditable);
  const summarySection = document.getElementById('skills-section-summary');
  if (summarySection) summarySection.style.display = editingThis ? 'none' : '';

  // Refresh the per-skill enable/disable button label + click handler.
  _renderSkillEnabledButton({ id, enabled: skill?.enabled !== false });

  const body = document.getElementById('skills-detail-body');
  // Don't show a loading placeholder — it would collapse body height
  // before the new content arrives. Keep the previous content visible.
  // For same-skill file switches, pin body's min-height to its current
  // rendered height ONLY for the duration of the fetch + render so the
  // body doesn't visibly collapse while the network call is in flight.
  // The pin is cleared right after render so the body resettles to the
  // new file's natural height — otherwise switching from a long source
  // (e.g. SKILL.md) back to a short script leaves the body padded to
  // the previous height and a large blank area appears below the new
  // content. `_showSkillsGridView` / `_showSkillsDetailView` also reset
  // minHeight on grid return / skill switch as a defensive backstop.
  const detailContent = document.getElementById('skills-detail-content');
  const savedScroll = detailContent ? detailContent.scrollTop : 0;
  if (sameSkill) {
    const oldBodyHeight = body.offsetHeight || 0;
    if (oldBodyHeight) body.style.minHeight = oldBodyHeight + 'px';
  }

  // Kick off the current-file read and (if we aren't already reading it) a
  // parallel SKILL.md read to populate header metadata. The extra fetch is
  // ~1 round-trip on a sub-KB file, and lets the header stay accurate when
  // the user is browsing `scripts/*.ts` inside a skill.
  const mainPromise = apiFetch(`/api/skills/read?source=${source}&id=${encodeURIComponent(id)}&file=${encodeURIComponent(filepath)}`)
    .then((r) => r.json());
  const skillMdPromise = filepath === 'SKILL.md'
    ? mainPromise
    : apiFetch(`/api/skills/read?source=${source}&id=${encodeURIComponent(id)}&file=SKILL.md`)
        .then((r) => r.json())
        .catch(() => null);

  // Render the doc sections as soon as SKILL.md comes back — don't block
  // on the main file body.
  skillMdPromise.then((md) => {
    // Guard: selection may have changed while we were awaiting.
    if (_selectedSkill?.id !== id || _selectedSkill?.source !== source) return;
    const content = md && md.ok ? (md.content || '') : '';
    const pairs = _parseSkillFrontmatterPairs(content);
    const fallbackDesc = pickDesc(skill, getLang()).trim();
    _renderSkillSections(pairs.length
      ? pairs
      : (fallbackDesc ? [['description', fallbackDesc]] : []));
  });

  try {
    const data = await mainPromise;
    if (data.ok) {
      const editable = _skillEditMode && _skillEditSkillId === id && canEditThisSkill;
      if (editable) _renderSkillFileEditor(body, data.content || '', data.ext);
      else _renderSkillFileView(body, data.content || '', data.ext);
    } else {
      body.innerHTML = `<span style="color:var(--danger)">${escapeHtml(data.error)}</span>`;
    }
  } catch (e) {
    body.innerHTML = `<span style="color:var(--danger)">${escapeHtml(t('skills.load_failed'))}</span>`;
  }
  // Release the loading-time minHeight pin so the body collapses to the
  // new file's natural height. Without this, switching from a long file
  // back to a short one leaves a blank area below the new content (the
  // pin was kept monotonically across same-skill file switches).
  if (sameSkill) body.style.minHeight = '';
  // Restore scroll defensively. innerHTML swaps + section re-renders can
  // shift scrollHeight before the new content settles; clamping pulls
  // scrollTop unexpectedly. Setting it back is cheap and idempotent — the
  // browser will clamp scrollTop to the new (possibly smaller) scrollHeight
  // when the new file is shorter, which is the right outcome now that the
  // body height honestly reflects the new content.
  if (detailContent) detailContent.scrollTop = savedScroll;

  // Chat column visibility is driven by edit-mode toggle.
  // Selecting a different skill resets edit mode off.
  const chatCol = document.getElementById('skills-chat-col');
  if (_skillEditMode && _skillEditSkillId === id && canEditThisSkill) {
    chatCol.style.display = 'flex';
  } else {
    // Switching skill mid-stream needs to abort, otherwise the singleton
    // controller's pending state bleeds into the next skill's edit panel
    // (the send button shows streaming for a fresh chat).
    if (_skillEditMode) {
      try { _skillChatCtrl?.abort(); } catch (_) { /* ignore */ }
    }
    _skillEditMode = false;
    _skillEditSkillId = null;
    chatCol.style.display = 'none';
  }
  _updateEditButtonLabel();
}

// Parse SKILL.md YAML frontmatter into ordered [key, value] pairs.
// Mirrors the server-side parser in `core-agent/src/skills/frontmatter.ts`
// but also collects indented block values (`key:` followed by `  - item`
// or `  text`) so multi-line fields like `read_when:` render correctly.
function _normalizeSkillFrontmatterDisplayValue(value) {
  if (typeof normalizeDisplayText === 'function') return normalizeDisplayText(value);
  return String(value || '')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\{2,}/g, '\\')
    .replace(/\s+/g, ' ')
    .trim();
}

function _parseSkillFrontmatterPairs(content) {
  if (!content) return [];
  const first = content.indexOf('\n');
  const head = (first >= 0 ? content.slice(0, first) : content).trim();
  if (head !== '---') return [];
  const lines = content.split('\n');
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') { close = i; break; }
  }
  if (close < 0) return [];

  const pairs = [];
  let i = 1;
  while (i < close) {
    const line = lines[i];
    const trimmed = line.trim();
    i++;
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    if (!key) continue;
    let value = line.slice(colon + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
        (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      value = value.slice(1, -1);
    }
    value = _normalizeSkillFrontmatterDisplayValue(value);
    if (!value) {
      // Collect indented continuation (block list or folded scalar).
      const block = [];
      while (i < close) {
        const next = lines[i];
        if (!next.trim() || /^\s+\S/.test(next)) {
          if (next.trim()) block.push(next.replace(/^\s+/, '').replace(/^-\s*/, ''));
          i++;
        } else break;
      }
      value = block.join('\n');
    }
    pairs.push([key, value]);
  }
  return pairs;
}

function _renderSkillDetailCategory(skill, source) {
  const section = document.getElementById('skills-section-category');
  const slot = document.getElementById('skills-detail-category');
  if (section) section.style.display = 'none';
  if (slot) slot.innerHTML = '';
  const isCustom = source === 'custom';
  if (!isCustom) return;
  const sourceEl = document.getElementById('skills-detail-source');
  if (!sourceEl) return;
  const skillId = skill?.id || _selectedSkill?.id;
  _mountDetailCategorySelect(sourceEl, {
    value: skill?.category || 'general',
    onChange: async (category, api) => {
      try {
        const res = await window.cogseed.invoke('skills.update', {
          id: skillId,
          updates: { category: category || 'general' },
          skipRename: true,
        });
        if (!res || res.ok === false || !res.skill) {
          api.setValue(skill?.category || 'general');
          uiAlert((res && res.error) || t('skills.save_failed'));
          return;
        }
        skill.category = res.skill.category || category || 'general';
        _skillsCache = null;
        await loadSkills(true);
        if (_selectedSkill?.id === skillId) {
          await selectSkillFile('custom', skillId, _selectedSkill.filepath || 'SKILL.md', null);
        }
      } catch (err) {
        api.setValue(skill?.category || 'general');
        uiAlert((err && err.message) || t('skills.save_failed'));
      }
    },
  }).catch((err) => _skillsLog.warn('render category select failed', err));
}

// Single source of truth for rendering frontmatter fields into the
// document. Splits known fields into their own dedicated sections (with
// labels) and tucks any unknown leftover keys under "other
// attributes". Hides any section whose content is empty (except the
// description, which always renders so the reader sees a placeholder
// when missing).
function _renderSkillSections(pairs) {
  const map = new Map();
  for (const [k, v] of (pairs || [])) {
    if (k && k !== 'name') map.set(k, v);
  }
  // — Description — pick by current UI language with cross-language fallback (so a
  // single-language skill still shows something instead of going blank).
  const summaryEl = document.getElementById('skills-detail-summary');
  if (summaryEl) {
    const desc = pickDesc({
      description_zh: map.get('description_zh'),
      description_en: map.get('description_en'),
    }, getLang()).trim() || (map.get('description') || '').trim();
    if (desc) {
      summaryEl.classList.remove('is-empty');
      summaryEl.textContent = desc;
    } else {
      summaryEl.classList.add('is-empty');
      summaryEl.textContent = _selectedSkill?.source === 'custom'
        ? t('skills.no_desc') : '';
    }
  }

  // — Other attributes —
  // CogSeed skill frontmatter is intentionally tiny: name, bilingual
  // description, and category. Unknown/external metadata has no runtime
  // effect, so authoring writes strip it and the read-only view hides any
  // legacy leftovers instead of presenting them as meaningful properties.
  const extraSection = document.getElementById('skills-section-extra');
  const extraBody = document.getElementById('skills-detail-extra');
  if (extraSection && extraBody) {
    extraSection.style.display = 'none';
    extraBody.innerHTML = '';
  }
}

// Read-only view of a skill file. Markdown renders, other formats get a
// code block. Stores the raw content on the element so the editor variant
// can reset on "discard changes" without re-fetching.
function _renderSkillFileView(body, content, ext) {
  body.className = 'skills-detail-body';
  body.dataset.rawContent = content;
  if (ext === 'md') {
    body.classList.add('markdown-body');
    body.innerHTML = renderMarkdownFull(content);
  } else {
    body.innerHTML = `<pre class="code-view"><code>${escapeHtml(content)}</code></pre>`;
  }
}

// Editable textarea view with debounced auto-save. Shown when _skillEditMode
// is on for a custom skill. No explicit save button — edits flush to disk
// ~600ms after the user pauses typing. Target id/file are captured in the
// closure so a save in flight always targets the file it was scheduled for,
// even if the user navigates to another file meanwhile.
function _renderSkillFileEditor(body, content, _ext) {
  body.className = 'skills-detail-body skills-detail-editing';
  body.dataset.rawContent = content;
  body.innerHTML = `
    <div class="skill-file-toolbar">
      <span class="skill-file-status" data-role="status"></span>
    </div>
    <textarea class="skill-file-editor" spellcheck="false"></textarea>
  `;

  const ta = body.querySelector('.skill-file-editor');
  const statusEl = body.querySelector('[data-role="status"]');
  ta.value = content;

  const skillId = _selectedSkill?.id || '';
  const filepath = _selectedSkill?.filepath || 'SKILL.md';

  const setStatus = (text, kind = '') => {
    statusEl.textContent = text;
    statusEl.className = 'skill-file-status' + (kind ? ' is-' + kind : '');
  };

  let saveTimer = null;
  let saving = false;
  let queuedValue = null;

  const performSave = async (value) => {
    saving = true;
    setStatus(t('skills.saving'), 'saving');
    try {
      const res = await apiFetch('/api/skills/write', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: skillId, file: filepath, content: value }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || t('skills.unknown_error'));
      body.dataset.rawContent = value;
      setStatus(t('skills.saved'), 'ok');
      // SKILL.md edits change name/description/frontmatter — refresh side list.
      if (filepath === 'SKILL.md') {
        _skillsCache = null;
        await loadSkills();
      }
    } catch (e) {
      setStatus(t('skills.save_failed_with', { reason: e.message || e }), 'err');
    } finally {
      saving = false;
      if (queuedValue !== null) {
        const next = queuedValue;
        queuedValue = null;
        performSave(next);
      }
    }
  };

  const scheduleSave = () => {
    clearTimeout(saveTimer);
    setStatus(t('skills.editing'));
    saveTimer = setTimeout(() => {
      const value = ta.value;
      if (value === body.dataset.rawContent) { setStatus(''); return; }
      if (saving) { queuedValue = value; return; }
      performSave(value);
    }, 600);
  };

  ta.addEventListener('input', scheduleSave);
}

// ─── Skill name inline edit (mirrors agents.js's name editor) ───
//
// Replaces the older click-to-prompt rename path. The name field is now
// only editable inside Skill detail's edit mode (req: 非编辑状态不能修改名称).
// Wire-up:
//   - Enter edit  → contenteditable + bind input/blur (one-time per element)
//   - Type        → debounce 800ms → save SKILL.md frontmatter `name:`
//                   via `skipRename:true` (no dir rename mid-typing)
//   - Blur        → flush pending save
//   - Done click  → flush + validate; if invalid alert + revert DOM;
//                   if valid AND name actually changed, fire one final
//                   `skipRename:false` to commit the directory rename.

const SKILL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
function _isValidSkillNameCharset(name) {
  if (typeof name !== 'string' || name.length <= 0) return false;
  if (typeof window.nameDisplayWidth === 'function' && window.nameDisplayWidth(name) > window.NAME_DISPLAY_MAX_UNITS) return false;
  return SKILL_NAME_RE.test(name);
}

function _isEditablePlatformSkill(skill) {
  return !!skill && _isSkillPlatformSource(skill.source) && false;
}

function _canEditSelectedSkillName() {
  return !!_selectedSkill && (_selectedSkill.source === 'custom' || _isEditablePlatformSkill(_selectedSkill));
}

function _selectedSkillNameFallback() {
  if (!_selectedSkill) return '';
  return String(_selectedSkill.source === 'custom'
    ? _selectedSkill.id
    : (_selectedSkill.name || _selectedSkill.id || '')).trim();
}

function _isValidSkillDisplayName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) return false;
  if (typeof window.nameDisplayWidth === 'function' && window.nameDisplayWidth(trimmed) > window.NAME_DISPLAY_MAX_UNITS) return false;
  return true;
}

function _isValidSkillNameForSelected(name) {
  return _isEditablePlatformSkill(_selectedSkill)
    ? _isValidSkillDisplayName(name)
    : _isValidSkillNameCharset(name);
}

function _toggleSkillNameEditable(nameEl, on) {
  if (!nameEl) return;
  nameEl.setAttribute('contenteditable', on ? 'plaintext-only' : 'false');
  nameEl.classList.toggle('is-editing', !!on);
  if (on) _bindSkillNameSave(nameEl);
}

function _bindSkillNameSave(nameEl) {
  if (nameEl.dataset.bound === '1') return;
  nameEl.dataset.bound = '1';
  if (typeof window.bindNameLimitControl === 'function') window.bindNameLimitControl(nameEl);
  nameEl.addEventListener('input', () => _scheduleSkillFieldSave('name', nameEl.innerText));
  nameEl.addEventListener('blur', () => _flushSkillFieldSave());
}

let _pendingSkillField = null;
let _skillFieldSaveTimer = null;
function _scheduleSkillFieldSave(field, value) {
  if (!_canEditSelectedSkillName()) return;
  _pendingSkillField = { field, value };
  clearTimeout(_skillFieldSaveTimer);
  _skillFieldSaveTimer = setTimeout(_flushSkillFieldSave, 800);
}

// `validate` is true ONLY when the user explicitly commits (clicks 完成);
// typing-debounced and blur-triggered flushes pass false — bad names
// silently skip the save (DOM keeps the in-progress text) instead of
// popping a uiAlert mid-keystroke. Mirrors agents.js::_flushAgentFieldSave.
//
// During typing we use `skipRename:true` so the directory id stays as the
// original until Done; that keeps the URL / cache keyed by the same id and
// avoids a flurry of dir renames per keystroke. The Done branch fires a
// final `skipRename:false` update to commit the directory rename when the
// new name passed validation and actually differs from the original id.
async function _flushSkillFieldSave({ validate = false } = {}) {
  clearTimeout(_skillFieldSaveTimer);
  _skillFieldSaveTimer = null;
  // Clicking Done blurs the contenteditable title before the click handler
  // runs. That blur autosave can clear `_pendingSkillField`; recover the
  // current DOM value so the explicit commit still performs the dir rename.
  if (!_pendingSkillField && validate && _canEditSelectedSkillName()) {
    const nameEl = document.getElementById('skills-detail-name');
    if (nameEl && String(nameEl.innerText || '').trim() !== _selectedSkillNameFallback()) {
      _pendingSkillField = { field: 'name', value: nameEl.innerText };
    }
  }
  if (!_pendingSkillField || !_selectedSkill) return true;
  const { field, value } = _pendingSkillField;
  if (field === 'name') {
    const invalid = !_isValidSkillNameForSelected(String(value || ''));
    if (invalid) {
      if (!validate) return false;
      _pendingSkillField = null;
      await uiAlert(t('skills.name_invalid'));
      const nameEl = document.getElementById('skills-detail-name');
      if (nameEl) nameEl.innerText = _selectedSkillNameFallback();
      if (_selectedSkill.source === 'custom') {
        // Roll the SKILL.md frontmatter back to the original id too — the
        // skipRename:true writes during typing left a possibly-invalid name
        // on disk; revert so the next listSkills auto-heal doesn't misfire.
        try {
          await apiFetch(`/api/skills/${encodeURIComponent(_selectedSkill.id)}/update?skipRename=1`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: _selectedSkill.id }),
          });
        } catch (_) { /* best-effort revert */ }
      }
      return false;
    }
  }
  _pendingSkillField = null;
  const currentId = _selectedSkill.id;
  const newName = String(value || '').trim();
  if (_isEditablePlatformSkill(_selectedSkill)) {
    try {
      const data = await window.cogseed.invoke('skills.updateForEdit', {
        id: currentId,
        updates: { [field]: value },
      });
      if (!data || data.ok === false) {
        throw new Error(data?.error || 'save failed');
      }
      if (field === 'name') {
        const nextName = data.skill?.name || newName || currentId;
        _skillsCache = null;
        _skillTreeCache.clear();
        await loadSkills();
        _selectedSkill = { ..._selectedSkill, name: nextName };
        const nameEl = document.getElementById('skills-detail-name');
        if (nameEl) nameEl.innerText = nextName;
      }
      return true;
    } catch (e) {
      if (validate && field === 'name') {
        await uiAlert(t('skills.rename_failed', { reason: e.message || e }));
        const nameEl = document.getElementById('skills-detail-name');
        if (nameEl) nameEl.innerText = _selectedSkillNameFallback();
      }
      return false;
    }
  }
  const skipRename = !validate || newName === currentId;
  // ipc-shim's `wrapAsUpdates` wraps the body under `updates`, so the
  // request body holds only field values; `skipRename` rides on the URL
  // query string so it lands as a sibling of `updates` in the IPC payload.
  const url = `/api/skills/${encodeURIComponent(currentId)}/update${skipRename ? '?skipRename=1' : ''}`;
  try {
    const res = await apiFetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: value }),
    });
    const data = await res.json();
    if (!data.ok) {
      throw new Error(data.error || 'save failed');
    }
    if (validate && field === 'name' && !skipRename) {
      // Directory was renamed — refresh caches + update _selectedSkill.id
      // so subsequent calls (selectSkillFile / chat dir lookup) hit the
      // new id, not the stale one.
      const resultId = data.skill?.id || newName;
      _skillsCache = null;
      _skillTreeCache.clear();
      _expandedDirs.delete(`custom:${currentId}`);
      await loadSkills();
      _selectedSkill = { ..._selectedSkill, id: resultId };
      _skillEditSkillId = resultId;
    }
    return true;
  } catch (e) {
    if (validate && field === 'name') {
      await uiAlert(t('skills.rename_failed', { reason: e.message || e }));
      const nameEl = document.getElementById('skills-detail-name');
      if (nameEl) nameEl.innerText = _selectedSkill.id;
    }
    return false;
  }
}

// ─── Inline skill chat (edit-mode only, per-skill storage) ───

let _skillEditMode = false;
let _skillEditSkillId = null;
// Id of an unconfirmed URL-import placeholder skill. While set, leaving the
// import chat discards the draft if it was never authored (e.g. the source was
// installed as an external package, or the install failed). Cleared once the
// import produces real content or finalizes as a package.
let _importDraftId = null;
// W5: 刚展示过统一导入检查弹窗的技能 id——其编辑会话的 Done 预检跳过一次，
// 避免"导入弹窗确认后，Done 又弹一次声明预检"的双弹窗。
let _importCheckPopupShownFor = null;

function _updateEditButtonLabel() {
  const btn = document.getElementById('skill-edit-btn');
  if (!btn) return;
  if (_skillEditMode) {
    btn.textContent = t('skills.edit_btn_done');
    return;
  }
  // Tag the "Edit" label on marketplace skills (dev-only entry); the "Done"
  // branch above stays bare — in edit mode the marker is redundant.
  const suffix = (_isSkillPlatformSource(_selectedSkill?.source) && false) ? t('common.dev_suffix') : '';
  btn.textContent = t('skills.edit_btn_edit') + suffix;
}

function _skillImportAutoSeedFromResponse(data) {
  if (data?.seedModelText === false || data?.seedMessage === false) return false;
  const modelText = typeof data?.seedModelText === 'string' && data.seedModelText.trim()
    ? data.seedModelText.trim()
    : (typeof data?.seedMessage === 'string' ? data.seedMessage.trim() : '');
  if (!modelText) return true;
  const displayText = typeof data?.seedDisplayText === 'string' && data.seedDisplayText.trim()
    ? data.seedDisplayText.trim()
    : t('skills.import_seed_display');
  return { displayText, modelText, force: true };
}

function _skillAutoSeedHasModelText(autoSeed) {
  if (typeof autoSeed === 'string') return !!autoSeed.trim();
  return !!(autoSeed && typeof autoSeed === 'object' && typeof autoSeed.modelText === 'string' && autoSeed.modelText.trim());
}

function _declarationCheckLines(decl) {
  if (!decl) return [];
  const out = [];
  if (decl.status === 'unavailable') out.push(`• ${t('skills.secpanel_declaration_unavailable')}`);
  else if (decl.status === 'mismatch') out.push(`• ${t('skills.secpanel_declaration_mismatch')}`);
  else if (decl.status === 'needs_input') out.push(`• ${t('skills.secpanel_declaration_needs_input')}`);
  else if (decl.status === 'pass_with_warnings') out.push(`• ${t('skills.secpanel_declaration_warnings')}`);
  for (const f of (decl.findings || []).slice(0, 6)) {
    out.push(`• ${f.ruleId}${f.message ? ` — ${f.message}` : ''}`);
  }
  return out;
}

// When called with {autoSeed: true} (e.g. right after skill creation), sends
// a short "help me refine this skill" message to kick off the LLM. Import
// flows pass {displayText, modelText}: the chat bubble stays concise, while
// model_text carries the full source-inspection instructions. In plain edit
// mode (user clicks "edit" on an existing skill) no message is sent
// automatically — the user drives the conversation from a blank input.
async function toggleSkillEditMode(opts = {}) {
  if (!_selectedSkill) return;
  // Marketplace editing is dev-only; lift the source guard accordingly.
  if (_selectedSkill.source !== 'custom'
      && !(_isSkillPlatformSource(_selectedSkill.source) && false)) return;
  if (_skillEditMode && _skillEditSkillId === _selectedSkill.id) {
    // Abort any in-flight reply so "done" means "stop + exit", not
    // "exit but keep streaming". The chat controller is a singleton;
    // leaving it pending also leaks the streaming-button state into
    // the next skill's edit panel when the user clicks "edit"
    // elsewhere.
    try { _skillChatCtrl?.abort(); } catch (_) { /* ignore */ }
    // Done click is the explicit commit point: flush any pending name
    // edit + validate. Invalid name → alert + revert DOM (and roll the
    // SKILL.md frontmatter back to the original id, see the validate
    // branch in `_flushSkillFieldSave`). Valid + actually-changed name
    // → fires a `skipRename:false` update which commits the directory
    // rename + refreshes caches before we re-render readonly view.
    const committed = await _flushSkillFieldSave({ validate: true });
    if (committed === false) return;

    try {
      const precheck = await window.cogseed.invoke('skills.checkDeclaration', {
        id: _skillEditSkillId,
      });
      const lines = _importCheckPopupShownFor === _skillEditSkillId
        ? [] // 刚在统一导入弹窗里展示过——不再重复弹预检
        : _declarationCheckLines(precheck?.declarationCheck);
      _importCheckPopupShownFor = null;
      if (lines.length) {
        const choice = typeof uiChoice === 'function'
          ? await uiChoice({
            title: t('skills.edit_declaration_precheck_title'),
            message: `${t('skills.edit_declaration_precheck_body')}\n\n${lines.join('\n')}`,
            choices: [
              { id: 'continue', label: t('skills.edit_declaration_precheck_continue'), style: 'primary' },
              { id: 'back', label: t('skills.edit_declaration_precheck_back'), style: '' },
            ],
          })
          : 'continue';
        if (choice !== 'continue') return;
      }
    } catch (_) { /* precheck is advisory */ }

    // Explicit "Done" is a commit: keep the skill (even an empty import draft
    // the user chose to finalize) and stop the back-prompt from firing.
    _importDraftId = null;
    _skillEditMode = false;
    _skillEditSkillId = null;
    document.getElementById('skills-chat-col').style.display = 'none';
    _updateEditButtonLabel();
    // Swap the body back to read-only view of the current file. Use the
    // _selectedSkill.id snapshot — flush may have rotated it if the
    // directory got renamed.
    await selectSkillFile(_selectedSkill.source, _selectedSkill.id,
      _selectedSkill.filepath || 'SKILL.md', null);
    return;
  }
  _skillEditMode = true;
  _skillEditSkillId = _selectedSkill.id;
  document.getElementById('skills-chat-col').style.display = 'flex';
  _updateEditButtonLabel();
  // Re-render the currently selected file as an editor.
  await selectSkillFile(_selectedSkill.source, _selectedSkill.id,
    _selectedSkill.filepath || 'SKILL.md', null);
  _ensureSkillChatController();
  await _skillChatCtrl.loadHistory();
  await _chatAttachRefreshFromServer(_skillEditAttachmentCid(_skillEditSkillId));
  if (opts.autoSeed) {
    const existing = document.querySelectorAll('#skills-chat-messages .chat-message');
    const forceAutoSeed = !!(opts.autoSeed && typeof opts.autoSeed === 'object' && opts.autoSeed.force === true);
    if (forceAutoSeed || existing.length === 0) {
      const baseSeed = t('skills.help_finish_seed_model');
      const importSeed = typeof opts.autoSeed === 'string'
        ? opts.autoSeed.trim()
        : (opts.autoSeed && typeof opts.autoSeed === 'object' && typeof opts.autoSeed.modelText === 'string'
            ? opts.autoSeed.modelText.trim()
            : '');
      const seed = importSeed
        ? [baseSeed, importSeed].filter(Boolean).join('\n\n')
        : baseSeed;
      const displayText = importSeed
        ? (opts.autoSeed && typeof opts.autoSeed === 'object' && typeof opts.autoSeed.displayText === 'string' && opts.autoSeed.displayText.trim()
            ? opts.autoSeed.displayText.trim()
            : t('skills.import_seed_display'))
        : t('skills.help_finish_seed');
      await _skillChatCtrl.send(displayText, { model_text: seed });
    }
  }
}

// Lazy singleton — created once, driven by `_skillEditSkillId` via the id
// resolver so it follows the currently active skill.
let _skillChatCtrl = null;
let _skillEditAttachmentsBound = false;
let _pendingSkillImportReplacementId = null;

function _skillEditAttachmentCid(skillId) {
  return skillId ? `skill-edit-${skillId}` : '';
}

function _bindSkillEditAttachments() {
  if (_skillEditAttachmentsBound) return;
  _skillEditAttachmentsBound = true;
  const btn = document.getElementById('skills-chat-attach-btn');
  const area = document.querySelector('.skills-chat-input-area');
  const input = document.getElementById('skills-chat-input');
  const currentCid = () => _skillEditAttachmentCid(_skillEditSkillId || '');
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

async function _buildSkillEditChatExtraBody(_content, skillId, state) {
  const cid = _skillEditAttachmentCid(skillId);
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

function _ensureSkillChatController() {
  if (_skillChatCtrl) return _skillChatCtrl;
  _bindSkillEditAttachments();
  _skillChatCtrl = createChatController({
    historyEl: 'skills-chat-messages',
    inputEl: 'skills-chat-input',
    sendBtnEl: 'skills-chat-send-btn',
    getCurrentId: () => _skillEditSkillId,
    historyEndpoint: (id) => `/api/skills/${encodeURIComponent(id)}/chat`,
    streamEndpoint: (id) => `/api/skills/${encodeURIComponent(id)}/chat/send/stream`,
    clearEndpoint: (id) => `/api/skills/${encodeURIComponent(id)}/chat`,
    features: { archive: false, scrollPin: true, queue: true },
    queue: {
      keyPrefix: 'skill',
      panelId: 'skills-chat-queue',
      listId: 'skills-chat-queue-list',
      countId: 'skills-chat-queue-count',
    },
    hooks: {
      buildExtraBody: _buildSkillEditChatExtraBody,
      async onFinal(ev, msgEl, id) {
        // Authoring wrote real files → this import produced a genuine custom
        // skill; commit it so backing out no longer prompts/discards.
        const committedImport = !!_importDraftId && (!!(ev?.written?.length) || !!(ev?.created?.length));
        if (ev?.written?.length || ev?.created?.length) _importDraftId = null;
        // W5: URL 导入首次落盘 → 跑准入并弹统一的"导入检查结果"弹窗（仅一次）。
        if (committedImport) {
          _showUrlImportCheckResult(_skillEditSkillId || id).catch(() => {});
        }
        if (_pendingSkillImportReplacementId) {
          const nextId = _pendingSkillImportReplacementId;
          _pendingSkillImportReplacementId = null;
          _importDraftId = null;
          _skillEditSkillId = nextId;
          _selectedSkill = { source: 'custom', id: nextId, filepath: 'SKILL.md' };
          _skillsCache = null;
          await _showSkillsDetailView('custom', nextId);
          await _skillChatCtrl.loadHistory();
          return;
        }
        // Skill chat may rewrite files on disk; refresh the detail pane so
        // the tree and SKILL.md display reflect the new state.
        await _refreshSkillView();
      },
      onStreamEvent(ev, msgEl, id) {
        const inner = ev?.event;
        if (!inner) return;
        // `skill_as_package`: the URL import was installed as an external
        // package and main deleted the placeholder skill. Switch the detail
        // pane to the package result state (no skill content to show).
        if (inner.stream === 'skill_as_package') {
          // Placeholder already deleted by main; clear the draft guard so the
          // grid-view exit doesn't try to re-discard a gone id.
          _importDraftId = null;
          _showSkillAsPackageState(inner.data?.name || '');
          return;
        }
        if (inner.stream === 'skill_import_replaced') {
          const nextId = inner.data?.skillId || inner.data?.skills?.[0]?.skill_id || '';
          if (nextId) {
            _pendingSkillImportReplacementId = nextId;
            _importDraftId = null;
            _skillsCache = null;
          }
          return;
        }
        // Auto-rename on `skill_renamed` event from main: the skill's
        // SKILL.md `name:` differs from its dir id, so main moved the dir
        // (and its chat dir + session id) to the new id. Switch the
        // active edit chat to the new id transparently.
        if (inner.stream !== 'skill_renamed') return;
        const { oldId, newId } = inner.data || {};
        if (!oldId || !newId || oldId === newId) return;
        if (id !== oldId && _skillEditSkillId !== oldId) return;
        // A rename means real content was authored — commit the import draft.
        _importDraftId = null;
        // Update active selection / id-resolver target
        _skillEditSkillId = newId;
        if (_selectedSkill && _selectedSkill.id === oldId) {
          _selectedSkill = { ..._selectedSkill, id: newId };
        }
        _skillsCache = null;
        // Refresh list + detail pane lazily — avoid blocking the stream
        // reader. If the user is mid-stream we can't reload mid-flight, so
        // fire-and-forget; the stream reader will keep yielding into the
        // (still attached) msgEl.
        Promise.resolve().then(() => loadSkills()).catch(() => {});
      },
    },
  });
  return _skillChatCtrl;
}

async function clearSkillChat() {
  if (!_skillEditSkillId) return;
  if (!(await uiConfirm(t('skills.clear_confirm')))) return;
  _ensureSkillChatController();
  await _skillChatCtrl.clear();
}

async function _refreshSkillView() {
  if (!_skillEditSkillId) return;
  const sid = _skillEditSkillId;
  // Source must come from the active selection, not be hardcoded — dev-mode
  // built-in editing reuses this same path and was previously bailing here
  // because of a 'custom'-only equality check.
  const source = _selectedSkill?.source || 'custom';

  // Refresh the skill list cache (in case name/description in SKILL.md changed)
  _skillsCache = null;
  await loadSkills();

  // Refresh the tree cache so subsequent expansion sees the latest files
  const treeKey = `${source}:${sid}`;
  _skillTreeCache.delete(treeKey);

  // Bail if user navigated away while we were awaiting above.
  if (!_selectedSkill || _selectedSkill.id !== sid || _selectedSkill.source !== source) return;

  // Re-render the whole detail page via selectSkillFile so the header
  // (name) and the doc sections (description / external deps /
  // dependent skills / ...) pick up SKILL.md frontmatter changes the
  // LLM just made — without this, the description chip stayed on the
  // pre-edit value until the user clicked "done". selectSkillFile
  // also re-reads the body, so we
  // don't need a separate body refetch here.
  const filepath = _selectedSkill.filepath || 'SKILL.md';
  await selectSkillFile(source, sid, filepath, null);

  // selectSkillFile clears tree active state. If the source panel is
  // expanded, refresh it in case files were added/removed (e.g. the LLM
  // wrote a new script) and re-mark the active file.
  const sourceToggle = document.getElementById('skills-source-toggle');
  const sourcePanel = document.getElementById('skills-source-panel');
  const sourceTreeEl = document.getElementById('skills-source-tree');
  const expanded = sourceToggle?.getAttribute('aria-expanded') === 'true';
  if (expanded && sourcePanel && sourceTreeEl) {
    await expandSkillTree(source, sid, sourceTreeEl);
  }
  _markActiveSkillFileInTree(filepath);
}

// ─── Custom skill CRUD ───

let _skillModalBusy = false;

function _setSkillModalBusy(busy) {
  _skillModalBusy = !!busy;
  const modal = document.getElementById('skill-modal');
  if (modal) modal.setAttribute('aria-busy', _skillModalBusy ? 'true' : 'false');
  const ids = [
    'skill-save-btn',
    'skill-dir-pick-btn',
    'skill-url-input',
    'skill-name',
    'skill-description',
  ];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) el.disabled = _skillModalBusy;
  }
  document.querySelectorAll('#skill-modal .modal-actions .btn, #skill-modal .skill-modal-tab')
    .forEach((el) => { el.disabled = _skillModalBusy; });
}

function _waitForSkillModalBusyPaint() {
  return new Promise((resolve) => {
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (cb) => setTimeout(cb, 0);
    raf(() => resolve());
  });
}

function _switchSkillTab(tab) {
  if (_skillModalBusy) return;
  const tabs = document.querySelectorAll('.skill-modal-tab');
  tabs.forEach((el) => el.classList.toggle('is-active', el.dataset.skillTab === tab));
  const panels = document.querySelectorAll('.skill-modal-panel');
  panels.forEach((el) => el.classList.toggle('is-active', el.dataset.skillPanel === tab));
  // Clear error msg when switching tabs
  const msgEl = document.getElementById('skill-form-msg');
  if (msgEl) { msgEl.textContent = ''; msgEl.className = 'form-msg'; }
  // Focus primary input of the new tab
  setTimeout(() => {
    const focusId = tab === 'url' ? 'skill-url-input'
                  : tab === 'dir' ? 'skill-dir-pick-btn'
                  : 'skill-name';
    const el = document.getElementById(focusId);
    if (el) el.focus();
  }, 30);
}
/**
 * Drop the cached skill list and reload it from main.
 *
 * Skills carry a derived `security.verdict` that only main can resolve (receipt +
 * waiver + trust partition). After a security action — a manual waiver, a revoke,
 * a recheck from the settings page — the cards must re-read that verdict instead
 * of keeping the one fetched before the action. Without this, a granted waiver
 * left the card reading "未通过安检 / 使用 禁用" until the user happened to hit
 * 「重新检查」, which reads as "the waiver failed".
 */
window.cogseedRefreshSkills = async function cogseedRefreshSkills() {
  _skillsCache = null;
  await loadSkills(true);
  const picker = document.querySelector('.skill-picker-list');
  if (picker) picker.innerHTML = '';
};

window._switchSkillTab = _switchSkillTab;

async function openSkillModal(editId) {
  const modal = document.getElementById('skill-modal');
  const title = document.getElementById('skill-modal-title');
  const editIdInput = document.getElementById('skill-edit-id');
  const msgEl = document.getElementById('skill-form-msg');
  const saveBtn = document.getElementById('skill-save-btn');
  const tabBar = document.getElementById('skill-modal-tabs');
  _setSkillModalBusy(false);
  msgEl.textContent = '';
  msgEl.className = 'form-msg';

  // Reset all inputs across all panels
  for (const id of [
    'skill-name', 'skill-description',
    'skill-url-input',
    'skill-dir-path',
  ]) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  const sel = document.getElementById('skill-dir-selected');
  if (sel) sel.textContent = t('skill_modal.dir_none');

  if (editId) {
    title.textContent = t('skills.modal_edit_title');
    saveBtn.textContent = t('common.confirm');
    editIdInput.value = editId;
    if (tabBar) tabBar.style.display = 'none'; // edit mode: no tabs, manual only
    _switchSkillTab('manual');
    const cached = _skillsCache?.find(s => s.id === editId && s.source === 'custom');
    if (cached) {
      document.getElementById('skill-name').value = cached.name || '';
      // Edit modal keeps a single description field for now (UX kept simple);
      // form input is merely a seed — the full bilingual pair is authored
      // through the inline edit-chat. Show whichever locale matches the
      // active UI language with cross-fallback.
      document.getElementById('skill-description').value = pickDesc(cached, getLang()) || '';
    }
  } else {
    title.textContent = t('skills.modal_new_title');
    saveBtn.textContent = t('common.confirm');
    editIdInput.value = '';
    if (tabBar) tabBar.style.display = '';
    _switchSkillTab('manual');
  }

  // Wire tab buttons (idempotent — checks a flag)
  if (tabBar && !tabBar.dataset.wired) {
    tabBar.querySelectorAll('.skill-modal-tab').forEach((btn) => {
      btn.addEventListener('click', () => _switchSkillTab(btn.dataset.skillTab));
    });
    tabBar.dataset.wired = '1';
  }

  modal.classList.add('open');
  if (typeof window.bindNameLimitControl === 'function') {
    window.bindNameLimitControl(document.getElementById('skill-name'));
  }
}
window.openSkillModal = openSkillModal;

function closeSkillModal() {
  _createAsCognition = false;
  document.getElementById('skill-modal').classList.remove('open');
}
window.closeSkillModal = closeSkillModal;

/** 认知技能「新建认知技能」：复用同一个技能创建弹窗，成功后补写归属标记。 */
window.openSkillModalForCognition = function openSkillModalForCognition() {
  _createAsCognition = true;
  void openSkillModal();
};

/** 从认知技能页跳到技能库并打开同一个技能包的详情（正文/版本仍在技能库管理）。 */
window.openSkillLibraryById = async function openSkillLibraryById(skillId) {
  if (!skillId) return false;
  if (typeof setView === 'function') setView('skills');
  try {
    if (!_skillsCache) await loadSkills(false);
    await _showSkillsDetailView('custom', String(skillId), { expandSource: false });
  } catch (_) { /* 技能库列表仍可见，详情打开失败不阻断导航 */ }
  return true;
};

async function pickSkillImportDir() {
  const msgEl = document.getElementById('skill-form-msg');
  msgEl.textContent = '';
  try {
    const res = await apiFetch('/api/skills/pick-import-dir', { method: 'POST' });
    const data = await res.json();
    if (!data.ok) {
      msgEl.textContent = data.error || t('skill_modal.dir_pick_failed');
      msgEl.className = 'form-msg err';
      return;
    }
    if (data.cancelled) return;
    const p = String(data.path || '');
    document.getElementById('skill-dir-path').value = p;
    document.getElementById('skill-dir-selected').textContent = p;
  } catch (_) {
    msgEl.textContent = t('skills.network_error_plain');
    msgEl.className = 'form-msg err';
  }
}
window.pickSkillImportDir = pickSkillImportDir;

function _skillCreateNow() {
  if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function _skillCreateDuration(startedAt) {
  return Math.max(0, Math.round(_skillCreateNow() - Number(startedAt || 0)));
}

function _skillCreatePayload(creationMethod, data) {
  return Object.assign({ creation_method: creationMethod }, data || {});
}

function _skillCreateTrackClick(creationMethod, data) {
  try {
    const monitor = (typeof window !== 'undefined') ? window.Monitor : null;
    if (monitor && typeof monitor.click === 'function') {
      monitor.click('skill_create_submit', _skillCreatePayload(creationMethod, data));
    }
  } catch (_) {}
}

function _skillCreateTrackResult(tracking, result, data) {
  try {
    const monitor = (typeof window !== 'undefined') ? window.Monitor : null;
    if (monitor && typeof monitor.event === 'function') {
      monitor.event('skill_create_result', _skillCreatePayload(tracking.creationMethod, Object.assign({
        result,
        duration_ms: _skillCreateDuration(tracking.startedAt),
      }, data || {})));
    }
  } catch (_) {}
}

function _skillCreateTrackError(tracking, data) {
  try {
    const monitor = (typeof window !== 'undefined') ? window.Monitor : null;
    if (monitor && typeof monitor.error === 'function') {
      monitor.error('skill_create', _skillCreatePayload(tracking.creationMethod, data || {}));
    }
  } catch (_) {}
}

function _skillCreateTracking(creationMethod, clickData) {
  const tracking = {
    creationMethod,
    startedAt: _skillCreateNow(),
  };
  _skillCreateTrackClick(creationMethod, clickData);
  return tracking;
}

function _skillCreateIdFromResponse(data) {
  return data?.skill?.id || data?.skills?.[0]?.id || '';
}

function _skillCreateCountFromResponse(data) {
  if (Array.isArray(data?.skills)) return data.skills.length;
  return data?.skill ? 1 : 0;
}

function _skillCreateResourceFromResponse(data, fallbackName = '') {
  const skill = data?.skill || data?.skills?.[0] || {};
  const id = String(skill.id || '').trim().slice(0, 128);
  const name = String(skill.name || fallbackName || id).replace(/\s+/g, ' ').trim().slice(0, 128);
  return {
    resource_kind: 'skill',
    resource_id: id,
    resource_name: name,
  };
}

async function saveSkill() {
  if (_skillModalBusy) return;
  const editId = document.getElementById('skill-edit-id').value;
  const msgEl = document.getElementById('skill-form-msg');

  // Edit mode: always manual path.
  if (editId) {
    return _saveSkillManual({ editId, msgEl });
  }

  const activeTab = document.querySelector('.skill-modal-tab.is-active')?.dataset.skillTab || 'manual';
  if (activeTab === 'url') return _saveSkillFromUrl({ msgEl });
  if (activeTab === 'dir') return _saveSkillFromDir({ msgEl });
  return _saveSkillManual({ editId: '', msgEl });
}
window.saveSkill = saveSkill;

async function _saveSkillManual({ editId, msgEl }) {
  const rawName = document.getElementById('skill-name').value;
  const name = rawName.trim();
  const description = document.getElementById('skill-description').value.trim();
  if (!name) {
    msgEl.textContent = t('skills.input_name_needed');
    msgEl.className = 'form-msg err';
    document.getElementById('skill-name').focus();
    return;
  }
  if (!_isValidSkillNameCharset(rawName)) {
    msgEl.textContent = t('skills.name_invalid');
    msgEl.className = 'form-msg err';
    document.getElementById('skill-name').focus();
    return;
  }
  if (!description) {
    msgEl.textContent = t('skills.input_desc_needed');
    msgEl.className = 'form-msg err';
    document.getElementById('skill-description').focus();
    return;
  }
  const tracking = editId ? null : _skillCreateTracking('manual', { category: 'general' });
  try {
    // Create: stamp the marketplace default since the modal has no category picker.
    // Edit: omit category so the on-disk frontmatter value is preserved (LLM-authored
    // edits via `skill-creator` are the only source of category mutation).
    const body = editId ? { name, description } : { name, description, category: 'general' };
    const res = editId
      ? await apiFetch(`/api/skills/${editId}/update`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      : await apiFetch('/api/skills/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
    const data = await res.json();
    if (!data.ok) {
      msgEl.textContent = data.error || t('skills.save_failed');
      msgEl.className = 'form-msg err';
      if (tracking) {
        _skillCreateTrackResult(tracking, 'failure', {
          category: 'general',
          error_code: data.code || '',
        });
        _skillCreateTrackError(tracking, {
          category: 'general',
          error_type: 'api',
          error_code: data.code || '',
          error_message: data.error || 'unknown',
        });
      }
      return;
    }
    if (tracking) {
      _skillCreateTrackResult(tracking, 'success', {
        skill_id: _skillCreateIdFromResponse(data),
        ..._skillCreateResourceFromResponse(data, name),
        skill_count: _skillCreateCountFromResponse(data),
        category: 'general',
      });
    }
    await _afterSkillCreated(data.skill?.id || editId, !editId, null);
  } catch (e) {
    msgEl.textContent = t('skills.network_error_plain');
    msgEl.className = 'form-msg err';
    if (tracking) {
      _skillCreateTrackResult(tracking, 'failure', { category: 'general' });
      _skillCreateTrackError(tracking, {
        category: 'general',
        error_type: 'network',
        error_message: e && e.message ? e.message : String(e),
      });
    }
  }
}

async function _saveSkillFromUrl({ msgEl }) {
  const url = document.getElementById('skill-url-input').value.trim();
  if (!/^https?:\/\//i.test(url)) {
    msgEl.textContent = t('skill_modal.err_url_invalid');
    msgEl.className = 'form-msg err';
    document.getElementById('skill-url-input').focus();
    return;
  }
  const tracking = _skillCreateTracking('url');
  try {
    msgEl.textContent = t('skills.saving');
    msgEl.className = 'form-msg';
    _setSkillModalBusy(true);
    await _waitForSkillModalBusyPaint();
    const res = await apiFetch('/api/skills/create-from-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: null, description: null, url }),
    });
    const data = await res.json();
    if (!data.ok) {
      msgEl.textContent = data.error || t('skills.save_failed');
      msgEl.className = 'form-msg err';
      _setSkillModalBusy(false);
      _skillCreateTrackResult(tracking, 'failure', {
        error_code: data.code || '',
      });
      _skillCreateTrackError(tracking, {
        error_type: 'api',
        error_code: data.code || '',
        error_message: data.error || 'unknown',
      });
      return;
    }
    const createdId = _skillCreateIdFromResponse(data);
    const autoSeed = _skillImportAutoSeedFromResponse(data);
    // URL imports start as empty placeholders. If the user backs out before
    // the edit chat authors real content, offer to discard that placeholder.
    _importDraftId = data.skill?.id && _skillAutoSeedHasModelText(autoSeed) ? data.skill.id : null;
    _skillCreateTrackResult(tracking, 'success', {
      skill_id: createdId,
      ..._skillCreateResourceFromResponse(data),
      skill_count: _skillCreateCountFromResponse(data),
    });
    await _afterSkillCreated(createdId, true, autoSeed);
  } catch (e) {
    msgEl.textContent = t('skills.network_error_plain');
    msgEl.className = 'form-msg err';
    _skillCreateTrackResult(tracking, 'failure');
    _skillCreateTrackError(tracking, {
      error_type: 'network',
      error_message: e && e.message ? e.message : String(e),
    });
  } finally {
    _setSkillModalBusy(false);
  }
}

async function _saveSkillFromDir({ msgEl }) {
  const srcDir = document.getElementById('skill-dir-path').value.trim();
  if (!srcDir) {
    msgEl.textContent = t('skill_modal.err_dir_missing');
    msgEl.className = 'form-msg err';
    return;
  }
  return _saveSkillFromDirWithQuality({
    msgEl,
    srcDir,
    force: false,
    tracking: _skillCreateTracking('dir', { forced: false }),
  });
}

function _qualityImportRejectedTitle(name) {
  const tmpl = t('quality.import_rejected_title');
  const fallback = `Import rejected by quality validator: ${name}`;
  return tmpl === 'quality.import_rejected_title'
    ? fallback
    : tmpl.replace('{name}', name);
}

async function _saveSkillFromDirWithQuality({ msgEl, srcDir, force, tracking }) {
  tracking = tracking || _skillCreateTracking('dir', { forced: !!force });
  try {
    msgEl.textContent = t('skills.saving');
    msgEl.className = 'form-msg';
    _setSkillModalBusy(true);
    await _waitForSkillModalBusyPaint();
    const res = await apiFetch('/api/skills/create-from-dir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: null, description: null, srcDir, ...(force ? { force: true } : {}) }),
    });
    const data = await res.json();
    if (!data.ok) {
      _setSkillModalBusy(false);
      if (data.report && typeof window.showImportCheckResult === 'function') {
        const titleName = data.skillId || srcDir.split(/[\\/]/).filter(Boolean).pop() || srcDir;
        // W5: 统一弹窗——拒绝时用"已拦截/不可用"状态，发现列表来自质量报告，
        // 无强制安装动作（EXTREME 不可覆盖，与主进程一致）。
        const findings = (data.report.violations || []).map((v) => ({
          level: v && v.level ? v.level : 'LOW',
          text: (typeof window.importCheckFindingText === 'function'
            ? window.importCheckFindingText(v.rule)
            : '') || (v && v.suggested_fix) || (v && v.rule) || '',
          loc: (v && v.field) || '',
        }));
        await window.showImportCheckResult({
          skillName: titleName,
          source: 'folder',
          state: data.securityUnavailable ? 'unavailable' : 'blocked',
          ...(data.securityScan && typeof data.securityScan.score === 'number'
            ? { score: data.securityScan.score } : {}),
          surface: _importCheckSurface(data.securityScan),
          findings,
        });
        _skillCreateTrackResult(tracking, 'blocked', {
          forced: false,
          error_code: data.code || 'quality_validation',
        });
        _skillCreateTrackError(tracking, {
          forced: false,
          error_type: 'validation',
          error_code: data.code || 'quality_validation',
          error_message: data.error || 'quality validation failed',
        });
        msgEl.textContent = data.error || t('skills.save_failed');
        msgEl.className = 'form-msg err';
        return;
      }
      msgEl.textContent = data.error || t('skills.save_failed');
      msgEl.className = 'form-msg err';
      _skillCreateTrackResult(tracking, 'failure', {
        forced: !!force,
        error_code: data.code || '',
      });
      _skillCreateTrackError(tracking, {
        forced: !!force,
        error_type: data.report ? 'validation' : 'api',
        error_code: data.code || '',
        error_message: data.error || 'unknown',
      });
      return;
    }
    const createdId = _skillCreateIdFromResponse(data);
    _skillCreateTrackResult(tracking, 'success', {
      skill_id: createdId,
      ..._skillCreateResourceFromResponse(data),
      skill_count: _skillCreateCountFromResponse(data),
      forced: !!force,
    });
    // W5: 统一弹窗——通过/有提示/不可用三态；删除则不再进入详情页。
    const importAction = await _showImportCheckModal({
      skillName: createdId,
      source: 'folder',
      skillId: createdId,
      scan: data.securityPass || data.securityScan || null,
      unavailable: !!data.securityUnavailable,
    });
    if (importAction !== 'delete') {
      await _afterSkillCreated(createdId, true, _skillImportAutoSeedFromResponse(data));
    }
  } catch (e) {
    msgEl.textContent = t('skills.network_error_plain');
    msgEl.className = 'form-msg err';
    _skillCreateTrackResult(tracking, 'failure', { forced: !!force });
    _skillCreateTrackError(tracking, {
      forced: !!force,
      error_type: 'network',
      error_message: e && e.message ? e.message : String(e),
    });
  } finally {
    _setSkillModalBusy(false);
  }
}

// Shared "after create" tail: close modal, refresh list, jump to edit view.
// `autoSeed` — optional first message descriptor for the skill edit chat.
//              Pass null to let toggleSkillEditMode use its default seed
//              ("help me refine this skill"). Pass false to skip entering
//              edit chat. Ignored in edit mode (isNew=false).
async function _afterSkillCreated(sid, isNew, autoSeed) {
  const markCognition = isNew && _createAsCognition;
  _createAsCognition = false;
  closeSkillModal();
  if (markCognition && sid) {
    try {
      const response = await window.cogseed.invoke('cognition.skills.mark', { skillId: sid, source: 'manual' });
      if (!response || response.ok !== true) throw new Error('cognition marker failed');
      if (typeof uiToast === 'function') uiToast(t('skills.cognition_asset_added'), { variant: 'success' });
    } catch (_) {
      if (typeof uiToast === 'function') uiToast(t('skills.cognition_asset_add_failed'), { variant: 'warning' });
    }
  }
  _skillsCache = null;
  await loadSkills();
  if (!sid) return;
  setView('skills');
  // Jump straight into detail view for the new skill (skipping the grid
  // landing) so the user can see what they just created and start editing.
  // This must finish before entering edit chat: selectSkillFile() owns the
  // detail/chat visibility state, so racing it against toggleSkillEditMode()
  // can leave imports on the readonly detail page.
  await _showSkillsDetailView('custom', sid, { expandSource: false });
  if (isNew) {
    if (!_selectedSkill || _selectedSkill.source !== 'custom' || _selectedSkill.id !== sid) {
      _selectedSkill = { source: 'custom', id: sid, filepath: 'SKILL.md' };
    }
    if (autoSeed === false) return;
    await toggleSkillEditMode({ autoSeed: autoSeed || true });
    Promise.resolve().then(() => {
      if (_selectedSkill?.source === 'custom' && _selectedSkill?.id === sid) {
        return _ensureSkillsSourceExpanded();
      }
    }).catch(() => {});
  }
}

// ─── 导入检查结果弹窗（W5：文件夹 / URL 统一）───────────────────────────
async function _importCheckQualityFindings(skillId) {
  if (typeof readQualityReport !== 'function') return [];
  try {
    const report = await readQualityReport('skill', skillId);
    const violations = Array.isArray(report?.violations) ? report.violations : [];
    return violations.map((v) => ({
      level: v && v.level ? v.level : 'LOW',
      text: (typeof window.importCheckFindingText === 'function'
        ? window.importCheckFindingText(v.rule)
        : '') || (v && v.suggested_fix) || (v && v.rule) || '',
      loc: (v && v.field) || '',
    }));
  } catch (_) { return []; }
}

function _importCheckSurface(scan) {
  const s = scan && scan.attackSurface;
  if (!s) return null;
  return {
    egressPoints: s.egressPoints ?? 0,
    dynamicExecPoints: s.dynamicExecPoints ?? 0,
    persistencePoints: s.persistencePoints ?? 0,
  };
}

function _importCheckStateFrom(scan, unavailable) {
  if (unavailable) return 'unavailable';
  const o = scan && scan.outcome;
  if (o === 'restricted') return 'risk';
  if (o === 'blocked') return 'blocked';
  if (o === 'pass') return 'pass';
  return 'unavailable';
}

/**
 * 展示统一的导入检查弹窗并处理动作。
 * 返回最终动作（'done'/'keep'/'draft'/'view'/'close'/'delete'）；recheck 在内部
 * 循环（重跑准入并原地更新），export 在内部下载脱敏 JSON 后保持弹窗打开。
 */
async function _showImportCheckModal({ skillName, source, skillId, scan, unavailable }) {
  if (typeof window.showImportCheckResult !== 'function') return 'close';
  const findings = await _importCheckQualityFindings(skillId);
  // 声明预检并入统一弹窗（low 级发现行），编辑会话的 Done 预检随后跳过一次。
  try {
    const precheck = await window.cogseed.invoke('skills.checkDeclaration', { id: skillId });
    for (const line of _declarationCheckLines(precheck?.declarationCheck)) {
      findings.push({ level: 'LOW', text: line.replace(/^•\s*/, ''), loc: 'DECL' });
    }
  } catch (_) { /* advisory only */ }
  _importCheckPopupShownFor = skillId;
  for (;;) {
    const action = await window.showImportCheckResult({
      skillName,
      source,
      state: _importCheckStateFrom(scan, unavailable),
      ...(scan && typeof scan.score === 'number' ? { score: scan.score } : {}),
      surface: _importCheckSurface(scan),
      findings,
    });
    if (action === 'recheck') {
      try {
        const r = await window.cogseed.invoke('skills.admit', { skillId });
        const a = r && r.admission;
        scan = a && a.scan ? a.scan : scan;
        unavailable = !a || a.outcome === 'unknown';
      } catch (_) { unavailable = true; }
      continue;
    }
    if (action === 'delete') {
      try {
        await apiFetch(`/api/skills/${encodeURIComponent(skillId)}`, { method: 'DELETE' });
      } catch (_) { /* best effort */ }
      _skillsCache = null;
      await loadSkills();
      return 'delete';
    }
    if (action === 'export') {
      const blob = new Blob([JSON.stringify({
        skillName, source,
        outcome: scan && scan.outcome,
        score: scan && scan.score,
        attackSurface: scan && scan.attackSurface,
        findings,
      }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `import-check-${String(skillName || 'skill').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      continue;
    }
    return action;
  }
}

async function _showUrlImportCheckResult(skillId) {
  try {
    const r = await window.cogseed.invoke('skills.admit', { skillId });
    const a = r && r.admission;
    await _showImportCheckModal({
      skillName: skillId, source: 'url', skillId,
      scan: a && a.scan, unavailable: !a || a.outcome === 'unknown',
    });
  } catch (_) {
    await _showImportCheckModal({ skillName: skillId, source: 'url', skillId, scan: null, unavailable: true });
  }
}

async function _afterImportedSkill(data) {
  closeSkillModal();
  _skillsCache = null;
  await loadSkills();
  setView('skills');

  const skills = Array.isArray(data?.skills) ? data.skills : (data?.skill ? [data.skill] : []);
  const ids = skills.map((s) => String(s?.id || '')).filter(Boolean);
  const names = skills.map((s) => String(s?.name || s?.id || '')).filter(Boolean).join('、');

  const warnings = [];
  if (typeof readQualityReport === 'function') {
    for (const id of ids) {
      try {
        const report = await readQualityReport('skill', id);
        const violations = Array.isArray(report?.violations) ? report.violations : [];
        for (const v of violations) {
          if (!v) continue;
          warnings.push(`• ${String(v.rule || '')}${v.field ? ` · ${String(v.field)}` : ''}`);
        }
      } catch (_) { /* report is best-effort */ }
    }
  }

  const declarationWarnings = ids.flatMap((id) => {
    const cached = (_skillsCache || []).find((s) => String(s?.id || '') === id);
    return _declarationCheckLines(cached?.security?.declarationCheck);
  });

  const seen = new Set();
  const uniqueWarnings = warnings
    .filter((w) => {
      if (seen.has(w)) return false;
      seen.add(w);
      return true;
    })
    .slice(0, 8);
  const seenDeclaration = new Set();
  const uniqueDeclarationWarnings = declarationWarnings
    .filter((w) => {
      if (seenDeclaration.has(w)) return false;
      seenDeclaration.add(w);
      return true;
    })
    .slice(0, 8);

  const lines = [t('skills.import_review_body', { count: ids.length })];
  if (names) lines.push(`\n${names}`);
  // W5: surface the deep-scan verdict the import already produced. The copy
  // existed since the security-import work but had no consumer; a restricted
  // or degraded scan is exactly the one thing the author should know before
  // keeping the import, and it stays one quiet line — never a second dialog.
  const scanOutcome = data && (data.securityPass?.outcome || data.securityScan?.outcome);
  const scanDegraded = !!(data && (data.securityPass?.rulesDegraded || data.securityScan?.rulesDegraded));
  if (scanOutcome === 'restricted') {
    lines.push(`\n${scanDegraded ? t('skills.security_import_degraded') : t('skills.security_import_restricted')}`);
  }
  if (uniqueWarnings.length) {
    lines.push(`\n${t('skills.import_review_issues')}\n${uniqueWarnings.join('\n')}`);
  }
  if (uniqueDeclarationWarnings.length) {
    lines.push(`\n${t('skills.import_review_declaration_issues')}\n${uniqueDeclarationWarnings.join('\n')}`);
  }
  if (!uniqueWarnings.length && !uniqueDeclarationWarnings.length) {
    lines.push(`\n${t('skills.import_review_no_issues')}`);
  }

  const choice = typeof uiChoice === 'function'
    ? await uiChoice({
      title: t('skills.import_review_title'),
      message: lines.join('\n'),
      choices: [
        { id: 'keep', label: t('skills.import_review_keep'), style: 'primary' },
        { id: 'discard', label: t('skills.import_review_discard'), style: 'danger' },
      ],
    })
    : 'keep';

  if (choice !== 'discard') return;

  await Promise.allSettled(ids.map((id) => apiFetch(`/api/skills/${id}`, { method: 'DELETE' })));
  _skillsCache = null;
  await loadSkills();
}

function editSelectedSkill() {
  if (!_selectedSkill || _selectedSkill.source !== 'custom') return;
  // Custom skills are edited via the inline AI chat (already visible on the right)
  const input = document.getElementById('skills-chat-input');
  if (input) {
    input.focus();
    // Scroll chat into view if needed
    input.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }
}

async function deleteSelectedSkill() {
  if (!_selectedSkill) return;
  const src = _selectedSkill.source;
  if (src !== 'custom' && !(_isSkillPlatformSource(src) && false)) return;
  const sid = _selectedSkill.id;
  const cached = _skillsCache?.find(s => s.id === sid && s.source === src);
  if (!(await uiConfirm(t('skills.delete_confirm', { name: cached?.name || sid })))) return;
  try {
    const result = _isSkillPlatformSource(src)
      ? await window.cogseed.invoke('skills.builtin.delete', { id: sid })
      : await (await apiFetch(`/api/skills/${sid}`, { method: 'DELETE' })).json();
    if (!result.ok) {
      await uiAlert(t('skills.delete_failed_with', { reason: result.error || '' }));
      return;
    }
    _selectedSkill = null;
    _skillsCache = null;
    _skillTreeCache.clear();
    await loadSkills();
    // Snap back to grid view (detail panel is for whole skills, the one
    // we just deleted no longer exists).
    _showSkillsGridView();
  } catch (e) {
    await uiAlert(t('skills.delete_failed_with', { reason: e.message || e }));
  }
}

/**
 * Per-skill enable / disable button in the detail header.
 * Clone-replace the node each render to drop any prior click handler
 * bound to a stale skill id. The button label flips between "enable"
 * and "disable" (whichever the click would do).
 */
function _renderSkillEnabledButton(skill) {
  const oldBtn = document.getElementById('skill-enabled-btn');
  if (!oldBtn) return;
  const enabled = skill.enabled !== false;
  const btn = oldBtn.cloneNode(true);
  oldBtn.parentNode.replaceChild(btn, oldBtn);
  btn.textContent = enabled ? t('component.disable') : t('component.enable');
  btn.title = enabled ? t('component.toggle_disable_hint') : t('component.toggle_enable_hint');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { await _flipSkillEnabled(skill.id, !enabled); }
    finally { btn.disabled = false; }
  });
}

// Read-only bridge for the Hub contribution page composition. It exposes only
// the minimum identity needed to choose a local custom Skill for a new version.
window.getCustomContributionSkills = () => (_skillsCache || [])
  .filter((skill) => !skill.ownerAgent && skill.category !== 'external'
    && _skillSource(skill?.source) === 'custom' && /^[A-Za-z0-9_-]+$/.test(String(skill.id || '')))
  .map((skill) => ({ id: skill.id, name: skill.name || skill.id }));
