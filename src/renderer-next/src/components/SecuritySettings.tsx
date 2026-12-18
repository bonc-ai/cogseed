import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listSkills, type Skill } from '../api/connections';
import {
  securitySettings,
  type SecurityAcceptance,
  type SecurityCompositionReport,
  type SecurityEvidence,
  type SecurityGuardrailStatus,
  type SecurityTrustReceipt,
} from '../api/desktopSettings';
import { ContactsDialog } from './ContactsDialog';
import { SettingsLoadState, SettingsSection, type SettingsTranslate } from './DesktopSettingsControls';
import { receiptCounts, receiptVerdictKey, receiptVerdictLabelKey } from '../securityView';

type T = SettingsTranslate;
type SecurityFilter = 'all' | 'pass' | 'risk' | 'declaration' | 'blocked' | 'waived' | 'unchecked';
type Notice = { text: string; kind: 'info' | 'error' };

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
const SEV_ORDER: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

function sevTone(severity: string): string {
  if (severity === 'critical' || severity === 'high') return 'critical';
  if (severity === 'medium') return 'attention';
  return 'neutral';
}

function capabilityTone(status: string): string {
  if (status === 'implemented') return 'success';
  if (status === 'partial' || status === 'degraded') return 'attention';
  return 'neutral';
}

function capabilityStatusKey(status: string): string {
  if (status === 'implemented') return 'settings.security.cap_status_on';
  if (status === 'partial') return 'settings.security.cap_status_partial';
  if (status === 'needs_tool') return 'settings.security.cap_status_needs_tool';
  if (status === 'degraded') return 'settings.security.cap_status_degraded';
  return 'settings.security.cap_status_off';
}

function formatWhen(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString();
}

function formatBytes(value: unknown): string {
  const n = Number(value) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function ruleTitle(t: T, ruleId: string, category?: string): string {
  const key = `settings.security.rule_${ruleId}`;
  const label = t(key);
  if (label !== key) return label;
  const catKey = `settings.security.cat_${category || 'other'}`;
  const cat = t(catKey, category || 'other');
  return t('settings.security.rule_generic', '与「{category}」有关的一条提示', { category: cat });
}

function categoryLabel(t: T, category: string | undefined): string {
  const key = `settings.security.cat_${category || 'other'}`;
  return t(key, category || 'other');
}

function formatFindingLocation(t: T, file: string | undefined, line: number | null | undefined): string {
  const raw = String(file || '').trim();
  if (raw === '(skill)') return t('settings.security.location_skill', '技能声明');
  if (raw === '(tooling)') return t('settings.security.location_tooling', '工具文件');
  const cleaned = raw.replace(/\s*\([^)]*\)/g, '').trim();
  const embedded = /^(.+?):(\d+)(?::\d+)*$/.exec(cleaned);
  if (embedded) return `${embedded[1]} ${t('settings.security.location_line', '第 {n} 行', { n: embedded[2] })}`;
  if (line) return `${cleaned || raw} ${t('settings.security.location_line', '第 {n} 行', { n: line })}`;
  return cleaned || raw;
}

function isScannableSkill(skill: Skill): boolean {
  return Boolean(skill && skill.id
    && (skill.source === 'marketplace' || skill.source === 'custom')
    && skill.category !== 'external');
}

function skillName(skills: readonly Skill[], skillId: string): string {
  const hit = skills.find((skill) => skill && skill.id === skillId);
  return hit?.name || skillId;
}

interface LoadedData {
  status: SecurityGuardrailStatus | null;
  receipts: SecurityTrustReceipt[];
  skills: Skill[];
  statusFailed: boolean;
  receiptsFailed: boolean;
  skillsFailed: boolean;
  updatedAt: number;
}

export function BotSettingsSecurity({ t, initialSkillId }: { t: T; initialSkillId?: string }) {
  const [data, setData] = useState<LoadedData>({
    status: null, receipts: [], skills: [],
    statusFailed: false, receiptsFailed: false, skillsFailed: false, updatedAt: 0,
  });
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [filter, setFilter] = useState<SecurityFilter>('all');
  const [expanded, setExpanded] = useState(false);
  const [checking, setChecking] = useState<Record<string, true>>({});
  const [detailSkillId, setDetailSkillId] = useState<string | undefined>(initialSkillId);
  const [composition, setComposition] = useState<SecurityCompositionReport | null>(null);
  const [compositionLoading, setCompositionLoading] = useState(false);
  const [compositionError, setCompositionError] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const checkRef = useRef<Record<string, true>>({});
  const request = useRef(0);
  const mounted = useRef(true);
  const dataRef = useRef(data);
  useEffect(() => { dataRef.current = data; }, [data]);
  useEffect(() => () => { mounted.current = false; request.current += 1; }, []);

  const load = useCallback(async (manual = false): Promise<LoadedData | null> => {
    const id = ++request.current;
    if (manual) setRefreshing(true);
    else setLoading(true);
    const [statusRes, receiptsRes, skillsRes] = await Promise.allSettled([
      securitySettings.status(), securitySettings.receipts(), listSkills(),
    ]);
    if (!mounted.current || id !== request.current) return null;
    const previous = dataRef.current;
    const next: LoadedData = {
      status: statusRes.status === 'fulfilled' ? statusRes.value : previous.status,
      receipts: receiptsRes.status === 'fulfilled' ? receiptsRes.value : previous.receipts,
      skills: skillsRes.status === 'fulfilled' ? skillsRes.value : previous.skills,
      statusFailed: statusRes.status === 'rejected',
      receiptsFailed: receiptsRes.status === 'rejected',
      skillsFailed: skillsRes.status === 'rejected',
      updatedAt: statusRes.status === 'fulfilled' && receiptsRes.status === 'fulfilled'
        ? Date.now() : previous.updatedAt,
    };
    dataRef.current = next;
    setData(next);
    setLoaded(true);
    setLoading(false);
    setRefreshing(false);
    if (manual) {
      const failed = statusRes.status === 'rejected' || receiptsRes.status === 'rejected';
      setNotice({
        text: t(failed ? 'settings.security.status_load_failed_live' : 'settings.security.status_loaded',
          failed ? '安全状态读取失败' : '安全状态已更新'),
        kind: failed ? 'error' : 'info',
      });
    }
    return next;
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  // Any account/plugin state change may have replaced the installed skill set.
  useEffect(() => {
    const cogseed = window.cogseed as (typeof window.cogseed & {
      onPushEvent?: (channel: string, callback: () => void) => (() => void) | void;
    }) | undefined;
    const cleanups = [
      cogseed?.onPushEvent?.('hub-account:state-changed', () => { void load(); }),
    ].filter((value): value is () => void => typeof value === 'function');
    return () => { for (const cleanup of cleanups) cleanup(); };
  }, [load]);

  const counts = useMemo(() => receiptCounts(data.receipts), [data.receipts]);
  const scannable = useMemo(() => data.skills.filter(isScannableSkill), [data.skills]);
  const seenIds = useMemo(() => new Set(data.receipts.map((receipt) => receipt.skillId)), [data.receipts]);
  const uncheckedSkills = useMemo(
    () => scannable.filter((skill) => !seenIds.has(skill.id)), [scannable, seenIds]);

  const heroKind = useMemo(() => {
    const st = data.status;
    if (!st) return 'error';
    if (counts.blocked > 0) return 'blocked';
    const faulty = (st.scanner !== 'present' && st.scanner !== 'absent_by_build')
      || st.scannerIntegrity === 'tampered' || st.declarationIntegrity === 'tampered';
    if (faulty) return 'alert';
    if (data.receiptsFailed) return 'unreadable';
    if (st.scanner !== 'present' || st.scannerIntegrity !== 'verified'
      || (st.declarationIntegrity && st.declarationIntegrity !== 'verified')
      || (st.capabilities || []).some((cap) => cap.status === 'degraded')) return 'warn';
    if (counts.waived > 0) return 'waived';
    if (counts.risk > 0) return 'warn';
    return 'ok';
  }, [counts, data.receiptsFailed, data.status]);

  const heroTitleKey = heroKind === 'ok' ? 'settings.security.hero_ok'
    : heroKind === 'warn' ? 'settings.security.hero_attention'
      : heroKind === 'unreadable' ? 'settings.security.hero_receipts_failed'
        : heroKind === 'waived' ? 'settings.security.hero_waived'
          : heroKind === 'blocked' ? 'settings.security.hero_blocked'
            : 'settings.security.hero_alert';
  const heroDescKey = heroKind === 'ok' ? 'settings.security.hero_ok_desc'
    : heroKind === 'warn' ? 'settings.security.hero_attention_desc'
      : heroKind === 'unreadable' ? 'settings.security.hero_receipts_failed_desc'
        : heroKind === 'waived' ? 'settings.security.hero_waived_desc'
          : heroKind === 'blocked' ? 'settings.security.hero_blocked_desc'
            : 'settings.security.hero_alert_desc';

  async function refresh() {
    if (refreshing) return;
    await load(true);
  }

  async function exportReceipts() {
    if (exportBusy) return;
    setExportBusy(true);
    try {
      const result = await securitySettings.saveExport({});
      if (!result.ok) {
        setNotice({ text: t('settings.security.export_failed', '导出失败'), kind: 'error' });
      } else if (!result.canceled && result.path) {
        setNotice({
          text: t('settings.security.export_saved_to', '已导出到 {path}', { path: result.path }),
          kind: 'info',
        });
      }
    } catch {
      setNotice({ text: t('settings.security.export_failed', '导出失败'), kind: 'error' });
    } finally {
      setExportBusy(false);
    }
  }

  async function recheck(skillId: string) {
    if (checkRef.current[skillId]) return;
    checkRef.current = { ...checkRef.current, [skillId]: true };
    setChecking(checkRef.current);
    setNotice({ text: t('settings.security.checking_live', '正在重新检查 {skill}', { skill: skillId }), kind: 'info' });
    try {
      const result = await securitySettings.reverify(skillId);
      const fresh = await load(false);
      const key = result.canceled ? 'settings.security.recheck_canceled'
        : result.rescanned ? 'settings.security.recheck_done_result' : 'settings.security.recheck_done_current';
      const receipt = fresh?.receipts.find((row) => row.skillId === skillId);
      const vars = {
        skill: skillId,
        verdict: receipt
          ? t(receiptVerdictLabelKey(receipt), receiptVerdictKey(receipt))
          : '',
      };
      setNotice({ text: t(key, skillId, vars), kind: result.canceled ? 'info' : 'info' });
    } catch {
      setNotice({
        text: t('settings.security.recheck_failed', '{skill} 重新检查失败', { skill: skillId }),
        kind: 'error',
      });
    } finally {
      delete checkRef.current[skillId];
      setChecking({ ...checkRef.current });
    }
  }

  async function cancelCheck(skillId: string) {
    try {
      const result = await securitySettings.cancelReverify(skillId);
      if (!result.canceled) {
        setNotice({
          text: t('settings.security.cancel_failed', '{skill} 取消失败', { skill: skillId }),
          kind: 'error',
        });
      }
    } catch {
      setNotice({
        text: t('settings.security.cancel_failed', '{skill} 取消失败', { skill: skillId }),
        kind: 'error',
      });
    }
  }

  async function runComposition() {
    if (compositionLoading) return;
    setCompositionLoading(true);
    setCompositionError(false);
    setNotice({ text: t('settings.security.composition_running', '分析中…'), kind: 'info' });
    try {
      const report = await securitySettings.composition();
      if (!mounted.current) return;
      setComposition(report);
      setNotice({ text: t('settings.security.composition_done', '组合风险分析完成'), kind: 'info' });
    } catch {
      if (!mounted.current) return;
      setCompositionError(true);
      setNotice({ text: t('settings.security.composition_failed', '组合分析未完成'), kind: 'error' });
    } finally {
      if (mounted.current) setCompositionLoading(false);
    }
  }

  if (loading && !loaded) {
    return <SettingsLoadState t={t} failed={false} reload={() => void refresh()} />;
  }
  if (!data.status) {
    return <SettingsLoadState t={t} failed={true} reload={() => void refresh()} />;
  }

  const st = data.status;
  const caps = st.capabilities || [];
  const attentionCaps = caps.filter((cap) => cap.status !== 'implemented');
  const filterItems: Array<[SecurityFilter, string, number]> = [
    ['all', 'settings.security.stat_all', scannable.length],
    ['pass', 'settings.security.stat_pass', counts.pass],
    ['risk', 'settings.security.stat_risk', counts.risk],
    ['declaration', 'settings.security.stat_declaration', counts.declaration],
    ['blocked', 'settings.security.stat_blocked', counts.blocked],
    ['waived', 'settings.security.stat_waived', counts.waived],
    ['unchecked', 'settings.security.stat_unchecked', uncheckedSkills.length],
  ];
  const receiptRows = filter === 'unchecked' ? [] : data.receipts.filter((receipt) => {
    if (filter === 'all') return true;
    const key = receiptVerdictKey(receipt);
    if (filter === 'blocked') return key === 'blocked' || key === 'paused';
    if (filter === 'risk') return key === 'risk';
    if (filter === 'declaration') return key === 'declaration';
    if (filter === 'pass') return key === 'pass';
    if (filter === 'waived') return key === 'blocked_overridden';
    return true;
  });
  const uncheckedRows = filter === 'all' || filter === 'unchecked' ? uncheckedSkills : [];
  const allRowsCount = receiptRows.length + uncheckedRows.length;
  const showAll = expanded || allRowsCount <= 10;
  const visibleReceipts = showAll ? receiptRows : receiptRows.slice(0, 10);
  const visibleUnchecked = showAll ? uncheckedRows : uncheckedRows.slice(0, 10);
  const lastScanned = data.receipts[0]?.scannedAt;

  return <>
    <SettingsSection title={t('settings.security.coverage_title', '安全扫描覆盖')}>
      <div className="security-hero" data-kind={heroKind}>
        <div className="security-hero-head">
          <div>
            <h3>{t(heroTitleKey, heroKind)}</h3>
            <p>{t(heroDescKey, '')}</p>
            {lastScanned && <p className="security-muted">{t('settings.security.last_checked_at', '最近检查：{time}', { time: formatWhen(lastScanned) })}</p>}
          </div>
        </div>
        <dl className="desktop-settings-stats security-stats">
          {([
            ['blocked', counts.blocked],
            ['waived', counts.waived],
            ['risk', counts.risk],
            ['declaration', counts.declaration],
            ['pass', counts.pass],
            ['unchecked', uncheckedSkills.length],
          ] as const).map(([name, count]) => <div key={name}>
            <dt>{t(`settings.security.stat_${name}`, name)}</dt><dd>{count}</dd>
          </div>)}
        </dl>
        <div className="security-actions">
          <button type="button" className="primary-button" disabled={refreshing} aria-busy={refreshing || undefined}
            onClick={() => void refresh()}>
            {t(refreshing ? 'settings.security.refreshing' : 'settings.security.refresh', '刷新')}
          </button>
          <button type="button" className="text-button" disabled={exportBusy}
            onClick={() => void exportReceipts()}>
            {t('settings.security.export', '导出检查记录')}
          </button>
        </div>
      </div>
      {notice && <p className={`desktop-settings-status${notice.kind === 'error' ? ' desktop-settings-error' : ''}`}
        role={notice.kind === 'error' ? 'alert' : 'status'} data-security-notice={notice.kind}>{notice.text}</p>}
      {data.statusFailed && <p className="desktop-settings-status desktop-settings-error" role="alert">
        {t('settings.security.refresh_failed_status', '安全状态读取失败')}
      </p>}
      <div className="security-coverage">
        <dl className="security-kv">
          <div><dt>{t('settings.security.scanner_label', '扫描器')}</dt><dd>{t(`settings.security.scanner_${st.scanner === 'absent_by_build' ? 'absent_build' : st.scanner}`, st.scanner)}</dd></div>
          <div><dt>{t('settings.security.integrity_label', '完整性')}</dt><dd>{t(`settings.security.integrity_${st.scannerIntegrity}`, st.scannerIntegrity)}</dd></div>
          {st.declarationIntegrity && <div><dt>{t('settings.security.declaration_engine', '声明引擎')}</dt><dd>{t(`settings.security.integrity_${st.declarationIntegrity}`, st.declarationIntegrity)}</dd></div>}
          {st.sentryEngineVersion && <div><dt>{t('settings.security.sentry_engine', '扫描引擎')}</dt><dd>skill-sentry {st.sentryEngineVersion}</dd></div>}
          {st.sentryRulesetVersion && <div><dt>{t('settings.security.ruleset', '规则包')}</dt><dd>{st.sentryRulesetVersion}</dd></div>}
          {st.rules && <div><dt>{t('settings.security.rule_count', '规则')}</dt><dd>{st.rules.total} · {st.rules.groups.length}</dd></div>}
        </dl>
        {attentionCaps.length > 0 && <ul className="security-capabilities">
          {attentionCaps.map((cap) => <li key={cap.id} data-status={cap.status}>
            <span className={`security-dot is-${capabilityTone(cap.status)}`} aria-hidden="true" />
            <span>{t(`settings.security.cap_${cap.id}`, cap.id)}</span>
            <span className="security-muted">{t(capabilityStatusKey(cap.status), cap.status)}{cap.reason ? ` · ${t(`settings.security.cap_reason_${cap.reason}`, cap.reason)}` : ''}</span>
          </li>)}
        </ul>}
        <details className="security-details">
          <summary>{t('settings.security.capabilities_title', '检测能力明细')}</summary>
          <ul className="security-capabilities">
            {caps.map((cap) => <li key={cap.id} data-status={cap.status}>
              <span className={`security-dot is-${capabilityTone(cap.status)}`} aria-hidden="true" />
              <span>{t(`settings.security.cap_${cap.id}`, cap.id)}</span>
              <span className="security-muted">{t(capabilityStatusKey(cap.status), cap.status)}</span>
            </li>)}
          </ul>
          {(st.externalTools || []).length > 0 && <p className="security-muted">
            {t('settings.security.external_tools', '外部工具')}: {st.externalTools!.map((tool) =>
              `${tool.id}${tool.available ? '' : ` (${t('settings.security.tool_missing', '未安装')})`}`).join(' · ')}
          </p>}
          {st.signaturePacks?.vulnerabilityDb && <p className="security-muted">
            {t('settings.security.vulnerability_db_value', '漏洞库 {n} 条（{date}）', {
              n: st.signaturePacks.vulnerabilityDb.entries, date: st.signaturePacks.vulnerabilityDb.asOf || '—',
            })}
          </p>}
          {st.signaturePacks?.yaraRules ? <p className="security-muted">
            {t('settings.security.yara_rules_value', 'YARA 规则 {n} 条', { n: st.signaturePacks.yaraRules })}
          </p> : null}
        </details>
      </div>
    </SettingsSection>

    <SettingsSection title={t('settings.security.row_skills', '技能检查')}>
      {data.receiptsFailed && !data.receipts.length
        ? <p className="desktop-settings-status desktop-settings-error" role="alert">
            {t('settings.security.receipts_load_failed', '检查记录没有读取成功')}
            <button type="button" className="text-button" onClick={() => void refresh()}>{t('common.retry', '重试')}</button>
          </p>
        : <>
            <div className="security-filters" role="group" aria-label={t('settings.security.stats_aria', '按结论筛选')}>
              {filterItems.map(([value, key, count]) => <button key={value} type="button"
                className={`security-filter${filter === value ? ' is-active' : ''}`}
                aria-pressed={filter === value}
                onClick={() => { setFilter(value); setExpanded(false); }}>
                {t(key, value)} <span>{count}</span>
              </button>)}
            </div>
            {counts.declaration > 0 && <p className="security-muted">{t('settings.security.receipts_declaration_note', '另有 {n} 个技能只有声明规范待补', { n: counts.declaration })}</p>}
            {allRowsCount === 0
              ? <p className="desktop-settings-status">{filter === 'all'
                ? t('settings.security.no_receipts', '还没有检查记录')
                : t('settings.security.no_receipts_filtered', '当前筛选下没有记录')}</p>
              : <div className="security-list">
                {visibleReceipts.map((receipt) => {
                  const busy = Boolean(checking[receipt.skillId]);
                  const key = receiptVerdictKey(receipt);
                  return <div key={receipt.skillId} className="security-row" data-skill={receipt.skillId} data-checking={busy || undefined}>
                    <div className="security-row-main">
                      <strong>{skillName(data.skills, receipt.skillId)}</strong>
                      <span className="security-muted">
                        {receipt.scannedAt ? formatWhen(receipt.scannedAt) : '—'}
                        {typeof receipt.violationCount === 'number' && receipt.violationCount > 0
                          ? ` · ${t('settings.security.col_findings', '{n} 项提示', { n: receipt.violationCount })}` : ''}
                        {receipt.rulesDegraded ? ` · ${t('skills.security_rules_degraded', '规则库未完整加载')}` : ''}
                      </span>
                    </div>
                    <div className="security-row-side">
                      <span className={`security-pill is-${key === 'blocked' || key === 'paused' ? 'critical' : key === 'risk' && receipt.securityNotable !== false ? 'attention' : key === 'pass' ? 'success' : 'neutral'}`}>
                        {t(receiptVerdictLabelKey(receipt), key)}
                      </span>
                      <span className="security-score">{typeof receipt.securityScore === 'number' ? receipt.securityScore : '—'}</span>
                      <button type="button" className="text-button" onClick={() => setDetailSkillId(receipt.skillId)}>
                        {t('settings.security.detail', '详情')}
                      </button>
                      {busy
                        ? <>
                            <span className="security-muted" role="status" data-security-recheck-status="running">
                              {t('skills.security_rechecking', '检查中…')}
                            </span>
                            <button type="button" className="text-button" onClick={() => void cancelCheck(receipt.skillId)}>
                              {t('settings.security.cancel_check', '取消检查')}
                            </button>
                          </>
                        : <button type="button" className="text-button" data-security-recheck={receipt.skillId}
                            disabled={Boolean(checking[receipt.skillId])}
                            onClick={() => void recheck(receipt.skillId)}>
                            {t('settings.security.recheck', '重新检查')}
                          </button>}
                    </div>
                  </div>;
                })}
                {visibleUnchecked.map((skill) => {
                  const busy = Boolean(checking[skill.id]);
                  return <div key={skill.id} className="security-row" data-skill={skill.id} data-unchecked="1" data-checking={busy || undefined}>
                    <div className="security-row-main">
                      <strong>{skill.name || skill.id}</strong>
                      <span className="security-muted">{t('settings.security.unchecked_row_hint', '尚未检查', { id: skill.id })}</span>
                    </div>
                    <div className="security-row-side">
                      <span className="security-pill is-neutral">{t('settings.security.decision_unchecked', '未检查')}</span>
                      {busy
                        ? <>
                            <span className="security-muted" role="status" data-security-recheck-status="running">
                              {t('skills.security_rechecking', '检查中…')}
                            </span>
                            <button type="button" className="text-button" onClick={() => void cancelCheck(skill.id)}>
                              {t('settings.security.cancel_check', '取消检查')}
                            </button>
                          </>
                        : <button type="button" className="text-button" data-security-check={skill.id}
                            onClick={() => void recheck(skill.id)}>
                            {t('settings.security.check_now', '立即检查')}
                          </button>}
                    </div>
                  </div>;
                })}
              </div>}
            {allRowsCount > 10 && <button type="button" className="text-button"
              onClick={() => setExpanded((value) => !value)}>
              {t(expanded ? 'settings.security.view_recent' : 'settings.security.view_all', expanded ? '收起' : '查看全部')}
            </button>}
          </>}
    </SettingsSection>

    <SettingsSection title={t('settings.security.composition_title', '组合风险（跨技能）')}
      description={t('settings.security.composition_sub', '逐个技能都通过，不代表它们放在一起也安全。')}>
      {!composition && !compositionLoading && <p className="security-muted">
        {compositionError
          ? t('settings.security.composition_failed_hint', '分析过程出错。')
          : t('settings.security.composition_idle_hint', '分析会为库里每个技能派生一份能力清单，再找能力之间能走通的有害路径。')}
      </p>}
      {composition && <div className="security-composition">
        <p>{t('settings.security.composition_coverage', '已分析 {analyzed} / {total} 个技能', {
          analyzed: composition.coverage.analyzedSkills,
          total: composition.coverage.resolvableSkills,
        })}
          {composition.coverage.unresolvedSkills > 0
            ? ` · ${t('settings.security.composition_unresolved', '另有 {n} 个条目在磁盘上找不到', { n: composition.coverage.unresolvedSkills })}` : ''}
          {composition.coverage.budgetLimited ? ` · ${t('settings.security.composition_budget', '还有技能没检查')}` : ''}
        </p>
        {composition.paths.length === 0
          ? <p>{t('settings.security.composition_clean', '没有发现可走通的组合路径')}</p>
          : <ul className="security-composition-paths">
            {composition.paths.map((path) => <li key={path.id}>
              <strong>{t(`settings.security.path_${path.id}`, path.id)}</strong>
              <span className="security-pill is-attention">{t(`settings.security.sev_${path.severity}`, path.severity)}</span>
              <p>{t(`settings.security.path_${path.id}_desc`, '')}</p>
              <p className="security-muted">
                {path.participants.map((participant, index) =>
                  `${skillName(data.skills, participant)}${path.capabilities[index] ? ` (${t(`settings.security.capability_${path.capabilities[index]}`, path.capabilities[index])})` : ''}`
                ).join(' → ')}
              </p>
            </li>)}
          </ul>}
        <p className="security-muted">{t('settings.security.composition_caveat', '这是能力组合，不是已证实的漏洞。')}</p>
      </div>}
      <div className="security-actions">
        <button type="button" className="secondary-button" disabled={compositionLoading}
          onClick={() => void runComposition()}>
          {t(compositionLoading ? 'settings.security.composition_running' : composition ? 'settings.security.composition_run_continue' : 'settings.security.composition_run', '分析组合风险')}
        </button>
      </div>
    </SettingsSection>

    <p className="security-muted security-protection">
      {t('settings.security.protection_sub', '')}
    </p>

    {detailSkillId && <SecurityDetailDialog key={detailSkillId} t={t} skillId={detailSkillId}
      onClose={() => setDetailSkillId(undefined)}
      onChanged={() => { void load(false); }} />}
  </>;
}

function SecurityDetailDialog({ t, skillId, onClose, onChanged }: {
  t: T; skillId: string; onClose: () => void; onChanged: () => void;
}) {
  const [report, setReport] = useState<Awaited<ReturnType<typeof securitySettings.report>>>();
  const [acceptances, setAcceptances] = useState<SecurityAcceptance[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [sevFilter, setSevFilter] = useState('all');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [acceptTarget, setAcceptTarget] = useState<SecurityEvidence['findings'][number] | null>(null);
  const [acceptReason, setAcceptReason] = useState('');
  const [acceptDays, setAcceptDays] = useState('30');
  const [acceptBusy, setAcceptBusy] = useState(false);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [overrideDays, setOverrideDays] = useState('30');
  const [overrideBusy, setOverrideBusy] = useState(false);
  const [confirmRevokeOverride, setConfirmRevokeOverride] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const request = useRef(0);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; request.current += 1; }, []);

  const load = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    setLoadError('');
    try {
      const [reportResult, acceptanceResult] = await Promise.all([
        securitySettings.report(skillId),
        securitySettings.acceptances(skillId).catch(() => [] as SecurityAcceptance[]),
      ]);
      if (!mounted.current || id !== request.current) return;
      if (!reportResult.ok) {
        setReport(reportResult);
        setLoadError(reportResult.reason || 'scan_failed');
      } else {
        setReport(reportResult);
        setAcceptances(acceptanceResult);
      }
    } catch (error) {
      if (!mounted.current || id !== request.current) return;
      setLoadError(error instanceof Error ? error.message : 'scan_failed');
    } finally {
      if (mounted.current && id === request.current) setLoading(false);
    }
  }, [skillId]);

  useEffect(() => { void load(); }, [load]);

  async function revokeAcceptance(fingerprint: string) {
    const result = await securitySettings.revoke(skillId, fingerprint);
    if (!result.ok) {
      setNotice({ text: t('settings.security.revoke_error', '撤销失败'), kind: 'error' });
      return;
    }
    setNotice({ text: t('settings.security.revoke_done', '已撤销'), kind: 'info' });
    await load();
    onChanged();
  }

  async function submitAccept() {
    if (!acceptTarget || acceptBusy) return;
    const reason = acceptReason.trim();
    const days = Math.floor(Number(acceptDays));
    if (reason.length < 4) {
      setNotice({ text: t('settings.security.accept_reason_required', '请填写原因'), kind: 'error' });
      return;
    }
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      setNotice({ text: t('settings.security.accept_days_invalid', '天数无效'), kind: 'error' });
      return;
    }
    setAcceptBusy(true);
    try {
      const result = await securitySettings.accept(skillId, {
        fingerprint: acceptTarget.fingerprint,
        ruleId: acceptTarget.ruleId,
        file: acceptTarget.file || '',
        reason,
        days,
        severity: acceptTarget.severity,
      });
      if (!result.ok) {
        const errorKey = `settings.security.accept_error_${result.error || 'write_failed'}`;
        setNotice({
          text: t(errorKey, t('settings.security.accept_error_generic', '接受风险失败')),
          kind: 'error',
        });
        return;
      }
      setAcceptTarget(null);
      setAcceptReason('');
      setNotice({ text: t('settings.security.accept_done', '已接受风险'), kind: 'info' });
      await load();
      onChanged();
    } catch {
      setNotice({ text: t('settings.security.accept_error_generic', '接受风险失败'), kind: 'error' });
    } finally {
      setAcceptBusy(false);
    }
  }

  async function submitOverride() {
    if (overrideBusy) return;
    const reason = overrideReason.trim();
    const days = Math.floor(Number(overrideDays));
    if (reason.length < 4) {
      setNotice({ text: t('settings.security.override_reason_required', '请填写原因'), kind: 'error' });
      return;
    }
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      setNotice({ text: t('settings.security.override_days_invalid', '天数无效'), kind: 'error' });
      return;
    }
    setOverrideBusy(true);
    try {
      const result = await securitySettings.grantOverride(skillId, reason, days);
      if (!result.ok) {
        setNotice({ text: t('settings.security.override_failed', '人工放行失败'), kind: 'error' });
        return;
      }
      setOverrideOpen(false);
      setOverrideReason('');
      setNotice({ text: t('settings.security.override_granted', '已人工放行 {days} 天', { days }), kind: 'info' });
      await load();
      onChanged();
    } finally {
      setOverrideBusy(false);
    }
  }

  async function revokeOverride() {
    setConfirmRevokeOverride(false);
    const result = await securitySettings.revokeOverride(skillId);
    if (!result.ok) {
      setNotice({ text: t('settings.security.override_failed', '撤销人工放行失败'), kind: 'error' });
      return;
    }
    setNotice({ text: t('settings.security.override_revoked', '已撤销放行'), kind: 'info' });
    await load();
    onChanged();
  }

  async function exportReport(format: string) {
    if (exportBusy) return;
    setExportBusy(true);
    try {
      const result = await securitySettings.saveExport({ skillId, format });
      if (!result.ok) {
        setNotice({ text: t('settings.security.export_failed', '导出失败'), kind: 'error' });
      } else if (!result.canceled && result.path) {
        setNotice({
          text: t('settings.security.export_saved_to', '已导出到 {path}', { path: result.path }),
          kind: 'info',
        });
      }
    } catch {
      setNotice({ text: t('settings.security.export_failed', '导出失败'), kind: 'error' });
    } finally {
      setExportBusy(false);
    }
  }

  const evidence = report?.evidence;
  const verdict = report?.verdict;
  const findings = evidence?.findings || [];
  const severityCounts: Record<string, number> = {};
  for (const finding of findings) severityCounts[finding.severity] = (severityCounts[finding.severity] || 0) + 1;
  const activeFindings = findings.filter((finding) => !finding.suppressed);
  const suppressedFindings = findings.filter((finding) => finding.suppressed);
  const filteredFindings = findings
    .filter((finding) => {
      if (sevFilter === 'active') return !finding.suppressed;
      if (sevFilter === 'suppressed') return finding.suppressed;
      if (sevFilter === 'all') return true;
      return finding.severity === sevFilter;
    })
    .slice()
    .sort((a, b) => (SEV_ORDER[b.severity] || 0) - (SEV_ORDER[a.severity] || 0)
      || String(a.file || '').localeCompare(String(b.file || '')));
  const overrideUntilMs = evidence?.override?.expiresAt ?? verdict?.overrideUntil;
  const overrideActive = Boolean(
    (evidence?.override && (overrideUntilMs === undefined || overrideUntilMs > Date.now()))
    || (typeof verdict?.overrideUntil === 'number' && verdict.overrideUntil > Date.now()));
  const canGrantOverride = !overrideActive && verdict?.key === 'blocked'
    && !evidence?.externalSkill;

  return <ContactsDialog
    title={t('settings.security.drawer_title', '技能安全详情 · {skill}', { skill: skillId })}
    description={t('settings.security.drawer_title_hint', '按需重新扫描得到的证据；不会改变安装判定。')}
    onClose={onClose}
    initialFocus="[data-security-detail-close]"
    footer={<button type="button" className="secondary-button" data-security-detail-close onClick={onClose}>
      {t('common.close', '关闭')}
    </button>}>
    <div className="security-detail">
      {loading && <p role="status">{t('common.loading', '加载中…')}</p>}
      {!loading && loadError && <div role="alert" className="desktop-settings-error">
        <p>{t(`settings.security.detail_failed_${loadError === 'skill_not_found' ? 'skill_not_found' : 'scan_failed'}`, loadError)}</p>
        <button type="button" className="text-button" onClick={() => void load()}>{t('common.retry', '重试')}</button>
      </div>}
      {!loading && !loadError && evidence && <>
        <div className="security-detail-hero">
          <strong className="security-score-big">{typeof evidence.score === 'number' ? evidence.score : '—'}</strong>
          <div>
            <span className={`security-pill is-${evidence.hardBlocked || evidence.confirmedCritical || evidence.outcome === 'blocked' ? 'critical' : evidence.outcome === 'pass' ? 'success' : evidence.outcome === 'restricted' ? 'attention' : 'neutral'}`}>
              {t(evidence.hardBlocked ? 'settings.security.verdict_hard_blocked'
                : evidence.confirmedCritical ? 'settings.security.verdict_confirmed_critical'
                  : evidence.outcome === 'pass' ? 'settings.security.decision_pass'
                    : evidence.outcome === 'restricted' ? 'settings.security.decision_risk'
                      : evidence.outcome === 'blocked' ? 'settings.security.decision_blocked'
                        : 'settings.security.decision_unknown', evidence.outcome)}
            </span>
            <p className="security-muted">{t('settings.security.field_scanned_at', '扫描时间')}: {formatWhen(evidence.scannedAt)}</p>
            {evidence.recommendation && <p className="security-muted">{t('settings.security.field_recommendation', '部署建议')}: {t(`settings.security.rec_${String(evidence.recommendation).toLowerCase().replace(/-/g, '_')}`, evidence.recommendation)}</p>}
          </div>
        </div>
        <ul className="security-notices">
          {evidence.rulesDegraded && <li>{t('settings.security.notice_rules_degraded', '规则库未完整加载，检测覆盖较弱')}</li>}
          {!evidence.isolated && <li>{t('settings.security.notice_not_isolated', '非隔离扫描，可信度较低')}</li>}
          {evidence.coverage && evidence.coverage.rulesetResolved === false && <li>{t('settings.security.notice_ruleset_unresolved', '规则包未解析')}</li>}
          {evidence.coverage?.invalidRules?.length ? <li>{t('settings.security.notice_invalid_rules', '有规则未加载', { n: evidence.coverage.invalidRules.length })}</li> : null}
          {evidence.unavailableReason && <li>{t('settings.security.unavailable_detail', '扫描不可用：{reason}', { reason: evidence.unavailableReason })}</li>}
        </ul>
        {overrideActive && <div className="security-override">
          <p>{t('settings.security.override_active_until', '已人工放行至 {time}', { time: formatWhen(overrideUntilMs ? new Date(overrideUntilMs).toISOString() : undefined) })}</p>
          {(evidence.override?.reason || verdict?.overrideReason) && <p className="security-muted">{t('settings.security.override_reason', '理由')}: {evidence.override?.reason || verdict?.overrideReason}</p>}
          {confirmRevokeOverride
            ? <div className="security-actions">
                <span>{t('settings.security.override_revoke_confirm_body', '撤销后该技能会立刻按原判定被暂停使用。')}</span>
                <button type="button" className="text-button" onClick={() => void revokeOverride()}>{t('settings.security.override_revoke', '撤销放行')}</button>
                <button type="button" className="text-button" onClick={() => setConfirmRevokeOverride(false)}>{t('common.cancel', '取消')}</button>
              </div>
            : <button type="button" className="text-button" onClick={() => setConfirmRevokeOverride(true)}>{t('settings.security.override_revoke', '撤销放行')}</button>}
        </div>}
        {canGrantOverride && <div className="security-override">
          {!overrideOpen
            ? <button type="button" className="secondary-button" onClick={() => setOverrideOpen(true)}>
                {t('settings.security.override_grant', '人工放行')}
              </button>
            : <div className="security-inline-form">
                <p>{t('settings.security.override_intro', '放行不改变判定；到期后自动恢复拦截。')}</p>
                <label>{t('settings.security.override_reason_label', '放行理由')}
                  <textarea value={overrideReason} rows={3} maxLength={200}
                    placeholder={t('settings.security.override_reason_placeholder', '说明为什么仍然要使用这个技能')}
                    onChange={(event) => setOverrideReason(event.target.value)} />
                </label>
                <label>{t('settings.security.override_days_label', '有效期（天）')}
                  <input type="number" min={1} max={365} value={overrideDays}
                    onChange={(event) => setOverrideDays(event.target.value)} />
                </label>
                <p className="security-muted">{t('settings.security.override_warn', '放行期间该技能仍可被代理加载使用。请确认你了解命中的风险。')}</p>
                <div className="security-actions">
                  <button type="button" className="primary-button" disabled={overrideBusy}
                    onClick={() => void submitOverride()}>
                    {t(overrideBusy ? 'settings.security.override_busy' : 'settings.security.override_grant', '人工放行')}
                  </button>
                  <button type="button" className="text-button" disabled={overrideBusy}
                    onClick={() => setOverrideOpen(false)}>{t('common.cancel', '取消')}</button>
                </div>
              </div>}
        </div>}
        {notice && <p className={`desktop-settings-status${notice.kind === 'error' ? ' desktop-settings-error' : ''}`}
          role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</p>}
        <div className="security-filters" role="group" aria-label={t('settings.security.sev_filter_aria', '按结果筛选发现项')}>
          <button type="button" className={`security-filter${sevFilter === 'all' ? ' is-active' : ''}`}
            aria-pressed={sevFilter === 'all'} onClick={() => setSevFilter('all')}>
            {t('settings.security.filter_all', '全部')} <span>{findings.length}</span>
          </button>
          <button type="button" className={`security-filter${sevFilter === 'active' ? ' is-active' : ''}`}
            aria-pressed={sevFilter === 'active'} onClick={() => setSevFilter('active')}>
            {t('settings.security.filter_active', '有效')} <span>{activeFindings.length}</span>
          </button>
          {SEVERITIES.filter((sev) => (severityCounts[sev] || 0) > 0).map((sev) =>
            <button key={sev} type="button" className={`security-filter${sevFilter === sev ? ' is-active' : ''}`}
              aria-pressed={sevFilter === sev} onClick={() => setSevFilter(sev)}>
              {t(`settings.security.sev_${sev}`, sev)} <span>{severityCounts[sev]}</span>
            </button>)}
          {suppressedFindings.length > 0 && <button type="button"
            className={`security-filter${sevFilter === 'suppressed' ? ' is-active' : ''}`}
            aria-pressed={sevFilter === 'suppressed'} onClick={() => setSevFilter('suppressed')}>
            {t('settings.security.filter_suppressed', '已接受')} <span>{suppressedFindings.length}</span>
          </button>}
        </div>
        {filteredFindings.length === 0
          ? <p className="desktop-settings-status">{t(sevFilter === 'all' ? 'settings.security.no_findings' : 'settings.security.no_findings_filtered', '没有发现项')}</p>
          : <ul className="security-findings">
            {filteredFindings.map((finding) => {
              const accepted = acceptances.find((row) => row.fingerprint === finding.fingerprint);
              const isLocal = finding.category === 'local_red_line';
              const showDesc = !isLocal && finding.description && !/^命中规则\s/.test(finding.description.trim());
              const fixKey = `quality.fix.${finding.ruleId}`;
              const localizedFix = t(fixKey);
              const remediation = finding.remediation && !isLocal
                ? finding.remediation : (localizedFix === fixKey ? '' : localizedFix);
              const blockedFinding = finding.hardBlock || finding.severity === 'critical' || finding.severity === 'high';
              return <li key={finding.fingerprint} className="security-finding" data-severity={finding.severity}>
                <div className="security-finding-head">
                  <span className={`security-pill is-${sevTone(finding.severity)}`}>
                    {t(`settings.security.sev_${finding.severity}`, finding.severity)}
                  </span>
                  <strong>{ruleTitle(t, finding.ruleId, finding.category)}</strong>
                  {finding.hardBlock && <span className="security-badge">{t('settings.security.badge_hard_block', '硬拦截')}</span>}
                  {finding.suppressed && <span className="security-badge">{t('settings.security.badge_suppressed', '已接受')}</span>}
                  {finding.derived && <span className="security-badge">{t(`settings.security.derived_${finding.derived}`, finding.derived)}</span>}
                </div>
                <p className="security-muted">{t('settings.security.finding_at', '位置：{loc}', {
                  loc: formatFindingLocation(t, finding.file, finding.line),
                })}</p>
                {isLocal
                  ? <p>{t('settings.security.local_red_line_desc', '本地红线命中')}</p>
                  : showDesc ? <p>{finding.description}</p> : null}
                {remediation && <p>{t('settings.security.field_remediation', '怎么办')}: {remediation}</p>}
                <details>
                  <summary>{t('settings.security.tech_details', '技术细节')}</summary>
                  <dl className="security-kv">
                    <div><dt>{t('settings.security.field_rule', '规则')}</dt><dd><code>{finding.ruleId}</code></dd></div>
                    <div><dt>{t('settings.security.field_confidence', '判断把握')}</dt><dd>{t(`settings.security.conf_${finding.confidence}`, finding.confidence || '')}</dd></div>
                    <div><dt>{t('settings.security.field_context', '在哪发现')}</dt><dd>{t(`settings.security.ctx_${finding.context}`, finding.context || '')}</dd></div>
                    <div><dt>{t('settings.security.field_category', '风险类型')}</dt><dd>{categoryLabel(t, finding.category)}</dd></div>
                  </dl>
                  {(finding.cwe?.length || finding.owaspLlm?.length || finding.owaspAgentic?.length || finding.owaspAst?.length) ? <p className="security-muted">
                    {[...(finding.cwe || []), ...(finding.owaspLlm || []).map((id) => `OWASP ${id}`),
                      ...(finding.owaspAgentic || []), ...(finding.owaspAst || [])].join(' · ')}
                  </p> : null}
                </details>
                <div className="security-finding-actions">
                  {finding.suppressed
                    ? <>
                        {accepted && <span className="security-muted">
                          {t('settings.security.accepted_until', '已接受至 {time}', { time: formatWhen(accepted.expiresAt) })}
                          {accepted.reason ? ` · ${accepted.reason}` : ''}
                        </span>}
                        <button type="button" className="text-button" onClick={() => void revokeAcceptance(finding.fingerprint)}>
                          {t('settings.security.revoke_accept', '撤销接受')}
                        </button>
                      </>
                    : finding.suppressionRefused
                      ? <span className="security-muted">{t('settings.security.accept_refused_note', '该风险等级不可接受')}</span>
                      : evidence.externalSkill
                        ? <span className="security-muted">{t('settings.security.accept_external_readonly', '外部技能只读，不能接受风险')}</span>
                        : blockedFinding
                          ? <span className="security-muted">{t('settings.security.accept_unavailable', '高风险项不能接受')}</span>
                          : <button type="button" className="text-button"
                              onClick={() => { setAcceptTarget(finding); setAcceptReason(''); setAcceptDays('30'); }}>
                              {t('settings.security.accept_risk', '接受风险')}
                            </button>}
                </div>
                {acceptTarget?.fingerprint === finding.fingerprint && <div className="security-inline-form">
                  <label>{t('settings.security.accept_prompt', '接受风险的理由')}
                    <textarea value={acceptReason} rows={2} maxLength={200}
                      onChange={(event) => setAcceptReason(event.target.value)} />
                  </label>
                  <label>{t('settings.security.accept_days_prompt', '有效天数（1-365）')}
                    <input type="number" min={1} max={365} value={acceptDays}
                      onChange={(event) => setAcceptDays(event.target.value)} />
                  </label>
                  <div className="security-actions">
                    <button type="button" className="primary-button" disabled={acceptBusy}
                      onClick={() => void submitAccept()}>{t('settings.security.accept_risk', '接受风险')}</button>
                    <button type="button" className="text-button" disabled={acceptBusy}
                      onClick={() => setAcceptTarget(null)}>{t('common.cancel', '取消')}</button>
                  </div>
                </div>}
              </li>;
            })}
          </ul>}
        {evidence.scoreBreakdown && evidence.scoreBreakdown.byCategory?.some((row) => (row.penalty || 0) > 0) && <details className="security-details">
          <summary>{t('settings.security.breakdown_title', '分数构成')}</summary>
          <p className="security-muted">{t('settings.security.breakdown_sub', '原始扣分 {raw}，计入 {penalty}', {
            raw: evidence.scoreBreakdown.rawPenalty ?? 0, penalty: evidence.scoreBreakdown.penalty ?? 0,
          })}</p>
          <ul className="security-breakdown">
            {(evidence.scoreBreakdown.byCategory || []).filter((row) => (row.penalty || 0) > 0).map((row) => <li key={row.category}>
              <span>{categoryLabel(t, row.category)}</span>
              <span className="security-muted">{t('settings.security.breakdown_hits', '{n} 项', { n: row.count ?? 0 })}</span>
              <span>-{row.penalty}</span>
            </li>)}
          </ul>
        </details>}
        {evidence.frameworkSummary && <details className="security-details">
          <summary>{t('settings.security.framework_title', '框架映射')}</summary>
          <p className="security-muted">{t('settings.security.framework_sub', '命中项对应的 OWASP 分类。')}</p>
          {[['framework_ast', evidence.frameworkSummary.owaspAst], ['framework_llm', evidence.frameworkSummary.owaspLlm],
            ['framework_agentic', evidence.frameworkSummary.owaspAgentic]].map(([key, rows]) => {
            const list = rows as Array<{ id: string; title?: string; count: number }> | undefined;
            if (!list?.length) return null;
            return <div key={key as string}>
              <strong>{t(`settings.security.${key}`, String(key))}</strong>
              <p className="security-muted">{list.map((row) => `${row.id} · ${row.count}`).join(' · ')}</p>
            </div>;
          })}
        </details>}
        {evidence.coverage && <details className="security-details">
          <summary>{t('settings.security.coverage_detail_title', '检查覆盖')}</summary>
          <dl className="security-kv">
            <div><dt>{t('settings.security.cov_files', '文件')}</dt><dd>{evidence.coverage.filesScanned ?? 0}</dd></div>
            <div><dt>{t('settings.security.cov_bytes', '字节')}</dt><dd>{formatBytes(evidence.coverage.bytesScanned)}</dd></div>
            <div><dt>{t('settings.security.cov_rules', '规则')}</dt><dd>{evidence.coverage.ruleCount ?? 0}</dd></div>
            <div><dt>{t('settings.security.cov_ruleset', '规则包')}</dt><dd>{evidence.coverage.rulesetResolved ? (evidence.coverage.rulesetVersion || '—') : t('settings.security.cov_builtin', '内置')}</dd></div>
            <div><dt>{t('settings.security.cov_tier', '扫描层级')}</dt><dd>{t(evidence.scanTier === 'sandboxed' ? 'settings.security.tier_sandboxed' : 'settings.security.tier_static', evidence.scanTier || 'static')}</dd></div>
          </dl>
        </details>}
        {evidence.dependencyManifests && <details className="security-details">
          <summary>{t('settings.security.deps_title', '依赖声明')}</summary>
          <p className="security-muted">{JSON.stringify(evidence.dependencyManifests).slice(0, 1000)}</p>
        </details>}
        {evidence.limitations && evidence.limitations.length > 0 && <details className="security-details">
          <summary>{t('settings.security.limitations_title', '检查限制')}</summary>
          <ul>{evidence.limitations.map((item) => <li key={item}>{item}</li>)}</ul>
        </details>}
        <div className="security-export">
          <strong>{t('settings.security.export_title', '导出报告')}</strong>
          <p className="security-muted">{t('settings.security.export_sub', '通过系统保存对话框写入文件。')}</p>
          <div className="security-actions">
            {['json', 'sarif', 'markdown', 'csv'].map((format) => <button key={format} type="button"
              className="text-button" disabled={exportBusy} onClick={() => void exportReport(format)}>
              {format.toUpperCase()}
            </button>)}
          </div>
        </div>
      </>}
    </div>
  </ContactsDialog>;
}
