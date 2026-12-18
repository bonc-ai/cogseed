import { loadOntologyBatch } from '../api/ontologyBatch';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  listOntologyMd, readOntologyMd,
  type OntologyMdDocument, type OntologyMdSummary,
} from '../api/cognitionOntology';
import {
  markCognitionSkill, readCognitionSkillCandidates, readCognitionSkillMarkdown, readCognitionSkills,
  readCognitionSkillVersions, readSkillEvolutionProposals,
  type CognitionSkill,
} from '../api/cognitionWorkspace';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { OntologyMarkdown } from './OntologyMarkdown';
import { SharedButton } from './SharedFormControls';
import './cognition-skills.css';

type T = ReturnType<typeof useI18n>['t'];
type AccountGeneration = { current: number };
type SkillTab = 'content' | 'history' | 'usage';
type SkillOntologyBacklink = {
  ontologyId: string;
  ontologyTitle: string;
  kind: 'rule' | 'entity' | 'ontology';
  label: string;
  predicate?: string;
  recordId: string;
};
type BacklinksState = {
  loading: boolean;
  summaries: OntologyMdSummary[];
  bySkillKey: Map<string, SkillOntologyBacklink[]>;
};
type ReadState<V> =
  | { phase: 'loading' }
  | { phase: 'failed'; error: string }
  | { phase: 'ready'; value: V };

const MD_ONTOLOGY_REF_RE = /^(?:md|md-(?:rule|entity|concept)):/;

function normalizeSkillKey(value?: string): string {
  return String(value || '').trim().toLocaleLowerCase();
}

function stripSkillPrefix(value?: string): string {
  return String(value || '').replace(/^skill:/i, '').trim();
}

function buildSkillOntologyBacklinks(docs: readonly OntologyMdDocument[]): Map<string, SkillOntologyBacklink[]> {
  const bySkillKey = new Map<string, SkillOntologyBacklink[]>();
  const seen = new Set<string>();
  const specificByKeyAndDoc = new Set<string>();

  const addRef = (rawTarget: string, entry: SkillOntologyBacklink) => {
    const key = normalizeSkillKey(rawTarget);
    if (!key) return;
    const dedup = `${key}\0${entry.ontologyId}\0${entry.kind}\0${entry.label}\0${entry.recordId}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    if (entry.kind !== 'ontology') specificByKeyAndDoc.add(`${key}\0${entry.ontologyId}`);
    const list = bySkillKey.get(key) ?? [];
    list.push(entry);
    bySkillKey.set(key, list);
  };

  for (const doc of docs) {
    const ontTitle = String(doc.parsed.meta.title || doc.id);
    for (const ent of doc.parsed.entities) {
      for (const rel of ent.relations) {
        if (rel.targetKind === 'skill' || /^skill:/i.test(rel.target)) {
          const target = stripSkillPrefix(rel.target);
          addRef(target, {
            ontologyId: doc.id,
            ontologyTitle: ontTitle,
            kind: 'entity',
            label: ent.name,
            ...(rel.predicate ? { predicate: rel.predicate } : {}),
            recordId: `md-entity:${doc.id}:${ent.anchorId || ent.name}`,
          });
        }
      }
    }
    for (const rule of doc.parsed.rules) {
      for (const link of rule.links) {
        if (/^skill:/i.test(link)) {
          addRef(stripSkillPrefix(link), {
            ontologyId: doc.id,
            ontologyTitle: ontTitle,
            kind: 'rule',
            label: rule.title,
            recordId: `md-rule:${doc.id}:${rule.anchorId || rule.title}`,
          });
        }
      }
    }
    for (const link of doc.parsed.meta.links) {
      if (/^skill:/i.test(link.target || '')) {
        addRef(stripSkillPrefix(link.target), {
          ontologyId: doc.id,
          ontologyTitle: ontTitle,
          kind: 'ontology',
          label: ontTitle,
          ...(link.relation ? { predicate: link.relation } : {}),
          recordId: `md:${doc.id}`,
        });
      }
    }
    const rawLinks = Array.isArray(doc.parsed.links) ? doc.parsed.links : [];
    for (const rawLink of rawLinks) {
      if (!rawLink || typeof rawLink !== 'object') continue;
      const link = rawLink as { kind?: unknown; raw?: unknown; target?: unknown };
      const linkKind = typeof link.kind === 'string' ? link.kind : '';
      const linkRaw = typeof link.raw === 'string' ? link.raw : '';
      const linkTarget = typeof link.target === 'string' ? link.target : '';
      if (linkKind === 'skill' || /^skill:/i.test(linkRaw)) {
        const target = stripSkillPrefix(linkTarget || linkRaw);
        const key = normalizeSkillKey(target);
        if (key && !specificByKeyAndDoc.has(`${key}\0${doc.id}`)) {
          addRef(target, {
            ontologyId: doc.id,
            ontologyTitle: ontTitle,
            kind: 'ontology',
            label: ontTitle,
            recordId: `md:${doc.id}`,
          });
        }
      }
    }
  }
  return bySkillKey;
}

function collectSkillBacklinks(
  skill: CognitionSkill | undefined,
  bySkillKey: Map<string, SkillOntologyBacklink[]>,
): SkillOntologyBacklink[] {
  if (!skill) return [];
  const keys = [skill.id, skill.title, skill.displayTitle]
    .map(normalizeSkillKey)
    .filter(Boolean);
  const result: SkillOntologyBacklink[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const entries = bySkillKey.get(key);
    if (!entries) continue;
    for (const entry of entries) {
      const dedup = `${entry.ontologyId}\0${entry.kind}\0${entry.label}\0${entry.recordId}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      result.push(entry);
    }
  }
  return result;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function dateLabel(at?: string): string {
  if (!at) return '';
  const ts = Date.parse(at);
  return Number.isFinite(ts) ? new Date(ts).toLocaleString() : at;
}

function stripFrontmatter(raw: string): string {
  if (!raw.startsWith('---')) return raw;
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(raw);
  return match ? raw.slice(match[0].length) : raw;
}

function skillReferenceLabel(t: T, reference: CognitionSkill['reference']): string {
  if (!reference) return t('cognition.skill_reference_missing', '未登记');
  if (reference.versionPolicy === 'pinned' && reference.targetVersion) {
    return t('cognition.skill_pointer_pinned', '固定引用 v{version}', { version: reference.targetVersion });
  }
  if (reference.versionPolicy === 'current') return t('cognition.skill_pointer_follow', '跟随当前版本');
  return t('cognition.skill_pointer_registered', '已登记');
}

function skillStatusLabel(t: T, status: string): string {
  if (status === 'active') return t('cognition.skill_status_active', '启用');
  if (status === 'paused') return t('cognition.skill_status_paused', '已停用');
  return t(`cognition.asset_status.${status}`, status);
}

function useSkillRead<V>(accountGeneration: AccountGeneration, reader: () => Promise<V>) {
  const [state, setState] = useState<ReadState<V>>({ phase: 'loading' });
  const mounted = useRef(false);
  const token = useRef(0);
  const reload = useCallback(async (background = false): Promise<V | undefined> => {
    const req = ++token.current;
    const account = accountGeneration.current;
    const current = () => mounted.current && token.current === req && account === accountGeneration.current;
    if (!background) setState({ phase: 'loading' });
    try {
      const value = await reader();
      if (!current()) return undefined;
      setState({ phase: 'ready', value });
      return value;
    } catch (cause) {
      if (current()) setState({ phase: 'failed', error: errorText(cause) });
      return undefined;
    }
  }, [accountGeneration, reader]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
      token.current += 1;
    };
  }, [reload]);

  return { state, reload, mounted };
}

function SkillContentPane({ t, accountGeneration, skill, openOntology, ontologySummaries }: {
  t: T;
  accountGeneration: AccountGeneration;
  skill: CognitionSkill;
  openOntology: (id: string, version?: number) => void;
  ontologySummaries: readonly OntologyMdSummary[];
}) {
  const reader = useCallback(() => readCognitionSkillMarkdown(skill.id), [skill.id]);
  const { state, reload } = useSkillRead(accountGeneration, reader);
  const title = skill.displayTitle || skill.title;

  if (state.phase === 'loading') {
    return <p className="state-row" role="status"><Icon name="loader" />{t('common.loading', '加载中…')}</p>;
  }
  if (state.phase === 'failed') {
    return (
      <div className="cognition-skills-content-fallback">
        <p className="cognition-workspace-note">
          {t('cognition.skill_content_unavailable', '暂无法直接读取 SKILL.md 正文（{reason}）。', { reason: state.error })}
        </p>
        <button type="button" className="text-button" onClick={() => void reload()}>
          {t('rendererNext.retry', '重试')}
        </button>
      </div>
    );
  }
  const body = stripFrontmatter(state.value.content).trim();
  if (!body) {
    return <p className="section-empty">{t('cognition.skill_content_empty', '此技能正文还是空的。')}</p>;
  }
  return (
    <div className="cognition-skills-markdown" data-cognition-skill-markdown>
      <OntologyMarkdown
        markdown={body}
        title={title}
        onOpenOntology={(idVal, anchor) => {
          const clean = idVal.trim();
          if (!clean) return;
          if (MD_ONTOLOGY_REF_RE.test(clean)) {
            openOntology(clean);
            return;
          }
          const matched = ontologySummaries.find(item => item.id === clean || item.title.trim() === clean);
          const resolvedId = matched?.id ?? clean;
          const cleanAnchor = anchor?.trim();
          openOntology(cleanAnchor ? `md-rule:${resolvedId}:${cleanAnchor}` : `md:${resolvedId}`);
        }}
      />
    </div>
  );
}

function SkillHistoryPane({ t, accountGeneration, skillId }: {
  t: T;
  accountGeneration: AccountGeneration;
  skillId: string;
}) {
  const versionsReader = useCallback(() => readCognitionSkillVersions(skillId), [skillId]);
  const evoReader = useCallback(() => readSkillEvolutionProposals(skillId), [skillId]);
  const versions = useSkillRead(accountGeneration, versionsReader);
  const evolutions = useSkillRead(accountGeneration, evoReader);

  return (
    <div className="cognition-skills-history">
      <section className="cognition-skills-subblock">
        <h4>{t('cognition.skill_home_version', '版本记录')}</h4>
        {versions.state.phase === 'loading' && <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>}
        {versions.state.phase === 'failed' && (
          <p className="plugin-install-error" role="alert">
            {versions.state.error}
            <button type="button" className="text-button" onClick={() => void versions.reload()}>{t('rendererNext.retry', '重试')}</button>
          </p>
        )}
        {versions.state.phase === 'ready' && (
          versions.state.value.versions.length > 0 ? (
            <ul className="cognition-workspace-list">
              {versions.state.value.versions.map(ver => (
                <li key={ver.revisionId || ver.version} data-cognition-skill-version={ver.version}>
                  <div className="cognition-workspace-row-copy">
                    <strong>v{ver.version}</strong>
                    <time dateTime={ver.at}>{dateLabel(ver.at)}</time>
                    {ver.note && <p>{ver.note}</p>}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="section-empty">{t('cognition.skill_versions_empty', '暂无历史版本记录')}</p>
          )
        )}
      </section>

      <section className="cognition-skills-subblock">
        <h4>{t('cognition.skill_evolution_title', '演进记录')}</h4>
        {evolutions.state.phase === 'loading' && <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>}
        {evolutions.state.phase === 'failed' && (
          <p className="plugin-install-error" role="alert">
            {evolutions.state.error}
            <button type="button" className="text-button" onClick={() => void evolutions.reload()}>{t('rendererNext.retry', '重试')}</button>
          </p>
        )}
        {evolutions.state.phase === 'ready' && (
          evolutions.state.value.length > 0 ? (
            <ul className="cognition-workspace-list">
              {evolutions.state.value.map(proposal => {
                const at = proposal.updatedAt || proposal.createdAt;
                return (
                  <li key={proposal.id} data-cognition-skill-evolution-id={proposal.id}>
                    <div className="cognition-workspace-row-copy">
                      <strong>
                        {t(`cognition.skill_evolution_${proposal.status}`, proposal.status)}
                        {proposal.promotedVersion && ` v${proposal.promotedVersion}`}
                      </strong>
                      <time dateTime={at}>{dateLabel(at)}</time>
                      {proposal.rationale && <p>{proposal.rationale}</p>}
                      {proposal.eval?.status && (
                        <p className="cognition-workspace-note">
                          {t(`cognition.skill_evolution_eval_${proposal.eval.status}`, proposal.eval.status)}
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="section-empty">{t('cognition.skill_evolution_empty', '还没有演进记录')}</p>
          )
        )}
      </section>
    </div>
  );
}

export function CognitionSkills({
  t,
  accountGeneration,
  openOntology,
  initialSkillId,
}: {
  t: T;
  accountGeneration: AccountGeneration;
  openOntology: (id: string, version?: number) => void;
  initialSkillId?: string;
}) {
  const { state, reload, mounted } = useSkillRead(accountGeneration, readCognitionSkills);
  const catalog = useSkillRead(accountGeneration, readCognitionSkillCandidates);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [missingSkillId, setMissingSkillId] = useState('');
  const [detailTab, setDetailTab] = useState<SkillTab>('content');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<string>();
  const [backlinks, setBacklinks] = useState<BacklinksState>(() => ({
    loading: true,
    summaries: [],
    bySkillKey: new Map(),
  }));
  const writeLock = useRef(false);
  const openedSkill = useRef<string | undefined>(undefined);
  const backlinkToken = useRef(0);
  const docCacheRef = useRef<{ account: number; docs: Map<string, OntologyMdDocument> }>({
    account: accountGeneration.current,
    docs: new Map(),
  });

  const loadBacklinks = useCallback(async (force = false) => {
    const req = ++backlinkToken.current;
    const account = accountGeneration.current;
    const current = () => mounted.current && backlinkToken.current === req && account === accountGeneration.current;
    if (docCacheRef.current.account !== account) {
      docCacheRef.current = { account, docs: new Map() };
    }
    if (force) setBacklinks(prev => ({ ...prev, loading: true }));
    try {
      const summaries = await listOntologyMd(false);
      if (!current()) return;
      const cache = docCacheRef.current.docs;
      const activeSummaries = summaries.filter(item => item.status !== 'archived' && item.id);
      const result = await loadOntologyBatch(activeSummaries, cache, readOntologyMd, current, force);
      if (!current() || !result) return;
      const docs = result.docs;
      setBacklinks({
        loading: false,
        summaries: activeSummaries,
        bySkillKey: buildSkillOntologyBacklinks(docs),
      });
    } catch {
      if (current()) {
        setBacklinks(prev => ({ ...prev, loading: false }));
      }
    }
  }, [accountGeneration, mounted]);

  useEffect(() => {
    void loadBacklinks();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = window.cogseed?.onPushEvent?.('cognition:changed', event => {
      if (event.collection === 'ontology') {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => void loadBacklinks(), 260);
      }
    });
    return () => {
      backlinkToken.current += 1;
      if (timer) clearTimeout(timer);
      stop?.();
    };
  }, [loadBacklinks]);

  const home = state.phase === 'ready' ? state.value : [];
  const includedIds = useMemo(() => new Set(home.map(skill => skill.id)), [home]);
  const candidates = catalog.state.phase === 'ready'
    ? catalog.state.value.filter(skill => !includedIds.has(skill.id))
    : [];

  useEffect(() => {
    if (state.phase !== 'ready') return;
    if (initialSkillId && openedSkill.current !== initialSkillId) {
      openedSkill.current = initialSkillId;
      const target = initialSkillId.trim();
      const hit = state.value.find(skill =>
        skill.id === target || skill.title === target || skill.displayTitle === target,
      );
      if (hit) {
        setMissingSkillId('');
        setSelectedId(hit.id);
        setDetailTab('content');
        return;
      }
      setMissingSkillId(target);
      setSelectedId('');
      return;
    }
    if (!initialSkillId && openedSkill.current !== undefined) {
      openedSkill.current = undefined;
      setMissingSkillId('');
    }
    if (missingSkillId) return;
    if (!selectedId || !state.value.some(skill => skill.id === selectedId)) {
      setSelectedId(state.value[0]?.id || '');
    }
  }, [initialSkillId, missingSkillId, selectedId, state]);

  const query = search.trim().toLocaleLowerCase();
  const visibleSkills = useMemo(() => home.filter(skill => {
    if (!query) return true;
    return [skill.displayTitle, skill.title, skill.description, skill.id]
      .some(val => String(val || '').toLocaleLowerCase().includes(query));
  }), [home, query]);

  const selectedSkill = home.find(skill => skill.id === selectedId);
  const selectedBacklinks = useMemo(
    () => collectSkillBacklinks(selectedSkill, backlinks.bySkillKey),
    [backlinks.bySkillKey, selectedSkill],
  );
  const selectedRefIsMd = Boolean(selectedSkill?.reference && MD_ONTOLOGY_REF_RE.test(selectedSkill.reference.id));

  const refresh = () => {
    setReceipt(undefined);
    setError('');
    void reload();
    void catalog.reload();
    void loadBacklinks(true);
  };

  const includeSkill = async (id: string) => {
    if (writeLock.current) return;
    const generation = accountGeneration.current;
    const current = () => mounted.current && generation === accountGeneration.current;
    writeLock.current = true;
    setBusy(true);
    setError('');
    setReceipt(undefined);
    try {
      await markCognitionSkill(id);
      if (!current()) return;
      const skills = await reload(true);
      if (!current()) return;
      const skill = skills?.find(record => record.id === id);
      if (!skill || (skill.status === 'active' && !skill.reference)) {
        throw new Error(t('cognition.skill_mark_failed', '纳入认知技能失败'));
      }
      setReceipt(skill.id);
      setMissingSkillId('');
      setSelectedId(skill.id);
      await catalog.reload(true);
    } catch (cause) {
      if (current()) setError(errorText(cause));
    } finally {
      writeLock.current = false;
      if (current()) setBusy(false);
    }
  };

  const sourceLabels: Record<string, string> = {
    formed: t('cognition.skill_source_formed', '形成'),
    migrated: t('cognition.skill_source_migrated', '迁移'),
    manual: t('cognition.skill_source_manual', '手动纳入'),
  };

  return (
    <section className="recall-kstar cognition-workspace-view cognition-skills-page">
      {state.phase === 'loading' && <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>}
      {state.phase === 'failed' && <p className="plugin-install-error" role="alert">{state.error}</p>}
      {receipt && (
        <p role="status" className="task-continuation-ok" data-cognition-skill-mark-receipt={receipt}>
          {t('cognition.skill_mark_done', '已纳入认知技能')}
        </p>
      )}
      {missingSkillId && (
        <div role="status" className="cognition-skills-missing-notice" data-cognition-skill-missing={missingSkillId}>
          <span>
            {t('cognition.skill_deeplink_missing', '未在已纳入认知技能中找到「{name}」，可能尚未纳入认知或已卸载。', {
              name: missingSkillId,
            })}
          </span>
          <button type="button" className="text-button" onClick={() => setMissingSkillId('')}>
            {t('common.close', '关闭')}
          </button>
        </div>
      )}
      {error && <p role="alert" className="plugin-install-error" data-cognition-skill-mark-error>{error}</p>}

      {state.phase === 'ready' && (
        <div className="recall-kstar-layout cognition-skills-layout" data-cognition-skills-has-selection={Boolean(selectedSkill)}>
          <nav className="recall-kstar-list cognition-skills-list" aria-label={t('cognition.tab_skill', '认知技能')}>
            <div className="cognition-skills-list-bar">
              <input
                type="search"
                className="cognition-workspace-search"
                value={search}
                aria-label={t('cognition.skill_search_ph', '搜索认知技能…')}
                placeholder={t('cognition.skill_search_ph', '搜索认知技能…')}
                onChange={event => setSearch(event.currentTarget.value)}
              />
              <button
                type="button"
                className="icon-button"
                disabled={busy}
                onClick={refresh}
                title={t('common.refresh', '刷新')}
                aria-label={t('common.refresh', '刷新')}
              >
                <Icon name="refresh" />
              </button>
            </div>

            {!home.length && (
              <div className="section-empty">
                <p>{t('cognition.skill_home_empty', '还没有纳入认知的技能')}</p>
              </div>
            )}

            {home.length > 0 && !visibleSkills.length && (
              <p className="section-empty">{t('cognition.ontmd_search_empty', '没有找到匹配内容')}</p>
            )}

            {visibleSkills.map(skill => {
              const active = selectedId === skill.id;
              return (
                <button
                  key={skill.id}
                  type="button"
                  className={`cognition-skills-card-btn${active ? ' is-selected' : ''}`}
                  data-cognition-skill-id={skill.id}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => { setMissingSkillId(''); setSelectedId(skill.id); setDetailTab('content'); }}
                >
                  <strong className="cognition-skills-card-title">{skill.displayTitle || skill.title}</strong>
                  <span className="cognition-skills-card-meta">
                    <span className="cognition-status-pill" data-state={skill.status}>{skillStatusLabel(t, skill.status)}</span>
                    <span>{skill.version ? `v${skill.version}` : t('cognition.skill_version_unrecorded', '未记录')}</span>
                    {skill.usage && skill.usage.count > 0 && (
                      <span>{t('cognition.skill_usage_short', '用过 {n} 次', { n: String(skill.usage.count) })}</span>
                    )}
                  </span>
                </button>
              );
            })}

            {candidates.length > 0 && (
              <details className="cognition-skills-candidates" open={!home.length}>
                <summary>
                  {t('cognition.skill_candidates_title', '未纳入的自建技能')} ({candidates.length})
                </summary>
                <p className="cognition-workspace-note">
                  {t('cognition.skill_candidates_hint', '纳入只建立归属标记与本体登记，不复制技能正文。')}
                </p>
                <ul className="cognition-skills-candidates-list">
                  {candidates.map(skill => (
                    <li key={skill.id}>
                      <div className="cognition-skills-candidate-copy">
                        <strong>{skill.name}</strong>
                        {(skill.description_zh || skill.description_en) && (
                          <p>{skill.description_zh || skill.description_en}</p>
                        )}
                      </div>
                      <SharedButton
                        role="secondary"
                        className="secondary-button"
                        label={t('cognition.skill_mark', '纳入认知')}
                        disabled={busy}
                        attrs={{ 'data-cognition-skill-mark': skill.id }}
                        onClick={() => void includeSkill(skill.id)}
                      />
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </nav>

          <div className="plugin-detail recall-kstar-detail cognition-skills-detail">
            {selectedSkill ? (
              <>
                <button type="button" className="text-button recall-kstar-back" onClick={() => setSelectedId('')}>
                  <Icon name="chevron-left" />{t('contacts.back', '返回列表')}
                </button>

                <header className="cognition-skills-detail-head">
                  <div className="cognition-skills-detail-badges">
                    <span className="cognition-status-pill" data-state={selectedSkill.status}>
                      {skillStatusLabel(t, selectedSkill.status)}
                    </span>
                    <span className="cognition-pill is-version">
                      {selectedSkill.version ? `v${selectedSkill.version}` : t('cognition.skill_version_unrecorded', '未记录')}
                    </span>
                    {selectedSkill.source && Object.hasOwn(sourceLabels, selectedSkill.source) && (
                      <span className="cognition-pill">{sourceLabels[selectedSkill.source]}</span>
                    )}
                    {selectedSkill.reference ? (
                      selectedRefIsMd ? (
                        <SharedButton
                          role="ghost"
                          className="cognition-skills-ont-link"
                          label={`${t('cognition.skill_home_pointer', '本体登记')}：${skillReferenceLabel(t, selectedSkill.reference)}`}
                          attrs={{ 'data-cognition-skill-ontology': selectedSkill.reference.id, title: selectedSkill.reference.id }}
                          onClick={() => openOntology(
                            selectedSkill.reference!.id,
                            selectedSkill.reference!.versionPolicy === 'pinned' ? selectedSkill.reference!.targetVersion : undefined,
                          )}
                        />
                      ) : selectedBacklinks.length > 0 ? (
                        <SharedButton
                          role="ghost"
                          className="cognition-skills-ont-link"
                          label={`${t('cognition.skill_home_pointer', '本体登记')}：${skillReferenceLabel(t, selectedSkill.reference)}`}
                          attrs={{
                            'data-cognition-skill-ontology': selectedSkill.reference.id,
                            title: t('cognition.skill_pointer_jump_backlink', '跳转到引用此技能的本体：{title}', {
                              title: selectedBacklinks[0].ontologyTitle,
                            }),
                          }}
                          onClick={() => openOntology(selectedBacklinks[0].recordId)}
                        />
                      ) : (
                        <span
                          className="cognition-pill"
                          data-cognition-skill-ontology={selectedSkill.reference.id}
                          title={t('cognition.skill_pointer_registry_hint', '已登记在技能指针表，可被本体文档通过 [[skill:...]] 引用')}
                        >
                          {`${t('cognition.skill_home_pointer', '本体登记')}：${skillReferenceLabel(t, selectedSkill.reference)}`}
                        </span>
                      )
                    ) : (
                      <span className="cognition-pill">{t('cognition.skill_reference_missing', '本体未登记')}</span>
                    )}
                  </div>
                  <h3>{selectedSkill.displayTitle || selectedSkill.title}</h3>
                  {selectedSkill.description && <p className="cognition-skills-detail-desc">{selectedSkill.description}</p>}
                </header>

                <div className="cognition-skills-subtabs" role="tablist" aria-label={t('cognition.skill_detail_views', '技能详情视图')}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'content'}
                    className={`cognition-skills-subtab${detailTab === 'content' ? ' is-active' : ''}`}
                    onClick={() => setDetailTab('content')}
                  >
                    {t('cognition.skill_tab_content', '技能正文')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'history'}
                    className={`cognition-skills-subtab${detailTab === 'history' ? ' is-active' : ''}`}
                    data-cognition-skill-detail={selectedSkill.id}
                    onClick={() => setDetailTab('history')}
                  >
                    {t('cognition.skill_tab_history', '版本与演进')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'usage'}
                    className={`cognition-skills-subtab${detailTab === 'usage' ? ' is-active' : ''}`}
                    onClick={() => setDetailTab('usage')}
                  >
                    {t('cognition.skill_tab_usage', '使用与关联')}
                  </button>
                </div>

                {detailTab === 'content' && (
                  <SkillContentPane
                    key={selectedSkill.id}
                    t={t}
                    accountGeneration={accountGeneration}
                    skill={selectedSkill}
                    openOntology={openOntology}
                    ontologySummaries={backlinks.summaries}
                  />
                )}

                {detailTab === 'history' && (
                  <SkillHistoryPane
                    key={selectedSkill.id}
                    t={t}
                    accountGeneration={accountGeneration}
                    skillId={selectedSkill.id}
                  />
                )}

                {detailTab === 'usage' && (
                  <div className="cognition-skills-usage">
                    <dl className="plugin-facts">
                      <dt>{t('cognition.skill_usage_count', '近期任务使用次数')}</dt>
                      <dd>{selectedSkill.usage?.count ?? 0}</dd>
                      <dt>{t('cognition.skill_usage_last_at', '最近一次使用')}</dt>
                      <dd>{selectedSkill.usage?.lastAt ? dateLabel(selectedSkill.usage.lastAt) : t('cognition.activity_not_recorded', '尚未记录')}</dd>
                      <dt>{t('cognition.skill_usage_last_ver', '最近使用版本')}</dt>
                      <dd>{selectedSkill.usage?.lastVersion ? `v${selectedSkill.usage.lastVersion}` : '—'}</dd>
                      <dt>{t('cognition.skill_included_at', '纳入认知时间')}</dt>
                      <dd>{selectedSkill.includedAt ? dateLabel(selectedSkill.includedAt) : '—'}</dd>
                      <dt>{t('cognition.skill_home_pointer', '本体登记方式')}</dt>
                      <dd>{skillReferenceLabel(t, selectedSkill.reference)}</dd>
                    </dl>
                    <section className="cognition-skills-subblock cognition-skills-backlinks" data-cognition-skill-backlinks>
                      <div className="cognition-skills-backlinks-head">
                        <h4>{t('cognition.skill_ontology_backlinks_title', '引用此技能的本体')}</h4>
                        {selectedBacklinks.length > 0 && (
                          <span className="cognition-pill">
                            {t('cognition.skill_ontology_backlinks_count', '{n} 处引用', { n: String(selectedBacklinks.length) })}
                          </span>
                        )}
                      </div>
                      {backlinks.loading && !selectedBacklinks.length ? (
                        <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>
                      ) : selectedBacklinks.length > 0 ? (
                        <ul className="cognition-skills-backlink-list">
                          {selectedBacklinks.map(ref => (
                            <li key={`${ref.ontologyId}:${ref.kind}:${ref.recordId}`} className="cognition-skills-backlink-row">
                              <div className="cognition-skills-backlink-main">
                                <span className="cognition-pill">
                                  {ref.kind === 'rule'
                                    ? t('cognition.ontmd_badge_rule', '规则')
                                    : ref.kind === 'entity'
                                      ? t('cognition.ontmd_badge_entity', '实体')
                                      : t('cognition.ontmd_sec_ontology', '本体')}
                                </span>
                                <SharedButton
                                  role="ghost"
                                  className="text-button cognition-skills-backlink-btn"
                                  label={ref.label}
                                  attrs={{ 'data-cognition-skill-backlink': ref.recordId }}
                                  onClick={() => openOntology(ref.recordId)}
                                />
                              </div>
                              <span className="cognition-workspace-note">
                                {ref.ontologyTitle}{ref.predicate ? ` · ${ref.predicate}` : ''}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="section-empty">
                          {t('cognition.skill_ontology_backlinks_empty', '暂无本体文档引用此技能；可在 ONTOLOGY.md 中通过 [[skill:{id}]] 建立关联。', {
                            id: selectedSkill.id,
                          })}
                        </p>
                      )}
                    </section>
                    <p className="cognition-workspace-note">
                      {t('cognition.skill_home_edit_hint', '技能正文存储在独立技能包中；修改正文与安装请在「连接与技能」中管理。')}
                    </p>
                  </div>
                )}
              </>
            ) : (
              <div className="cognition-skills-empty-detail">
                <p className="section-empty">{t('cognition.skill_select_prompt', '从左侧选择一个认知技能查看正文、版本与使用情况。')}</p>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
