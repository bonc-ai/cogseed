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
import {
  readCustomSkillFile, readCustomSkillTree, type SkillTreeNode,
} from '../api/connections';
import type { useI18n } from '../i18n';
import { CognitionSplitShell } from './CognitionSplitShell';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import { extractMarkdownHeadings, OntologyMarkdown } from './OntologyMarkdown';
import { Button, SharedButton, SharedField } from './SharedFormControls';
import { SkillFilesDialog } from './SkillFilesDialog';
import { SkillVersionsDialog } from './SkillVersionsDialog';
import './cognition-skills.css';

type T = ReturnType<typeof useI18n>['t'];
type AccountGeneration = { current: number };
type SkillTab = 'content' | 'files' | 'history' | 'usage';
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
const flashTimers = new WeakMap<HTMLElement, number>();

function flashElement(el: HTMLElement | null) {
  if (!el) return;
  const prev = flashTimers.get(el);
  if (prev !== undefined) window.clearTimeout(prev);
  el.classList.remove('is-flash');
  void el.offsetWidth;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('is-flash');
  flashTimers.set(el, window.setTimeout(() => {
    el.classList.remove('is-flash');
    flashTimers.delete(el);
  }, 1_200));
}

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

function flattenSkillTree(tree: SkillTreeNode[]): SkillTreeNode[] {
  const out: SkillTreeNode[] = [];
  for (const node of tree) {
    if (node.type === 'file') out.push(node);
    else if (node.children?.length) out.push(...flattenSkillTree(node.children));
  }
  return out;
}

function defaultPackageFile(files: readonly SkillTreeNode[]): string {
  const firstScript = files.find(item => item.path.startsWith('scripts/'));
  if (firstScript) return firstScript.path;
  const firstExtra = files.find(item => item.path !== 'SKILL.md');
  if (firstExtra) return firstExtra.path;
  return files[0]?.path ?? '';
}

function splitCodeLines(content: string): string[] {
  if (!content) return [];
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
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

function SkillContentPane({
  t,
  title,
  state,
  body,
  onRetry,
  onOpenOntology,
  onOpenSkill,
}: {
  t: T;
  title: string;
  state: ReadState<{ content: string } | null>;
  body: string;
  onRetry: () => void;
  onOpenOntology: (target: string) => void;
  onOpenSkill?: (skillId: string) => void;
}) {
  if (state.phase === 'loading') {
    return <p className="state-row" role="status"><Icon name="loader" />{t('common.loading', '加载中…')}</p>;
  }
  if (state.phase === 'failed') {
    return (
      <div className="cognition-skills-inline-error">
        <p className="cognition-workspace-note">
          {t('cognition.skill_content_unavailable', '暂无法直接读取 SKILL.md 正文（{reason}）。', { reason: state.error })}
        </p>
        <Button
          role="ghost"
          size="sm"
          label={t('rendererNext.retry', '重试')}
          onClick={onRetry}
        />
      </div>
    );
  }
  if (!body) {
    return <p className="section-empty">{t('cognition.skill_content_empty', '此技能正文还是空的。')}</p>;
  }
  return (
    <article className="cognition-skills-paper" data-cognition-skill-markdown>
      <OntologyMarkdown
        markdown={body}
        title={title}
        stripOntologyMarkers
        onOpenOntology={target => onOpenOntology(target)}
        onOpenSkill={onOpenSkill}
      />
    </article>
  );
}

function SkillFilesPane({
  t,
  accountGeneration,
  skillId,
  files,
  refreshKey,
  onEditFile,
}: {
  t: T;
  accountGeneration: AccountGeneration;
  skillId: string;
  files: SkillTreeNode[];
  refreshKey: number;
  onEditFile: (filePath: string) => void;
}) {
  const [activeFile, setActiveFile] = useState(() => defaultPackageFile(files));

  useEffect(() => {
    setActiveFile(prev => (prev && files.some(item => item.path === prev) ? prev : defaultPackageFile(files)));
  }, [files, skillId]);

  const effectiveFile = useMemo(
    () => (activeFile && files.some(item => item.path === activeFile) ? activeFile : defaultPackageFile(files)),
    [activeFile, files],
  );

  const fileReader = useCallback(async () => {
    if (!skillId || !effectiveFile) return { content: '' };
    const res = await readCustomSkillFile(skillId, effectiveFile);
    if (res.ok === false) {
      throw new Error(res.error || t('skills.files_load_failed', '无法读取技能文件。'));
    }
    return { content: res.content ?? '' };
  }, [effectiveFile, skillId, t]);

  const fileState = useSkillRead(accountGeneration, fileReader);
  const { reload: reloadFile } = fileState;
  const lastRefreshKey = useRef(refreshKey);

  useEffect(() => {
    if (lastRefreshKey.current !== refreshKey) {
      lastRefreshKey.current = refreshKey;
      if (effectiveFile) void reloadFile(true);
    }
  }, [effectiveFile, refreshKey, reloadFile]);

  const groups = useMemo(() => {
    const scripts: SkillTreeNode[] = [];
    const evals: SkillTreeNode[] = [];
    const references: SkillTreeNode[] = [];
    const others: SkillTreeNode[] = [];
    const skillMd: SkillTreeNode[] = [];
    for (const item of files) {
      if (item.path === 'SKILL.md') skillMd.push(item);
      else if (item.path.startsWith('scripts/')) scripts.push(item);
      else if (item.path.startsWith('evals/')) evals.push(item);
      else if (item.path.startsWith('references/')) references.push(item);
      else others.push(item);
    }
    const list: Array<{ id: string; label: string; prefix?: string; items: SkillTreeNode[] }> = [];
    if (scripts.length) list.push({ id: 'scripts', label: 'scripts/', prefix: 'scripts/', items: scripts });
    if (evals.length) list.push({ id: 'evals', label: 'evals/', prefix: 'evals/', items: evals });
    if (references.length) list.push({ id: 'references', label: 'references/', prefix: 'references/', items: references });
    if (others.length) list.push({ id: 'other', label: t('cognition.skill_files_group_other', '其他文件'), items: others });
    if (skillMd.length) list.push({ id: 'skillmd', label: 'SKILL.md', items: skillMd });
    return list;
  }, [files, t]);

  const codeLines = useMemo(
    () => (fileState.state.phase === 'ready' ? splitCodeLines(fileState.state.value.content) : []),
    [fileState.state],
  );

  return (
    <div className="cognition-skills-files" data-cognition-skill-files={skillId}>
      <nav
        className="cognition-skill-files-nav"
        aria-label={t('cognition.skill_files_list_aria', '技能包内文件列表')}
      >
        {groups.map(group => (
          <div key={group.id} className="cognition-skill-files-group">
            {group.id !== 'skillmd' && (
              <span className="cognition-skill-files-group-label">{group.label}</span>
            )}
            <div className="cognition-skill-files-pills">
              {group.items.map(item => {
                const selected = item.path === effectiveFile;
                const displayLabel = group.prefix && item.path.startsWith(group.prefix)
                  ? item.path.slice(group.prefix.length)
                  : item.path;
                return (
                  <button
                    key={item.path}
                    type="button"
                    className={`cognition-skill-file-pill${selected ? ' is-active' : ''}`}
                    aria-pressed={selected}
                    title={item.path}
                    data-cognition-skill-file={item.path}
                    onClick={() => setActiveFile(item.path)}
                  >
                    {displayLabel}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {effectiveFile && (
        <div className="cognition-skill-files-card">
          <div className="cognition-skill-files-head">
            <div className="cognition-skill-files-path">
              <code>{effectiveFile}</code>
              {fileState.state.phase === 'ready' && (
                <span className="cognition-skill-files-lines">
                  {t('cognition.skill_files_line_count', '{n} 行', { n: String(codeLines.length) })}
                </span>
              )}
            </div>
            <SharedButton
              role="secondary"
              size="sm"
              icon="edit-pencil"
              className="secondary-button"
              label={t('cognition.skill_files_edit_this', '编辑此文件')}
              attrs={{ 'data-cognition-skill-edit-active-file': effectiveFile }}
              onClick={() => onEditFile(effectiveFile)}
            />
          </div>

          {fileState.state.phase === 'loading' && (
            <p className="state-row cognition-skill-files-empty" role="status">
              <Icon name="loader" />
              {t('common.loading', '加载中…')}
            </p>
          )}
          {fileState.state.phase === 'failed' && (
            <div className="cognition-skills-inline-error cognition-skill-files-empty">
              <p className="cognition-workspace-note">
                {t('cognition.skill_files_read_failed', '读取文件失败（{reason}）。', { reason: fileState.state.error })}
              </p>
              <Button
                role="ghost"
                size="sm"
                label={t('rendererNext.retry', '重试')}
                onClick={() => void reloadFile()}
              />
            </div>
          )}
          {fileState.state.phase === 'ready' && (
            codeLines.length > 0 ? (
              <pre className="cognition-skill-code-pre">
                <code>
                  {codeLines.map((line, idx) => (
                    <span key={idx} className="cognition-skill-code-line">
                      <span className="cognition-skill-code-ln" aria-hidden="true">{idx + 1}</span>
                      <span className="cognition-skill-code-text">{line}</span>
                    </span>
                  ))}
                </code>
              </pre>
            ) : (
              <p className="section-empty cognition-skill-files-empty">
                {t('cognition.skill_files_empty_file', '该文件目前为空。')}
              </p>
            )
          )}
        </div>
      )}
    </div>
  );
}

function SkillHistoryPane({
  t,
  accountGeneration,
  skillId,
  refreshKey,
}: {
  t: T;
  accountGeneration: AccountGeneration;
  skillId: string;
  refreshKey: number;
}) {
  const versionsReader = useCallback(() => readCognitionSkillVersions(skillId), [skillId]);
  const evoReader = useCallback(() => readSkillEvolutionProposals(skillId), [skillId]);
  const versions = useSkillRead(accountGeneration, versionsReader);
  const evolutions = useSkillRead(accountGeneration, evoReader);
  const { reload: reloadVersions } = versions;
  const { reload: reloadEvolutions } = evolutions;
  const lastRefreshKey = useRef(refreshKey);

  useEffect(() => {
    if (lastRefreshKey.current !== refreshKey) {
      lastRefreshKey.current = refreshKey;
      void reloadVersions(true);
      void reloadEvolutions(true);
    }
  }, [refreshKey, reloadEvolutions, reloadVersions]);

  return (
    <div className="cognition-skills-history">
      <section className="cognition-skills-subblock">
        <h4>{t('cognition.skill_home_version', '版本记录')}</h4>
        {versions.state.phase === 'loading' && <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>}
        {versions.state.phase === 'failed' && (
          <div className="plugin-install-error cognition-skills-inline-error" role="alert">
            <span>{versions.state.error}</span>
            <Button
              role="ghost"
              size="sm"
              label={t('rendererNext.retry', '重试')}
              onClick={() => void versions.reload()}
            />
          </div>
        )}
        {versions.state.phase === 'ready' && (
          versions.state.value.versions.length > 0 ? (
            <ul className="cognition-workspace-list">
              {versions.state.value.versions.map(ver => (
                <li key={ver.revisionId || ver.version} data-cognition-skill-version={ver.version}>
                  <div className="cognition-workspace-row-copy">
                    <div className="cognition-skills-history-head">
                      <strong className="cognition-skills-meta-ver">v{ver.version}</strong>
                      <time dateTime={ver.at}>{dateLabel(ver.at)}</time>
                    </div>
                    {ver.note && <p className="cognition-skills-history-note">{ver.note}</p>}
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
          <div className="plugin-install-error cognition-skills-inline-error" role="alert">
            <span>{evolutions.state.error}</span>
            <Button
              role="ghost"
              size="sm"
              label={t('rendererNext.retry', '重试')}
              onClick={() => void evolutions.reload()}
            />
          </div>
        )}
        {evolutions.state.phase === 'ready' && (
          evolutions.state.value.length > 0 ? (
            <ul className="cognition-workspace-list">
              {evolutions.state.value.map(proposal => {
                const at = proposal.updatedAt || proposal.createdAt;
                return (
                  <li key={proposal.id} data-cognition-skill-evolution-id={proposal.id}>
                    <div className="cognition-workspace-row-copy">
                      <div className="cognition-skills-history-head">
                        <strong>
                          {t(`cognition.skill_evolution_${proposal.status}`, proposal.status)}
                          {proposal.promotedVersion && ` v${proposal.promotedVersion}`}
                        </strong>
                        <time dateTime={at}>{dateLabel(at)}</time>
                      </div>
                      {proposal.rationale && <p className="cognition-skills-history-note">{proposal.rationale}</p>}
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
  const [contentEpoch, setContentEpoch] = useState(0);
  const [includeDialogOpen, setIncludeDialogOpen] = useState(false);
  const [filesDialogOpen, setFilesDialogOpen] = useState(false);
  const [filesDialogInitialFile, setFilesDialogInitialFile] = useState<string | undefined>(undefined);
  const [versionsDialogOpen, setVersionsDialogOpen] = useState(false);
  const [tocOpen, setTocOpen] = useState(true);
  const [activeTocId, setActiveTocId] = useState('');
  const [backlinks, setBacklinks] = useState<BacklinksState>(() => ({
    loading: true,
    summaries: [],
    bySkillKey: new Map(),
  }));
  const writeLock = useRef(false);
  const detailRef = useRef<HTMLDivElement>(null);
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

  const { state: catalogState, reload: reloadCatalog } = catalog;

  useEffect(() => {
    void loadBacklinks();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pendingOntology = false;
    let pendingSkills = false;
    const stop = window.cogseed?.onPushEvent?.('cognition:changed', event => {
      const collection = String(event?.collection || '');
      if (collection === 'ontology') {
        pendingOntology = true;
      } else if (collection === 'skill-evolution' || collection === 'cognition-scan') {
        pendingSkills = true;
      } else {
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const shouldReloadOntology = pendingOntology;
        const shouldReloadSkills = pendingSkills;
        pendingOntology = false;
        pendingSkills = false;
        timer = undefined;
        if (shouldReloadOntology) void loadBacklinks();
        if (shouldReloadSkills) {
          void reload(true);
          void reloadCatalog(true);
          setContentEpoch(seq => seq + 1);
        }
      }, 260);
    });
    return () => {
      backlinkToken.current += 1;
      if (timer) clearTimeout(timer);
      stop?.();
    };
  }, [loadBacklinks, reload, reloadCatalog]);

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

  useEffect(() => {
    setFilesDialogOpen(false);
    setFilesDialogInitialFile(undefined);
    setVersionsDialogOpen(false);
  }, [selectedId]);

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
  const selectedSkillId = selectedSkill?.id || '';
  const markdownReader = useCallback(
    () => (selectedSkillId ? readCognitionSkillMarkdown(selectedSkillId) : Promise.resolve(null)),
    [selectedSkillId],
  );
  const treeReader = useCallback(async (): Promise<SkillTreeNode[]> => {
    if (!selectedSkillId) return [];
    try {
      const res = await readCustomSkillTree(selectedSkillId);
      if (res.ok === false) return [];
      return flattenSkillTree(res.tree);
    } catch {
      return [];
    }
  }, [selectedSkillId]);
  const skillMarkdown = useSkillRead(accountGeneration, markdownReader);
  const skillTree = useSkillRead(accountGeneration, treeReader);
  const { reload: reloadSkillMarkdown } = skillMarkdown;
  const { reload: reloadSkillTree } = skillTree;
  const lastContentEpoch = useRef(contentEpoch);

  useEffect(() => {
    if (lastContentEpoch.current !== contentEpoch) {
      lastContentEpoch.current = contentEpoch;
      if (selectedSkillId) {
        void reloadSkillMarkdown(true);
        void reloadSkillTree(true);
      }
    }
  }, [contentEpoch, reloadSkillMarkdown, reloadSkillTree, selectedSkillId]);

  const packageFiles = useMemo(
    () => (skillTree.state.phase === 'ready' ? skillTree.state.value : []),
    [skillTree.state],
  );
  const extraPackageFiles = useMemo(
    () => packageFiles.filter(item => item.path !== 'SKILL.md'),
    [packageFiles],
  );
  const scriptPackageCount = useMemo(
    () => extraPackageFiles.filter(item => item.path.startsWith('scripts/')).length,
    [extraPackageFiles],
  );
  const hasExtraPackageFiles = extraPackageFiles.length > 0;

  useEffect(() => {
    if (detailTab === 'files' && skillTree.state.phase === 'ready' && !hasExtraPackageFiles) {
      setDetailTab('content');
    }
  }, [detailTab, hasExtraPackageFiles, skillTree.state.phase]);

  const skillBody = useMemo(
    () => (skillMarkdown.state.phase === 'ready' && skillMarkdown.state.value
      ? stripFrontmatter(skillMarkdown.state.value.content).trim()
      : ''),
    [skillMarkdown.state],
  );
  const skillHeadings = useMemo(
    () => (skillBody ? extractMarkdownHeadings(skillBody) : []),
    [skillBody],
  );

  useEffect(() => {
    setActiveTocId(skillHeadings[0]?.id ?? '');
  }, [selectedSkillId, skillHeadings]);

  useEffect(() => {
    const container = detailRef.current;
    if (!container || detailTab !== 'content' || !tocOpen || !skillHeadings.length) return;
    let raf = 0;
    const updateActive = () => {
      raf = 0;
      const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-ontmd-toc-id]'));
      if (!nodes.length) return;
      const topThreshold = container.getBoundingClientRect().top + 120;
      let currentId = nodes[0].dataset.ontmdTocId ?? '';
      for (const node of nodes) {
        if (node.getBoundingClientRect().top <= topThreshold) {
          currentId = node.dataset.ontmdTocId ?? currentId;
        } else {
          break;
        }
      }
      if (currentId) setActiveTocId(prev => (prev === currentId ? prev : currentId));
    };
    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(updateActive);
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', onScroll);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [detailTab, selectedSkillId, skillHeadings.length, tocOpen]);

  const scrollToTocHeading = useCallback((headingId: string) => {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(headingId)
      : headingId.replace(/[^a-zA-Z0-9_-]/g, '');
    const target = detailRef.current?.querySelector<HTMLElement>(`[data-ontmd-toc-id="${escaped}"]`) ?? null;
    if (!target) return;
    setActiveTocId(headingId);
    flashElement(target);
  }, []);

  const showTocAside = detailTab === 'content'
    && Boolean(selectedSkill)
    && skillMarkdown.state.phase === 'ready'
    && tocOpen
    && skillHeadings.length > 0;

  const refresh = useCallback(() => {
    setReceipt(undefined);
    setError('');
    void reload(state.phase === 'ready');
    void reloadCatalog(catalogState.phase === 'ready');
    void loadBacklinks(true);
    setContentEpoch(seq => seq + 1);
  }, [catalogState.phase, loadBacklinks, reload, reloadCatalog, state.phase]);

  const handleOpenInlineSkill = useCallback((target: string) => {
    const clean = normalizeSkillKey(target);
    const hit = home.find(item =>
      normalizeSkillKey(item.id) === clean
      || normalizeSkillKey(item.title) === clean
      || normalizeSkillKey(item.displayTitle) === clean,
    );
    if (hit) {
      setMissingSkillId('');
      setSelectedId(hit.id);
      setDetailTab('content');
    } else if (target.trim()) {
      setMissingSkillId(target.trim());
    }
  }, [home]);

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
      setDetailTab('content');
      setIncludeDialogOpen(false);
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

  const selectedName = selectedSkill ? (selectedSkill.displayTitle || selectedSkill.title) : '';
  const selectedUsageCount = selectedSkill ? (selectedSkill.usage?.tasks ?? selectedSkill.usage?.count ?? 0) : 0;
  const selectedLastUsedAt = selectedSkill?.usage?.lastUsedAt || selectedSkill?.usage?.lastAt;

  const packageFilesMetaLabel = useMemo(() => {
    if (!hasExtraPackageFiles) return '';
    if (scriptPackageCount > 0 && scriptPackageCount === extraPackageFiles.length) {
      return t('cognition.skill_meta_scripts', '含 {n} 个脚本', { n: String(scriptPackageCount) });
    }
    if (scriptPackageCount > 0) {
      return t('cognition.skill_meta_scripts_and_files', '含 {scripts} 个脚本 · {total} 个包内文件', {
        scripts: String(scriptPackageCount),
        total: String(extraPackageFiles.length),
      });
    }
    return t('cognition.skill_meta_package_files', '含 {n} 个包内文件', {
      n: String(extraPackageFiles.length),
    });
  }, [extraPackageFiles.length, hasExtraPackageFiles, scriptPackageCount, t]);

  const renderOntologyRefMeta = () => {
    if (!selectedSkill) return null;
    const countLabel = t('cognition.skill_referenced_count', '被 {n} 处本体引用', {
      n: String(selectedBacklinks.length),
    });
    const registeredLabel = t('cognition.skill_pointer_registered', '已关联本体');
    const unreferencedLabel = t('cognition.skill_unreferenced', '暂未被本体引用');

    if (selectedSkill.reference && selectedRefIsMd) {
      return (
        <SharedButton
          role="ghost"
          size="sm"
          className="cognition-skills-meta-link"
          label={selectedBacklinks.length > 0 ? countLabel : registeredLabel}
          attrs={{
            'data-cognition-skill-ontology': selectedSkill.reference.id,
            title: selectedSkill.reference.id,
          }}
          onClick={() => openOntology(
            selectedSkill.reference!.id,
            selectedSkill.reference!.versionPolicy === 'pinned' ? selectedSkill.reference!.targetVersion : undefined,
          )}
        />
      );
    }
    if (selectedBacklinks.length > 0) {
      return (
        <SharedButton
          role="ghost"
          size="sm"
          className="cognition-skills-meta-link"
          label={countLabel}
          attrs={{
            ...(selectedSkill.reference ? { 'data-cognition-skill-ontology': selectedSkill.reference.id } : {}),
            title: t('cognition.skill_pointer_jump_backlink', '跳转到引用此技能的本体：{title}', {
              title: selectedBacklinks[0].ontologyTitle,
            }),
          }}
          onClick={() => openOntology(selectedBacklinks[0].recordId)}
        />
      );
    }
    if (selectedSkill.reference) {
      return (
        <span
          className="cognition-skills-meta-muted"
          data-cognition-skill-ontology={selectedSkill.reference.id}
          title={t('cognition.skill_pointer_registry_hint', '已登记在技能指针表，可被本体文档通过 [[skill:...]] 引用')}
        >
          {registeredLabel}
        </span>
      );
    }
    return <span className="cognition-skills-meta-muted">{unreferencedLabel}</span>;
  };

  return (
    <section className="recall-kstar cognition-workspace-view cognition-skills-view">
      {state.phase === 'loading' && (
        <p className="state-row cognition-skills-state-pad" role="status">
          <Icon name="loader" />
          {t('common.loading', '加载中…')}
        </p>
      )}
      {state.phase === 'failed' && (
        <div className="cognition-skills-notice is-error" role="alert">
          <span>{state.error}</span>
          <Button
            role="ghost"
            size="sm"
            label={t('rendererNext.retry', '重试')}
            onClick={() => void reload()}
          />
        </div>
      )}
      {receipt && (
        <p role="status" className="cognition-skills-notice is-ok" data-cognition-skill-mark-receipt={receipt}>
          {t('cognition.skill_mark_done', '已纳入认知技能')}
        </p>
      )}
      {missingSkillId && (
        <div role="status" className="cognition-skills-notice is-warn" data-cognition-skill-missing={missingSkillId}>
          <span>
            {t('cognition.skill_deeplink_missing', '未在已纳入认知技能中找到「{name}」，可能尚未纳入认知或已卸载。', {
              name: missingSkillId,
            })}
          </span>
          <Button
            role="ghost"
            size="sm"
            label={t('common.close', '关闭')}
            onClick={() => setMissingSkillId('')}
          />
        </div>
      )}
      {error && !includeDialogOpen && (
        <p role="alert" className="cognition-skills-notice is-error" data-cognition-skill-mark-error>
          {error}
        </p>
      )}

      {state.phase === 'ready' && (
        <CognitionSplitShell
          storageKey="cognition-skills"
          defaultLeftWidth={264}
          minLeftWidth={220}
          maxLeftWidth={380}
          className="cognition-skills-shell"
          hasSelection={Boolean(selectedSkill)}
          selectionAttrName="data-cognition-skills-has-selection"
          left={
            <nav className="cognition-skills-index" aria-label={t('cognition.tab_skill', '认知技能')}>
              <div className="cognition-index-bar">
                <SharedField
                  id="cognition-skills-search"
                  type="search"
                  className="cognition-workspace-search"
                  value={search}
                  ariaLabel={t('cognition.skill_search_ph', '搜索认知技能…')}
                  placeholder={t('cognition.skill_search_ph', '搜索认知技能…')}
                  onChange={setSearch}
                />
                {candidates.length > 0 && (
                  <SharedButton
                    iconOnly
                    icon="plus"
                    role="ghost"
                    label={t('cognition.skill_include_btn', '纳入已有技能')}
                    title={t('cognition.skill_include_btn', '纳入已有技能')}
                    disabled={busy}
                    attrs={{ 'data-cognition-skill-include-open': '' }}
                    onClick={() => { setError(''); setIncludeDialogOpen(true); }}
                  />
                )}
                <SharedButton
                  iconOnly
                  icon="refresh"
                  role="ghost"
                  label={t('common.refresh', '刷新')}
                  title={t('common.refresh', '刷新')}
                  disabled={busy}
                  onClick={refresh}
                />
              </div>

              <div className="cognition-index-scroll">
                {!home.length && (
                  <div className="cognition-skills-index-empty">
                    <p className="section-empty">{t('cognition.skill_home_empty', '还没有纳入认知的技能')}</p>
                    {candidates.length > 0 && (
                      <SharedButton
                        role="secondary"
                        size="sm"
                        icon="plus"
                        className="secondary-button"
                        label={t('cognition.skill_include_btn', '纳入已有技能')}
                        disabled={busy}
                        onClick={() => { setError(''); setIncludeDialogOpen(true); }}
                      />
                    )}
                  </div>
                )}

                {home.length > 0 && !visibleSkills.length && (
                  <p className="section-empty cognition-skills-index-empty-text">
                    {t('cognition.ontmd_search_empty', '没有找到匹配内容')}
                  </p>
                )}

                {visibleSkills.map(skill => {
                  const active = selectedId === skill.id;
                  const usageCount = skill.usage?.tasks ?? skill.usage?.count ?? 0;
                  const metaParts = [
                    skillStatusLabel(t, skill.status),
                    skill.source && Object.hasOwn(sourceLabels, skill.source) ? sourceLabels[skill.source] : '',
                    usageCount > 0
                      ? t('cognition.skill_usage_short', '用过 {n} 次', { n: String(usageCount) })
                      : '',
                  ].filter(Boolean);

                  return (
                    <button
                      key={skill.id}
                      type="button"
                      className={`cognition-index-row cognition-skills-row${active ? ' is-selected' : ''}`}
                      data-cognition-skill-id={skill.id}
                      aria-current={active ? 'true' : undefined}
                      onClick={() => { setMissingSkillId(''); setSelectedId(skill.id); setDetailTab('content'); }}
                    >
                      <span className="cognition-skills-row-head">
                        <span className="cognition-skills-row-title">{skill.displayTitle || skill.title}</span>
                        <span className="cognition-skills-row-ver">
                          {skill.version ? `v${skill.version}` : t('cognition.skill_version_unrecorded', '未记录')}
                        </span>
                      </span>
                      <span className="cognition-skills-row-meta">{metaParts.join(' · ')}</span>
                    </button>
                  );
                })}
              </div>
            </nav>
          }
          right={
            <div ref={detailRef} className="cognition-skills-detail">
              {selectedSkill ? (
                <div className="cognition-skills-detail-inner">
                  <Button
                    role="ghost"
                    size="sm"
                    icon="chevron-left"
                    label={t('contacts.back', '返回列表')}
                    className="recall-kstar-back cognition-skills-back"
                    onClick={() => setSelectedId('')}
                  />

                  <header className="cognition-skills-detail-head">
                    <div className="cognition-skills-header-top">
                      <div className="cognition-meta-line">
                        <span className="cognition-text-status" data-state={selectedSkill.status}>
                          {skillStatusLabel(t, selectedSkill.status)}
                        </span>
                        <span className="cognition-meta-sep" aria-hidden="true">·</span>
                        <span className="cognition-skills-meta-ver">
                          {selectedSkill.version ? `v${selectedSkill.version}` : t('cognition.skill_version_unrecorded', '未记录')}
                        </span>
                        {selectedSkill.source && Object.hasOwn(sourceLabels, selectedSkill.source) && (
                          <>
                            <span className="cognition-meta-sep" aria-hidden="true">·</span>
                            <span>{sourceLabels[selectedSkill.source]}</span>
                          </>
                        )}
                        {selectedUsageCount > 0 && (
                          <>
                            <span className="cognition-meta-sep" aria-hidden="true">·</span>
                            <span>
                              {t('cognition.skill_usage_short', '用过 {n} 次', { n: String(selectedUsageCount) })}
                            </span>
                          </>
                        )}
                        {hasExtraPackageFiles && (
                          <>
                            <span className="cognition-meta-sep" aria-hidden="true">·</span>
                            <SharedButton
                              role="ghost"
                              size="sm"
                              className="cognition-skills-meta-link"
                              label={packageFilesMetaLabel}
                              attrs={{ 'data-cognition-skill-files-meta': selectedSkill.id }}
                              onClick={() => setDetailTab('files')}
                            />
                          </>
                        )}
                        <span className="cognition-meta-sep" aria-hidden="true">·</span>
                        {renderOntologyRefMeta()}
                      </div>

                      <div className="cognition-ontology-actions cognition-skills-header-actions">
                        <div
                          className="cognition-ontology-view-switch cognition-skills-subtabs"
                          role="tablist"
                          aria-label={t('cognition.skill_detail_views', '技能详情视图')}
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={detailTab === 'content'}
                            className={`cognition-ontology-view-tab${detailTab === 'content' ? ' is-active' : ''}`}
                            onClick={() => setDetailTab('content')}
                          >
                            {t('cognition.skill_tab_content', '技能正文')}
                          </button>
                          {hasExtraPackageFiles && (
                            <button
                              type="button"
                              role="tab"
                              aria-selected={detailTab === 'files'}
                              className={`cognition-ontology-view-tab${detailTab === 'files' ? ' is-active' : ''}`}
                              data-cognition-skill-tab-files={selectedSkill.id}
                              onClick={() => setDetailTab('files')}
                            >
                              {t('cognition.skill_tab_files', '包内文件')}
                            </button>
                          )}
                          <button
                            type="button"
                            role="tab"
                            aria-selected={detailTab === 'history'}
                            className={`cognition-ontology-view-tab${detailTab === 'history' ? ' is-active' : ''}`}
                            data-cognition-skill-detail={selectedSkill.id}
                            onClick={() => setDetailTab('history')}
                          >
                            {t('cognition.skill_tab_history', '版本与演进')}
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={detailTab === 'usage'}
                            className={`cognition-ontology-view-tab${detailTab === 'usage' ? ' is-active' : ''}`}
                            onClick={() => setDetailTab('usage')}
                          >
                            {t('cognition.skill_tab_usage', '使用与关联')}
                          </button>
                        </div>

                        <SharedButton
                          role="secondary"
                          size="sm"
                          icon="edit-pencil"
                          className="secondary-button"
                          label={t('cognition.skill_edit_files', '编辑文件')}
                          disabled={busy}
                          attrs={{ 'data-cognition-skill-edit-files': selectedSkill.id }}
                          onClick={() => {
                            setFilesDialogInitialFile(undefined);
                            setFilesDialogOpen(true);
                          }}
                        />
                        <SharedButton
                          role="secondary"
                          size="sm"
                          icon="history"
                          className="secondary-button"
                          label={t('cognition.skill_versions_btn', '版本与回滚')}
                          disabled={busy}
                          attrs={{ 'data-cognition-skill-versions-open': selectedSkill.id }}
                          onClick={() => setVersionsDialogOpen(true)}
                        />

                        {detailTab === 'content' && (
                          <button
                            type="button"
                            className={`icon-button cognition-ontology-toc-toggle${tocOpen && skillHeadings.length > 0 ? ' is-active' : ''}`}
                            aria-pressed={tocOpen && skillHeadings.length > 0}
                            aria-label={t('cognition.ontmd_toc_toggle', '目录大纲')}
                            title={t('cognition.ontmd_toc_toggle', '目录大纲')}
                            disabled={skillHeadings.length === 0}
                            data-cognition-skill-toc-toggle=""
                            onClick={() => setTocOpen(prev => !prev)}
                          >
                            <Icon name="panel-list" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="cognition-skills-head-title-row">
                      <h3>{selectedName}</h3>
                      {selectedSkill.description && (
                        <p className="cognition-skills-detail-desc">{selectedSkill.description}</p>
                      )}
                    </div>
                  </header>

                  <div className="cognition-skills-tab-panel">
                    {detailTab === 'content' && (
                      <SkillContentPane
                        t={t}
                        title={selectedName}
                        state={skillMarkdown.state}
                        body={skillBody}
                        onRetry={() => void reloadSkillMarkdown()}
                        onOpenOntology={target => openOntology(target)}
                        onOpenSkill={handleOpenInlineSkill}
                      />
                    )}

                    {detailTab === 'files' && hasExtraPackageFiles && (
                      <SkillFilesPane
                        key={selectedSkill.id}
                        t={t}
                        accountGeneration={accountGeneration}
                        skillId={selectedSkill.id}
                        files={packageFiles}
                        refreshKey={contentEpoch}
                        onEditFile={filePath => {
                          setFilesDialogInitialFile(filePath);
                          setFilesDialogOpen(true);
                        }}
                      />
                    )}

                    {detailTab === 'history' && (
                      <SkillHistoryPane
                        key={selectedSkill.id}
                        t={t}
                        accountGeneration={accountGeneration}
                        skillId={selectedSkill.id}
                        refreshKey={contentEpoch}
                      />
                    )}

                    {detailTab === 'usage' && (
                      <div className="cognition-skills-usage">
                        <dl className="plugin-facts cognition-skills-facts">
                          <dt>{t('cognition.skill_usage_count', '近期任务使用次数')}</dt>
                          <dd>{selectedUsageCount}</dd>
                          <dt>{t('cognition.skill_usage_last_at', '最近一次使用')}</dt>
                          <dd>
                            {selectedLastUsedAt
                              ? dateLabel(selectedLastUsedAt)
                              : t('cognition.activity_not_recorded', '尚未记录')}
                          </dd>
                          <dt>{t('cognition.skill_usage_last_ver', '最近使用版本')}</dt>
                          <dd>{selectedSkill.usage?.lastVersion ? `v${selectedSkill.usage.lastVersion}` : '—'}</dd>
                          <dt>{t('cognition.skill_included_at', '纳入认知时间')}</dt>
                          <dd>{selectedSkill.includedAt ? dateLabel(selectedSkill.includedAt) : '—'}</dd>
                        </dl>

                        <section className="cognition-skills-subblock cognition-skills-backlinks" data-cognition-skill-backlinks>
                          <div className="cognition-skills-backlinks-head">
                            <h4>{t('cognition.skill_ontology_backlinks_title', '引用此技能的本体')}</h4>
                            {selectedBacklinks.length > 0 && (
                              <span className="cognition-count-badge">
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
                                    <span className="cognition-skills-backlink-kind">
                                      {ref.kind === 'rule'
                                        ? t('cognition.ontmd_badge_rule', '规则')
                                        : ref.kind === 'entity'
                                          ? t('cognition.ontmd_badge_entity', '实体')
                                          : t('cognition.ontmd_sec_ontology', '本体')}
                                    </span>
                                    <SharedButton
                                      role="ghost"
                                      size="sm"
                                      className="cognition-skills-backlink-btn"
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
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="cognition-skills-empty-pane">
                  <p className="section-empty">
                    {t('cognition.skill_select_prompt', '从左侧选择一个认知技能查看正文、版本与使用情况。')}
                  </p>
                </div>
              )}
            </div>
          }
          aside={showTocAside ? (
            <aside className="cognition-ontology-toc" aria-label={t('cognition.ontmd_toc_title', '目录')} data-cognition-skill-toc>
              <div className="cognition-ontology-toc-title">{t('cognition.ontmd_toc_title', '目录')}</div>
              <nav className="cognition-ontology-toc-list">
                {skillHeadings.map(heading => (
                  <button
                    key={heading.id}
                    type="button"
                    className={`cognition-ontology-toc-item is-l${heading.level}${activeTocId === heading.id ? ' is-active' : ''}`}
                    data-cognition-skill-toc-item={heading.id}
                    onClick={() => scrollToTocHeading(heading.id)}
                  >
                    {heading.text}
                  </button>
                ))}
              </nav>
            </aside>
          ) : undefined}
        />
      )}

      {includeDialogOpen && (
        <ContactsDialog
          title={t('cognition.skill_include_btn', '纳入已有技能')}
          description={t('cognition.skill_candidates_hint', '纳入只建立归属标记与本体登记，不复制技能正文。')}
          closeLabel={t('common.close', '关闭')}
          busy={busy}
          onClose={() => { if (!busy) setIncludeDialogOpen(false); }}
          initialFocus="[data-cognition-skill-include-close]"
          footer={
            <Button
              label={t('common.close', '关闭')}
              role="secondary"
              disabled={busy}
              attrs={{ 'data-cognition-skill-include-close': '' }}
              onClick={() => setIncludeDialogOpen(false)}
            />
          }
        >
          {error && (
            <p role="alert" className="plugin-install-error" data-cognition-skill-mark-error>
              {error}
            </p>
          )}
          {candidates.length > 0 ? (
            <ul className="cognition-skills-candidates-list">
              {candidates.map(skill => (
                <li key={skill.id}>
                  <div className="cognition-skills-candidate-copy">
                    <strong>{skill.name}</strong>
                    {(skill.description_zh || skill.description_en) && (
                      <p>{skill.description_zh || skill.description_en}</p>
                    )}
                  </div>
                  <Button
                    role="secondary"
                    size="sm"
                    label={t('cognition.skill_mark', '纳入认知技能')}
                    disabled={busy}
                    attrs={{ 'data-cognition-skill-mark': skill.id }}
                    onClick={() => void includeSkill(skill.id)}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p className="section-empty">{t('cognition.ontmd_search_empty', '没有找到匹配内容')}</p>
          )}
        </ContactsDialog>
      )}

      {filesDialogOpen && selectedSkill && (
        <SkillFilesDialog
          t={t}
          skill={{ id: selectedSkill.id, name: selectedName }}
          initialFile={filesDialogInitialFile}
          onClose={() => {
            setFilesDialogOpen(false);
            setFilesDialogInitialFile(undefined);
          }}
          onSaved={refresh}
        />
      )}

      {versionsDialogOpen && selectedSkill && (
        <SkillVersionsDialog
          t={t}
          skill={{ id: selectedSkill.id, name: selectedName }}
          onClose={() => setVersionsDialogOpen(false)}
          onRollback={refresh}
        />
      )}
    </section>
  );
}
