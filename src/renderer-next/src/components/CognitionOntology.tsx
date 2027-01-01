import { loadOntologyBatch } from '../api/ontologyBatch';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  createOntologyMd, deleteOntologyMd, listOntologyMd, mutateOntologyMd, readOntologyMd,
  readOntologyMdVersion, rollbackOntologyMd, saveOntologyMd, searchOntologyMdHits, setOntologyMdLifecycle,
  type OntologyMdAccess, type OntologyMdDocument, type OntologyMdScope, type OntologyMdSearchHit, type OntologyMdSummary,
} from '../api/cognitionOntology';
import { readCognitionInbox, type InboxItem } from '../api/cognitionWorkspace';
import { listSpaces, type SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { CognitionSplitShell } from './CognitionSplitShell';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import { OntologyGraphCanvas, type GraphJumpPayload } from './OntologyGraphCanvas';
import { extractMarkdownHeadings, OntologyMarkdown } from './OntologyMarkdown';
import { SharedButton, SharedField } from './SharedFormControls';
import './cognition-ontology.css';

type T = ReturnType<typeof useI18n>['t'];
type AccountGeneration = { current: number };
type ListState = 'loading' | 'ready' | 'error';
type DocState = 'idle' | 'loading' | 'ready' | 'error';
type View = 'read' | 'graph' | 'tar' | 'edit' | 'versions';
type EditMode = 'source' | 'split';
type Filter = 'all' | 'archived';
type DiffCompareMode = 'prev' | 'current' | 'raw';

const SOFT_MAX_RULES = 50;
const SOFT_MAX_CHARS = 24_000;
const SCOPE_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const RAW_WORKSPACE_ID_RE = /^sp_[A-Za-z0-9_-]+$/i;
const CUSTOM_SCOPE_VALUE = '__custom__';
const SCOPE_ORDER: readonly OntologyMdScope[] = ['personal', 'workspace', 'project'];

type BacklinkItem = {
  sourceId: string;
  sourceTitle: string;
  section: string;
  label: string;
  sourceAnchorId?: string;
};

type FocusTarget = {
  anchorId?: string;
  label?: string;
  section?: string;
  fallbackConcept?: boolean;
  warnIfMissing?: boolean;
  seq: number;
};

type FocusRequest = Omit<FocusTarget, 'seq'>;

type DiffRow =
  | { type: 'ctx' | 'add' | 'del'; oldLine: number | null; newLine: number | null; text: string }
  | { type: 'sep'; omitted: number };

type SaveErrorState = {
  message: string;
  conflict: boolean;
};

type Confirm =
  | {
    kind: 'discard';
    nextId?: string;
    focus?: FocusRequest;
    highlight?: string;
    clearSearch?: boolean;
    back?: boolean;
    create?: boolean;
    createScope?: OntologyMdScope;
  }
  | { kind: 'rollback'; version: number; reviewed: OntologyMdDocument }
  | { kind: 'archive' | 'delete'; reviewed: OntologyMdDocument };

// A push may update the open document while a confirmation or metadata form
// is on screen. Never silently rebase a pending decision onto that new text.
function sameRevision(current: OntologyMdDocument | undefined, reviewed: OntologyMdDocument) {
  return current?.id === reviewed.id
    && current.parsed.meta.version === reviewed.parsed.meta.version
    && current.raw === reviewed.raw;
}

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

function computeLineDiff(oldText: string, newText: string): { hasChanges: boolean; added: number; removed: number; rows: DiffRow[] } {
  const a = String(oldText ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText ?? '').replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
  const rawOps: Array<{ type: 'ctx' | 'add' | 'del'; oldLine: number | null; newLine: number | null; text: string }> = [];
  for (let i = 0; i < start; i += 1) rawOps.push({ type: 'ctx', oldLine: i + 1, newLine: i + 1, text: a[i] });
  const m = endA - start;
  const n = endB - start;
  if (m === 0 && n > 0) {
    for (let j = start; j < endB; j += 1) rawOps.push({ type: 'add', oldLine: null, newLine: j + 1, text: b[j] });
  } else if (n === 0 && m > 0) {
    for (let i = start; i < endA; i += 1) rawOps.push({ type: 'del', oldLine: i + 1, newLine: null, text: a[i] });
  } else if (m > 0 && n > 0 && m * n <= 250_000) {
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i * cols + j] = a[start + i] === b[start + j]
          ? 1 + dp[(i + 1) * cols + (j + 1)]
          : Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[start + i] === b[start + j]) {
        rawOps.push({ type: 'ctx', oldLine: start + i + 1, newLine: start + j + 1, text: a[start + i] });
        i += 1; j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        rawOps.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: a[start + i] });
        i += 1;
      } else {
        rawOps.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: b[start + j] });
        j += 1;
      }
    }
    while (i < m) { rawOps.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: a[start + i] }); i += 1; }
    while (j < n) { rawOps.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: b[start + j] }); j += 1; }
  } else if (m > 0 && n > 0) {
    for (let i = start; i < endA; i += 1) rawOps.push({ type: 'del', oldLine: i + 1, newLine: null, text: a[i] });
    for (let j = start; j < endB; j += 1) rawOps.push({ type: 'add', oldLine: null, newLine: j + 1, text: b[j] });
  }
  for (let i = endA, j = endB; i < a.length && j < b.length; i += 1, j += 1) {
    rawOps.push({ type: 'ctx', oldLine: i + 1, newLine: j + 1, text: a[i] });
  }
  let added = 0;
  let removed = 0;
  const keep = new Uint8Array(rawOps.length);
  for (let idx = 0; idx < rawOps.length; idx += 1) {
    if (rawOps[idx].type === 'ctx') continue;
    if (rawOps[idx].type === 'add') added += 1; else removed += 1;
    for (let k = Math.max(0, idx - 2); k <= Math.min(rawOps.length - 1, idx + 2); k += 1) keep[k] = 1;
  }
  if (!added && !removed) return { hasChanges: false, added: 0, removed: 0, rows: [] };
  const rows: DiffRow[] = [];
  let idx = 0;
  while (idx < rawOps.length) {
    if (keep[idx]) { rows.push(rawOps[idx]); idx += 1; }
    else {
      let end = idx;
      while (end < rawOps.length && !keep[end]) end += 1;
      rows.push({ type: 'sep', omitted: end - idx });
      idx = end;
    }
  }
  return { hasChanges: true, added, removed, rows };
}

function parseOntRefTarget(raw: string): { key: string; anchor?: string } {
  const clean = raw.trim();
  const hashIdx = clean.indexOf('#');
  if (hashIdx < 0) return { key: clean };
  const anchor = clean.slice(hashIdx + 1).trim();
  return { key: clean.slice(0, hashIdx).trim(), ...(anchor ? { anchor } : {}) };
}

function stripFrontmatter(raw: string): string {
  if (!raw.startsWith('---')) return raw;
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(raw);
  return match ? raw.slice(match[0].length) : raw;
}

function extractFrontmatterTitle(raw: string, fallback: string): string {
  if (!raw.startsWith('---')) return fallback;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) return fallback;
  const line = /^title\s*:\s*(.+)$/m.exec(match[1]);
  if (!line) return fallback;
  const trimmed = line[1].trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)) {
    const inner = trimmed.slice(1, -1);
    return (trimmed.startsWith('"')
      ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      : inner.replace(/''/g, "'")).trim() || fallback;
  }
  return trimmed || fallback;
}

function renderHighlightedText(text: string, rawQuery: string): ReactNode {
  const clean = rawQuery.replace(/^(?:适用(?:条件|范围|场景)?|condition)\s*[：:]\s*/i, '').trim();
  if (!clean || !text) return text;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
  if (parts.length === 1) return text;
  return parts.map((part, idx) => (
    idx % 2 === 1
      ? <mark key={idx} className="cognition-ontmd-search-hl">{part}</mark>
      : part
  ));
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function errorCode(cause: unknown): string {
  return String((cause as { code?: unknown } | undefined)?.code || '');
}

function scopeLabel(t: T, scope: OntologyMdSummary['scope']): string {
  if (scope === 'project') return t('cognition.ontmd_scope_project', '项目');
  if (scope === 'workspace') return t('cognition.ontmd_scope_workspace', '工作空间');
  return t('cognition.ontmd_scope_personal', '个人');
}

function actorLabel(t: T, actor: 'user' | 'system' | 'migration'): string {
  if (actor === 'migration') return t('cognition.ontmd_actor_migration', '旧版迁移');
  if (actor === 'system') return t('cognition.ontmd_actor_system', '系统');
  return t('cognition.ontmd_actor_user', '人工');
}

function sectionBadgeLabel(t: T, section?: string): string {
  if (section === 'rule' || section === 'standing_rule' || section === 'ondemand_rule') {
    return t('cognition.ontmd_badge_rule', '规则');
  }
  if (section === 'entity') return t('cognition.ontmd_badge_entity', '实体');
  if (section === 'concept') return t('cognition.ontmd_badge_concept', '概念');
  if (section === 'issue') return t('cognition.ontmd_badge_issue', '待核对');
  return t('cognition.ontmd_sec_ontology', '本体');
}

function formatDate(value: string): string {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toLocaleString() : value;
}

/** Resolve the document id in a Markdown-first deep link without asking the
 * host to guess. `md-rule:<ontology>:<label>` and `md:<ontology>` both target
 * the same document; `mod-` is the legacy module prefix. */
export function deepLink(raw: string | undefined): { id?: string; anchor?: string; concept?: boolean; markdown: boolean } {
  if (!raw) return { markdown: false };
  const trimmed = raw.trim();
  if (!trimmed) return { markdown: false };
  const typed = /^md-(rule|entity|concept):([^:]+):(.+)$/.exec(trimmed);
  if (typed) return { id: typed[2], anchor: typed[3], concept: typed[1] === 'concept', markdown: true };
  if (trimmed.startsWith('md:')) {
    const parsed = parseOntRefTarget(trimmed.slice(3));
    return { id: parsed.key || undefined, ...(parsed.anchor ? { anchor: parsed.anchor } : {}), markdown: true };
  }
  if (trimmed === 'mod-personal') return { id: 'personal', markdown: false };
  if (trimmed.startsWith('mod-')) return { id: trimmed.slice(4), markdown: false };
  const parsed = parseOntRefTarget(trimmed.replace(/^ontology:/i, ''));
  return { id: parsed.key || undefined, ...(parsed.anchor ? { anchor: parsed.anchor } : {}), markdown: false };
}

function inboxItemMatchesOntology(item: InboxItem, ontologyId: string, ontologyTitle?: string): boolean {
  if (item.scan?.target?.kind === 'skill' || item.scan?.targetRecordKind === 'skill') return false;
  for (const rawId of item.assetIds ?? []) {
    const parsed = deepLink(rawId);
    if (parsed.id === ontologyId || rawId === ontologyId || rawId === `mod-${ontologyId}`) return true;
  }
  const modTitle = item.scan?.moduleTitle?.trim();
  if (modTitle && (modTitle === ontologyId || (ontologyTitle && modTitle === ontologyTitle.trim()))) return true;
  return false;
}

function countsText(t: T, item: OntologyMdSummary): string {
  const parts = [
    item.counts.rules ? t('cognition.ontmd_stat_rules', '{n} 规则', { n: item.counts.rules }) : '',
    item.counts.entities ? t('cognition.ontmd_stat_entities', '{n} 实体', { n: item.counts.entities }) : '',
    item.counts.concepts ? t('cognition.ontmd_stat_concepts', '{n} 概念', { n: item.counts.concepts }) : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('cognition.ontmd_empty_meta', '空白模板');
}

function ScopeTargetField({
  id,
  scope,
  value,
  disabled,
  spaces,
  knownProjectIds,
  onChange,
  t,
}: {
  id: string;
  scope: OntologyMdScope;
  value: string;
  disabled: boolean;
  spaces: SpaceItem[];
  knownProjectIds: string[];
  onChange: (next: string) => void;
  t: T;
}) {
  const [customProjectMode, setCustomProjectMode] = useState(false);

  useEffect(() => {
    if (scope !== 'project') setCustomProjectMode(false);
  }, [scope]);

  if (scope === 'workspace' && spaces.length > 0) {
    const hasCurrent = Boolean(value) && spaces.some(space => space.space_id === value);
    const options = [
      { value: '', label: t('cognition.ontmd_scope_workspace_ph', '请选择工作空间') },
      ...spaces.map(space => ({ value: space.space_id, label: space.name.trim() || space.space_id })),
      ...(!hasCurrent && value
        ? [{ value, label: t('cognition.ontmd_scope_workspace_custom', '已关联工作空间（未在列表中）') }]
        : []),
    ];
    return (
      <label htmlFor={id}>
        {t('cognition.ontmd_field_workspace', '所属工作空间')}
        <SharedField
          id={id}
          kind="select"
          value={value}
          required
          disabled={disabled}
          ariaLabel={t('cognition.ontmd_field_workspace', '所属工作空间')}
          onChange={onChange}
          options={options}
        />
        <span className="cognition-ontology-field-hint">
          {t('cognition.ontmd_scope_workspace_hint', '仅在该工作空间内的任务中可见并生效。')}
        </span>
      </label>
    );
  }

  if (scope === 'project' && knownProjectIds.length > 0) {
    const isKnown = Boolean(value) && knownProjectIds.includes(value);
    const showCustomInput = customProjectMode || (Boolean(value) && !isKnown);
    const selectValue = showCustomInput ? CUSTOM_SCOPE_VALUE : value;
    const options = [
      { value: '', label: t('cognition.ontmd_field_scope_id', '所属项目 / 工作空间标识') },
      ...knownProjectIds.map(pid => ({ value: pid, label: pid })),
      { value: CUSTOM_SCOPE_VALUE, label: t('cognition.ontmd_scope_custom', '自定义标识…') },
    ];
    return (
      <div style={{ display: 'grid', gap: 'var(--space-1)' }}>
        <label htmlFor={id}>
          {t('cognition.ontmd_field_scope_id', '所属项目 / 工作空间标识')}
        </label>
        <SharedField
          id={id}
          kind="select"
          value={selectValue}
          required={!showCustomInput}
          disabled={disabled}
          ariaLabel={t('cognition.ontmd_field_scope_id', '所属项目 / 工作空间标识')}
          onChange={next => {
            if (next === CUSTOM_SCOPE_VALUE) {
              setCustomProjectMode(true);
              if (isKnown) onChange('');
            } else {
              setCustomProjectMode(false);
              onChange(next);
            }
          }}
          options={options}
        />
        {showCustomInput && (
          <SharedField
            id={`${id}-custom`}
            value={value}
            required
            disabled={disabled}
            ariaLabel={t('cognition.ontmd_scope_project_custom_placeholder', '输入项目标识')}
            placeholder={t('cognition.ontmd_scope_id_ph', '例如：proj-a 或 workspace-1')}
            attrs={{ maxlength: 120 }}
            onChange={onChange}
          />
        )}
        <span className="cognition-ontology-field-hint">
          {t('cognition.ontmd_scope_id_hint', '填写英文、数字、下划线或连字符，仅匹配该标识的任务可见。')}
        </span>
      </div>
    );
  }

  return (
    <label htmlFor={id}>
      {t('cognition.ontmd_field_scope_id', '所属项目 / 工作空间标识')}
      <SharedField
        id={id}
        value={value}
        required
        disabled={disabled}
        placeholder={t('cognition.ontmd_scope_id_ph', '例如：proj-a 或 workspace-1')}
        attrs={{ maxlength: 120 }}
        onChange={onChange}
      />
      <span className="cognition-ontology-field-hint">
        {t('cognition.ontmd_scope_id_hint', '填写英文、数字、下划线或连字符，仅匹配该标识的任务可见。')}
      </span>
    </label>
  );
}

export function CognitionOntology({ t, accountGeneration, initialRecordId, initialVersion, onBack: _onBack, onOpenSkill, onOpenApproval }: {
  t: T;
  accountGeneration: AccountGeneration;
  initialRecordId?: string;
  initialVersion?: number;
  onBack?: () => void;
  onOpenSkill?: (skillId: string) => void;
  onOpenApproval?: (candidateId?: string) => void;
}) {
  const [items, setItems] = useState<OntologyMdSummary[]>([]);
  const [spaces, setSpaces] = useState<SpaceItem[]>([]);
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [listState, setListState] = useState<ListState>('loading');
  const [listError, setListError] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [activeHighlightQuery, setActiveHighlightQuery] = useState('');
  const [searchResult, setSearchResult] = useState<{ query: string; filter: Filter; hits: OntologyMdSearchHit[]; error?: string }>();
  const searchQuery = search.trim();
  const activeSearch = searchResult?.query === searchQuery && searchResult.filter === filter ? searchResult : undefined;
  const [selectedId, setSelectedId] = useState('');
  const [doc, setDoc] = useState<OntologyMdDocument>();
  const [backlinks, setBacklinks] = useState<BacklinkItem[]>([]);
  const [docState, setDocState] = useState<DocState>('idle');
  const [docError, setDocError] = useState('');
  const [view, setView] = useState<View>('read');
  const [editMode, setEditMode] = useState<EditMode>('split');
  const [tocOpen, setTocOpen] = useState(true);
  const [activeTocId, setActiveTocId] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [previewDraft, setPreviewDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [saveError, setSaveError] = useState<SaveErrorState | null>(null);
  const [focusTarget, setFocusTarget] = useState<FocusTarget>();
  const [versionPreview, setVersionPreview] = useState<{ version: number; markdown: string; prevMarkdown: string; mode: DiffCompareMode }>();
  const [versionBusy, setVersionBusy] = useState<number>();
  const [confirm, setConfirm] = useState<Confirm>();
  const [createOpen, setCreateOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState('');
  const [createDescription, setCreateDescription] = useState('');
  const [createScope, setCreateScope] = useState<OntologyMdScope>('personal');
  const [createScopeId, setCreateScopeId] = useState('');
  const [createAccess, setCreateAccess] = useState<OntologyMdAccess>('owner_only');
  const [createError, setCreateError] = useState('');
  const [metaBaseline, setMetaBaseline] = useState<OntologyMdDocument>();
  const [metaTitle, setMetaTitle] = useState('');
  const [metaDescription, setMetaDescription] = useState('');
  const [metaScope, setMetaScope] = useState<OntologyMdScope>('personal');
  const [metaScopeId, setMetaScopeId] = useState('');
  const [metaAccess, setMetaAccess] = useState<OntologyMdAccess>('task');
  const [metaError, setMetaError] = useState('');

  const mounted = useRef(false);
  const listToken = useRef(0);
  const docToken = useRef(0);
  const inboxToken = useRef(0);
  const focusSeq = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;
  const docCacheRef = useRef<Map<string, OntologyMdDocument>>(new Map());
  const detailRef = useRef<HTMLDivElement>(null);
  const headTitleRef = useRef<HTMLHeadingElement>(null);
  const moreRef = useRef<HTMLDetailsElement>(null);
  const createForm = useRef<HTMLFormElement>(null);
  const metaForm = useRef<HTMLFormElement>(null);
  const backRef = useRef<HTMLSpanElement>(null);
  const writeLock = useRef(false);
  const liveStateRef = useRef({
    dirty: false,
    saving: false,
    busy: false,
    selectedId: '',
    doc: undefined as OntologyMdDocument | undefined,
  });
  liveStateRef.current = { dirty, saving, busy, selectedId, doc };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      listToken.current += 1;
      docToken.current += 1;
      inboxToken.current += 1;
    };
  }, []);

  const queueFocus = useCallback((request?: FocusRequest) => {
    if (!request) {
      setFocusTarget(undefined);
      return;
    }
    setFocusTarget({ ...request, seq: ++focusSeq.current });
  }, []);

  const applyDoc = useCallback((next: OntologyMdDocument, focus?: FocusRequest, nextView: View = 'read') => {
    docCacheRef.current.set(next.id, next);
    setDoc(next);
    setSelectedId(next.id);
    setDraft(next.raw);
    setPreviewDraft(next.raw);
    setDirty(false);
    setDocState('ready');
    setDocError('');
    setView(nextView);
    setMoreOpen(false);
    setSaveError(null);
    queueFocus(focus);
  }, [queueFocus]);

  const openDoc = useCallback(async (
    id: string,
    rawTarget?: string,
    citedVersion?: number,
    explicitFocus?: FocusRequest,
    nextView: View = 'read',
  ) => {
    const token = ++docToken.current;
    const account = accountGeneration.current;
    const current = () => mounted.current && token === docToken.current && account === accountGeneration.current;
    const link = deepLink(rawTarget);
    const derivedFocus: FocusRequest | undefined = explicitFocus ?? (
      link.concept
        ? { label: link.anchor, fallbackConcept: true }
        : link.anchor
          ? { anchorId: link.anchor, label: link.anchor, warnIfMissing: Boolean(link.anchor) }
          : undefined
    );
    setSelectedId(id);
    setDoc(undefined);
    setBacklinks([]);
    setDocState('loading');
    setDocError('');
    setDraft('');
    setPreviewDraft('');
    setDirty(false);
    setView(nextView);
    setMoreOpen(false);
    setSaveError(null);
    setError('');
    setVersionPreview(undefined);
    setVersionBusy(undefined);
    setFocusTarget(undefined);
    if (detailRef.current) detailRef.current.scrollTop = 0;
    try {
      const next = await readOntologyMd(id);
      if (!current()) return;
      if (citedVersion !== undefined && citedVersion !== next.parsed.meta.version) {
        const hasVersion = next.versions.some(entry => entry.version === citedVersion);
        if (hasVersion) {
          try {
            const idx = next.versions.findIndex(entry => entry.version === citedVersion);
            const prevEntry = idx >= 0 && idx + 1 < next.versions.length ? next.versions[idx + 1] : undefined;
            const [markdown, prevMarkdown] = await Promise.all([
              readOntologyMdVersion(id, citedVersion),
              prevEntry
                ? (prevEntry.version === next.parsed.meta.version
                  ? Promise.resolve(next.raw)
                  : readOntologyMdVersion(id, prevEntry.version).catch(() => ''))
                : Promise.resolve(''),
            ]);
            if (!current()) return;
            applyDoc(next, undefined, 'versions');
            setVersionPreview({ version: citedVersion, markdown, prevMarkdown, mode: 'raw' });
            return;
          } catch {
            if (!current()) return;
          }
        }
        applyDoc(next, derivedFocus, 'read');
        setNotice(tRef.current('cognition.ontmd_ver_unavailable_fallback', '未找到 v{n} 快照，已打开当前最新版本。', { n: citedVersion }));
        return;
      }
      applyDoc(next, derivedFocus, nextView);
    } catch (cause) {
      if (!current()) return;
      setDoc(undefined);
      setDocState('error');
      setDocError(errorText(cause));
    }
  }, [accountGeneration, applyDoc]);

  const loadList = useCallback(async (preferred?: string, options?: { preserveNotice?: boolean }) => {
    const token = ++listToken.current;
    const account = accountGeneration.current;
    const current = () => mounted.current && token === listToken.current && account === accountGeneration.current;
    const wanted = preferred !== undefined ? preferred : initialRecordId;
    const link = deepLink(wanted || undefined);
    setListState('loading');
    setListError('');
    setError('');
    if (!options?.preserveNotice) setNotice('');
    try {
      const next = await listOntologyMd(true);
      if (!current()) return;
      setItems(next);
      setListState('ready');
      const hit = link.id ? next.find(item => item.id === link.id || item.title === link.id) : undefined;
      if (hit) {
        setFilter(hit.status === 'archived' ? 'archived' : 'all');
        await openDoc(hit.id, wanted, wanted === initialRecordId ? initialVersion : undefined);
        return;
      }
      if (wanted) {
        setNotice(tRef.current('cognition.ontmd_deeplink_missing', '没有找到这条深链对应的本体，已显示本体列表。'));
      }
      if (next.length) {
        const first = next.find(item => item.status === 'active') ?? next[0];
        setFilter(first.status === 'archived' ? 'archived' : 'all');
        await openDoc(first.id);
      } else {
        setSelectedId('');
        setDoc(undefined);
        setDocState('idle');
      }
    } catch (cause) {
      if (!current()) return;
      setListError(errorText(cause));
      setListState('error');
    }
  }, [accountGeneration, initialRecordId, initialVersion, openDoc]);

  const refreshSpaces = useCallback(async () => {
    const account = accountGeneration.current;
    try {
      const next = await listSpaces();
      if (mounted.current && account === accountGeneration.current) setSpaces(next);
    } catch {
      // Non-fatal: keep fallback labels when spaces.list is unavailable.
    }
  }, [accountGeneration]);

  const refreshInbox = useCallback(async () => {
    const token = ++inboxToken.current;
    const account = accountGeneration.current;
    const next = await readCognitionInbox().catch(() => [] as InboxItem[]);
    if (mounted.current && token === inboxToken.current && account === accountGeneration.current) {
      setInboxItems(next);
    }
  }, [accountGeneration]);

  useEffect(() => {
    void loadList(initialRecordId);
  }, [initialRecordId, loadList]);

  useEffect(() => {
    void refreshSpaces();
  }, [refreshSpaces]);

  useEffect(() => {
    void refreshInbox();
  }, [refreshInbox]);

  useEffect(() => {
    if (!selectedId) return;
    backRef.current?.querySelector('button')?.focus();
  }, [selectedId]);

  // Close the "更多" overflow menu on outside click or Escape.
  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (moreRef.current && event.target instanceof Node && !moreRef.current.contains(event.target)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen]);

  // Debounce live split preview rendering while editing.
  useEffect(() => {
    if (view !== 'edit' || editMode !== 'split') return;
    const timer = window.setTimeout(() => {
      setPreviewDraft(draft);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [draft, editMode, view]);

  // Real-time subscription to ontology & inbox changes pushed from main process (preserving unsaved edits).
  useEffect(() => {
    const subscribe = window.cogseed?.onPushEvent;
    if (typeof subscribe !== 'function') return;
    let timer: number | undefined;
    let pendingOntologySync = false;
    const runSilentSync = async () => {
      const snap = liveStateRef.current;
      if (!mounted.current || snap.saving || snap.busy) return;
      const account = accountGeneration.current;
      try {
        if (snap.dirty && snap.doc) {
          // A notice can coalesce several document ids. Check the editor's
          // original snapshot without replacing its draft or write baseline.
          const fresh = await readOntologyMd(snap.doc.id);
          const latest = liveStateRef.current;
          if (mounted.current && account === accountGeneration.current && latest.dirty
            && !latest.saving && !latest.busy && latest.doc === snap.doc && !sameRevision(fresh, snap.doc)) {
            setSaveError({ conflict: true, message: tRef.current('cognition.ontmd_save_conflict', '文档已经更新，当前草稿保留。') });
          }
          return;
        }
        const nextItems = await listOntologyMd(true);
        const afterList = liveStateRef.current;
        if (!mounted.current || account !== accountGeneration.current || afterList.dirty || afterList.saving || afterList.busy) return;
        setItems(nextItems);
        setListState('ready');
        const currentId = afterList.selectedId;
        if (!currentId) {
          if (nextItems.length) {
            const first = nextItems.find(item => item.status === 'active') ?? nextItems[0];
            await openDoc(first.id);
          }
          return;
        }
        const stillExists = nextItems.some(item => item.id === currentId);
        if (!stillExists) {
          docCacheRef.current.delete(currentId);
          if (nextItems.length) {
            const first = nextItems.find(item => item.status === 'active') ?? nextItems[0];
            await openDoc(first.id);
          } else {
            setSelectedId('');
            setDoc(undefined);
            setDocState('idle');
            setDraft('');
            setPreviewDraft('');
          }
          return;
        }
        const fresh = await readOntologyMd(currentId);
        const afterRead = liveStateRef.current;
        if (
          !mounted.current
          || account !== accountGeneration.current
          || afterRead.dirty
          || afterRead.saving
          || afterRead.busy
          || afterRead.selectedId !== currentId
          || afterRead.doc !== afterList.doc
        ) return;
        docCacheRef.current.set(fresh.id, fresh);
        const prevDoc = afterRead.doc;
        if (
          !prevDoc
          || prevDoc.raw !== fresh.raw
          || prevDoc.parsed.meta.version !== fresh.parsed.meta.version
          || prevDoc.versions.length !== fresh.versions.length
        ) {
          setDoc(fresh);
          setDraft(fresh.raw);
          setPreviewDraft(fresh.raw);
          setDocState('ready');
        }
      } catch {
        // Ignore transient push refresh errors.
      }
    };
    const off = subscribe('cognition:changed', event => {
      if (String(event?.collection ?? '') === 'ontology') pendingOntologySync = true;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const shouldSyncOntology = pendingOntologySync;
        pendingOntologySync = false;
        timer = undefined;
        void refreshInbox();
        if (shouldSyncOntology) void runSilentSync();
      }, 260);
    });
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      if (typeof off === 'function') off();
    };
  }, [accountGeneration, openDoc, refreshInbox]);

  const scrollToOutlineTarget = useCallback((anchorId: string | undefined, label: string): boolean => {
    const cleanLabel = label.replace(/\[\[(?:ontology:|skill:)?([^\]]+)\]\]/gi, '$1').trim();
    const targetKey = anchorId || cleanLabel;
    if (!targetKey) return false;
    const candidates = Array.from(detailRef.current?.querySelectorAll<HTMLElement>('[data-ontmd-anchor],[data-ontmd-heading]') ?? []);
    const hit = (anchorId ? candidates.find(el => el.dataset.ontmdAnchor === anchorId) : undefined)
      ?? (cleanLabel ? candidates.find(el => el.dataset.ontmdHeading === cleanLabel) : undefined)
      ?? (cleanLabel ? candidates.find(el => el.dataset.ontmdHeading?.includes(cleanLabel)) : undefined);
    if (!hit) return false;
    flashElement(hit);
    return true;
  }, []);

  useEffect(() => {
    if (view !== 'read' || !doc || !focusTarget) return;
    const currentFocus = focusTarget;
    const timer = window.setTimeout(() => {
      if (currentFocus.section === 'ontology') {
        flashElement(headTitleRef.current);
        setFocusTarget(undefined);
        return;
      }
      let matched = scrollToOutlineTarget(currentFocus.anchorId, currentFocus.label ?? '');
      if (!matched && currentFocus.fallbackConcept) {
        matched = scrollToOutlineTarget(undefined, tRef.current('cognition.ontmd_sec_concepts', '概念与边界'));
      }
      if (!matched && currentFocus.warnIfMissing && (currentFocus.label || currentFocus.anchorId)) {
        setNotice(tRef.current('cognition.ontmd_jump_anchor_missing', '未在目标本体中找到「{anchor}」章节。', {
          anchor: currentFocus.label || currentFocus.anchorId || '',
        }));
      }
      setFocusTarget(undefined);
    }, 80);
    return () => window.clearTimeout(timer);
  }, [doc, focusTarget, scrollToOutlineTarget, view]);

  useEffect(() => {
    if (view !== 'read' || !doc || items.length <= 1) {
      setBacklinks([]);
      return;
    }
    let active = true;
    const account = accountGeneration.current;
    const targetId = doc.id;
    const targetTitle = doc.parsed.meta.title.trim();
    // A prior host may not send the hint. Only skip confirmed link-free
    // documents; metadata, entity and rule links all need the same resolver.
    const others = items.filter(item => item.id !== targetId && item.mayHaveReferences !== false);
    const matchesTarget = (rawKey?: string) => Boolean(rawKey && (rawKey === targetId || (targetTitle && rawKey === targetTitle)));
    const current = () => active && mounted.current && account === accountGeneration.current;
    void loadOntologyBatch(others, docCacheRef.current, readOntologyMd, current).then(result => {
      if (!current() || !result) return;
      const otherDocs = result.docs;
      const found: BacklinkItem[] = [];
      const seen = new Set<string>();
      const push = (src: OntologyMdDocument, section: string, label: string, sourceAnchorId?: string) => {
        const key = `${src.id}\0${section}\0${label}\0${sourceAnchorId ?? ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        found.push({
          sourceId: src.id,
          sourceTitle: src.parsed.meta.title || src.id,
          section,
          label,
          sourceAnchorId,
        });
      };
      for (const other of otherDocs) {
        if (!other) continue;
        for (const link of other.parsed.meta.links) {
          if (/^skill:/i.test(link.target)) continue;
          const target = link.target.replace(/^ontology:/i, '');
          const parsed = parseOntRefTarget(target);
          if (matchesTarget(parsed.key)) {
            push(other, 'ontology', link.relation || other.parsed.meta.title || other.id);
          }
        }
        for (const ent of other.parsed.entities) {
          for (const rel of ent.relations) {
            if (rel.targetKind === 'ontology' || /^ontology:/i.test(rel.target)) {
              const parsed = parseOntRefTarget(rel.target.replace(/^ontology:/i, ''));
              if (matchesTarget(parsed.key)) push(other, 'entity', ent.name, ent.anchorId);
            }
          }
        }
        for (const rule of other.parsed.rules) {
          for (const rawLink of rule.links) {
            if (/^ontology:/i.test(rawLink)) {
              const parsed = parseOntRefTarget(rawLink.replace(/^ontology:/i, ''));
              if (matchesTarget(parsed.key)) push(other, 'rule', rule.title, rule.anchorId);
            }
          }
        }
      }
      setBacklinks(found);
    });
    return () => { active = false; };
  }, [accountGeneration, doc, items, view]);

  useEffect(() => {
    if (view !== 'versions' || versionPreview?.version === undefined || versionPreview.version !== initialVersion) return;
    detailRef.current?.querySelector('.cognition-ontology-version-preview')?.scrollIntoView({ block: 'nearest' });
  }, [initialVersion, versionPreview, view]);

  const refreshItems = useCallback(async () => {
    const account = accountGeneration.current;
    try {
      const next = await listOntologyMd(true);
      if (mounted.current && account === accountGeneration.current) setItems(next);
    } catch {
      // The current document stays readable; the next refresh retries.
    }
  }, [accountGeneration]);

  const refresh = () => {
    if (dirty || saving || busy) return;
    setActiveHighlightQuery('');
    docCacheRef.current.clear();
    void loadList(selectedId || initialRecordId);
    void refreshSpaces();
    void refreshInbox();
  };

  const requestSelect = useCallback((id: string, focus?: FocusRequest, highlight?: string, clearSearch?: boolean) => {
    if (dirty) {
      setConfirm({ kind: 'discard', nextId: id, focus, highlight, clearSearch });
      return;
    }
    if (clearSearch) setSearch('');
    setActiveHighlightQuery(highlight ?? '');
    setNotice('');
    if (id === selectedId) {
      setView('read');
      setMoreOpen(false);
      if (focus) queueFocus(focus);
      return;
    }
    void openDoc(id, undefined, undefined, focus, 'read');
  }, [dirty, openDoc, queueFocus, selectedId]);

  const openInlineOntologyRef = useCallback((rawTarget: string) => {
    const parsed = parseOntRefTarget(rawTarget.replace(/^ontology:/i, ''));
    if (!parsed.key) return;
    const hit = items.find(item => item.id === parsed.key || item.title === parsed.key);
    if (!hit) {
      setNotice(tRef.current('cognition.ontmd_jump_target_missing', '未找到目标本体「{target}」，可能已被删除或停用。', { target: parsed.key }));
      return;
    }
    const focus: FocusRequest | undefined = parsed.anchor
      ? { anchorId: parsed.anchor, label: parsed.anchor, warnIfMissing: true }
      : undefined;
    requestSelect(hit.id, focus);
  }, [items, requestSelect]);

  const handleGraphOpenModule = useCallback((ontologyId: string) => {
    if (!ontologyId) return;
    setActiveHighlightQuery('');
    setNotice('');
    if (ontologyId === selectedId) return;
    void openDoc(ontologyId, undefined, undefined, undefined, 'graph');
  }, [openDoc, selectedId]);

  const handleGraphJump = useCallback((payload: GraphJumpPayload) => {
    if (payload.kind === 'skill') {
      onOpenSkill?.(payload.skillId);
      return;
    }
    if (payload.kind === 'ontology') {
      const hit = items.find(item => item.id === payload.ontologyId || item.title === payload.ontologyId);
      if (!hit) {
        setNotice(tRef.current('cognition.ontmd_jump_target_missing', '未找到目标本体「{target}」，可能已被删除或停用。', { target: payload.ontologyId }));
        return;
      }
      setActiveHighlightQuery('');
      setNotice('');
      const focus: FocusRequest | undefined = payload.anchor
        ? { anchorId: payload.anchor, label: payload.anchor, warnIfMissing: true }
        : undefined;
      if (hit.id === selectedId) {
        setView('read');
        if (focus) queueFocus(focus);
      } else {
        void openDoc(hit.id, undefined, undefined, focus, 'read');
      }
      return;
    }
    const focus: FocusRequest = {
      anchorId: payload.anchorId,
      label: payload.label,
      fallbackConcept: payload.nodeKind === 'concept',
    };
    setActiveHighlightQuery('');
    setNotice('');
    if (payload.ontologyId === selectedId) {
      setView('read');
      queueFocus(focus);
    } else {
      void openDoc(payload.ontologyId, undefined, undefined, focus, 'read');
    }
  }, [items, onOpenSkill, openDoc, queueFocus, selectedId]);

  const edit = () => {
    if (!doc || doc.parsed.meta.status === 'archived' || busy) return;
    setActiveHighlightQuery('');
    setDraft(doc.raw);
    setPreviewDraft(doc.raw);
    setDirty(false);
    setSaveError(null);
    setMoreOpen(false);
    setView('edit');
  };

  const cancelEdit = () => {
    if (!doc) return;
    if (dirty) setConfirm({ kind: 'discard' });
    else { setDraft(doc.raw); setPreviewDraft(doc.raw); setDirty(false); setSaveError(null); setView('read'); }
  };

  const copyMarkdown = async (overrideText?: string) => {
    const content = overrideText ?? (view === 'edit' ? draft : (doc?.raw ?? ''));
    if (!content) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(content);
      setNotice(t('cognition.ontmd_copied_toast', '已复制 ONTOLOGY.md 内容。'));
    } catch {
      setError(t('cognition.ontmd_copy_failed', '复制失败，请手动选中复制。'));
    }
  };

  const save = async () => {
    if (!doc || saving || busy || !dirty || writeLock.current) return;
    writeLock.current = true;
    const account = accountGeneration.current;
    const markdown = draft;
    setSaving(true);
    setSaveError(null);
    setError('');
    try {
      const next = await saveOntologyMd(doc, markdown);
      if (!mounted.current || account !== accountGeneration.current) return;
      applyDoc(next);
      setNotice(t('cognition.ontmd_saved_toast', '已保存并生成新版本。', { version: next.parsed.meta.version }));
      await refreshItems();
    } catch (cause) {
      if (!mounted.current || account !== accountGeneration.current) return;
      const code = errorCode(cause);
      const rawMsg = errorText(cause);
      const conflict = code === 'version_conflict' || /version/i.test(rawMsg);
      const scopeChanged = code === 'scope_changed';
      setSaveError({
        conflict,
        message: conflict
          ? t('cognition.ontmd_save_conflict', '文档已被其他操作更新；当前草稿保留。请重新读取最新版本后再保存。')
          : scopeChanged
            ? t('cognition.ontmd_save_scope_changed', '不能在正文中直接修改适用范围、可见性或停用状态；请通过「更多 → 编辑本体名称与权限」调整。')
            : (rawMsg || t('cognition.ontmd_save_failed', '保存失败，请重试。')),
      });
    } finally {
      writeLock.current = false;
      if (mounted.current && account === accountGeneration.current) setSaving(false);
    }
  };

  const reloadDoc = async () => {
    if (!doc) return;
    await openDoc(doc.id);
    await refreshItems();
  };

  const lifecycle = async (intent: 'archive' | 'restore') => {
    if (!doc || busy || writeLock.current) return;
    writeLock.current = true;
    const account = accountGeneration.current;
    setBusy(true);
    setError('');
    try {
      const next = await setOntologyMdLifecycle(doc, intent);
      if (!mounted.current || account !== accountGeneration.current) return;
      applyDoc(next);
      setFilter(intent === 'archive' ? 'archived' : 'all');
      setNotice(intent === 'archive'
        ? t('cognition.ontmd_archived_toast', '已停用本体。')
        : t('cognition.ontmd_restored_toast', '已恢复启用。'));
      await refreshItems();
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setError(errorText(cause));
    } finally {
      writeLock.current = false;
      if (mounted.current && account === accountGeneration.current) setBusy(false);
    }
  };

  const removeDoc = async () => {
    if (!doc || busy || writeLock.current) return;
    writeLock.current = true;
    const account = accountGeneration.current;
    const targetDoc = doc;
    setBusy(true);
    setError('');
    try {
      await deleteOntologyMd(targetDoc);
      if (!mounted.current || account !== accountGeneration.current) return;
      docCacheRef.current.delete(targetDoc.id);
      setSelectedId('');
      setDoc(undefined);
      setBacklinks([]);
      setDraft('');
      setPreviewDraft('');
      setDirty(false);
      setVersionPreview(undefined);
      setView('read');
      setNotice(t('cognition.ontmd_deleted_toast', '已删除本体。'));
      await loadList('', { preserveNotice: true });
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setError(errorText(cause));
    } finally {
      writeLock.current = false;
      if (mounted.current && account === accountGeneration.current) setBusy(false);
    }
  };

  const inspectVersion = async (version: number) => {
    if (!doc || versionBusy !== undefined) return;
    if (versionPreview?.version === version) { setVersionPreview(undefined); return; }
    const account = accountGeneration.current;
    const token = docToken.current;
    const current = () => mounted.current && account === accountGeneration.current && token === docToken.current;
    setVersionBusy(version);
    setError('');
    try {
      const idx = doc.versions.findIndex(entry => entry.version === version);
      const prevEntry = idx >= 0 && idx + 1 < doc.versions.length ? doc.versions[idx + 1] : undefined;
      const [markdown, prevMarkdown] = await Promise.all([
        readOntologyMdVersion(doc.id, version),
        prevEntry
          ? (prevEntry.version === doc.parsed.meta.version
            ? Promise.resolve(doc.raw)
            : readOntologyMdVersion(doc.id, prevEntry.version).catch(() => ''))
          : Promise.resolve(''),
      ]);
      if (current()) setVersionPreview({ version, markdown, prevMarkdown, mode: 'raw' });
    } catch (cause) {
      if (current()) setError(errorText(cause));
    } finally {
      if (current()) setVersionBusy(undefined);
    }
  };

  const rollback = async (version: number) => {
    if (!doc || busy || writeLock.current) return;
    writeLock.current = true;
    const account = accountGeneration.current;
    setBusy(true);
    setError('');
    try {
      const next = await rollbackOntologyMd(doc, version);
      if (!mounted.current || account !== accountGeneration.current) return;
      applyDoc(next);
      setNotice(t('cognition.ontmd_rollback_done', '已退回到 v{n}。', { n: version }));
      void refreshItems();
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setError(errorText(cause));
    } finally {
      writeLock.current = false;
      if (mounted.current && account === accountGeneration.current) setBusy(false);
    }
  };

  const resetCreate = (defaultScope: OntologyMdScope = 'personal') => {
    setCreateTitle('');
    setCreateDescription('');
    setCreateScope(defaultScope);
    setCreateScopeId(defaultScope === 'workspace' && spaces.length === 1 ? spaces[0].space_id : '');
    setCreateAccess('owner_only');
    setCreateError('');
    setCreateOpen(true);
  };

  const openCreate = (defaultScope: OntologyMdScope = 'personal') => {
    void refreshSpaces();
    if (dirty) { setConfirm({ kind: 'discard', create: true, createScope: defaultScope }); return; }
    resetCreate(defaultScope);
  };

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || writeLock.current) return;
    if (!createTitle.trim()) {
      setCreateError(t('cognition.ontmd_title_required', '请填写本体名称。'));
      return;
    }
    const needsScopeId = createScope === 'workspace' || createScope === 'project';
    const rawScopeId = needsScopeId ? createScopeId.trim() : '';
    if (needsScopeId && !rawScopeId) {
      setCreateError(t('cognition.ontmd_scope_id_required', '请填写所属项目或工作空间标识。'));
      return;
    }
    if (rawScopeId && !SCOPE_ID_RE.test(rawScopeId)) {
      setCreateError(t('cognition.ontmd_scope_id_invalid', '范围标识只能包含英文、数字、下划线或连字符。'));
      return;
    }
    writeLock.current = true;
    const account = accountGeneration.current;
    setBusy(true);
    setCreateError('');
    try {
      const next = await createOntologyMd({
        title: createTitle.trim(),
        description: createDescription.trim(),
        scope: createScope,
        ...(rawScopeId ? { scopeId: rawScopeId } : {}),
        access: createAccess,
      });
      if (!mounted.current || account !== accountGeneration.current) return;
      setCreateOpen(false);
      setFilter('all');
      setSearch('');
      setActiveHighlightQuery('');
      applyDoc(next);
      setNotice(t('cognition.ontmd_created_toast', '已创建本体。'));
      await refreshItems();
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setCreateError(errorText(cause));
    } finally {
      writeLock.current = false;
      if (mounted.current && account === accountGeneration.current) setBusy(false);
    }
  };

  const openEditMeta = () => {
    if (!doc || doc.parsed.meta.status !== 'active' || busy || saving) return;
    void refreshSpaces();
    setMoreOpen(false);
    setMetaTitle(doc.parsed.meta.title);
    setMetaDescription(doc.parsed.meta.description);
    setMetaScope(doc.parsed.meta.scope);
    setMetaScopeId(doc.parsed.meta.scopeId ?? '');
    setMetaAccess(doc.parsed.meta.access);
    setMetaError('');
    setMetaBaseline(doc);
  };

  const saveMeta = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!doc || busy || saving || writeLock.current) return;
    if (!metaBaseline || !sameRevision(doc, metaBaseline)) {
      setMetaError(t('cognition.ontmd_save_conflict', '文档已被其他操作更新，请刷新后再试。'));
      return;
    }
    const cleanTitle = metaTitle.trim();
    if (!cleanTitle) {
      setMetaError(t('cognition.ontmd_title_required', '请填写本体名称。'));
      return;
    }
    const needsScopeId = metaScope === 'workspace' || metaScope === 'project';
    const rawScopeId = needsScopeId ? metaScopeId.trim() : '';
    if (needsScopeId && !rawScopeId) {
      setMetaError(t('cognition.ontmd_scope_id_required', '请填写所属项目或工作空间标识。'));
      return;
    }
    if (rawScopeId && !SCOPE_ID_RE.test(rawScopeId)) {
      setMetaError(t('cognition.ontmd_scope_id_invalid', '范围标识只能包含英文、数字、下划线或连字符。'));
      return;
    }
    writeLock.current = true;
    const account = accountGeneration.current;
    const preserveView: View = view === 'graph' || view === 'tar' ? view : 'read';
    setBusy(true);
    setMetaError('');
    try {
      const next = await mutateOntologyMd(doc, {
        kind: 'updateMeta',
        title: cleanTitle,
        description: metaDescription.trim(),
        scope: metaScope,
        scopeId: rawScopeId,
        access: metaAccess,
      });
      if (!mounted.current || account !== accountGeneration.current) return;
      setMetaBaseline(undefined);
      applyDoc(next, undefined, preserveView);
      setNotice(t('cognition.ontmd_meta_saved', '已更新本体信息。'));
      await refreshItems();
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) {
        const code = errorCode(cause);
        setMetaError(code === 'version_conflict'
          ? t('cognition.ontmd_save_conflict', '文档已被其他操作更新；请刷新后再试。')
          : code === 'scope_changed'
            ? t('cognition.ontmd_meta_scope_locked', '此本体的适用范围与任务可见性受保护，无法修改。')
            : errorText(cause));
      }
    } finally {
      writeLock.current = false;
      if (mounted.current && account === accountGeneration.current) setBusy(false);
    }
  };

  const confirmAction = async () => {
    const action = confirm;
    if (!action || writeLock.current) return;
    setConfirm(undefined);
    if (action.kind === 'discard') {
      setDirty(false);
      setSaveError(null);
      setView('read');
      setNotice('');
      if (action.clearSearch) setSearch('');
      setActiveHighlightQuery(action.highlight ?? '');
      if (action.back) {
        closeDetail();
        return;
      }
      setDraft(doc?.raw ?? '');
      setPreviewDraft(doc?.raw ?? '');
      if (action.create) {
        resetCreate(action.createScope ?? 'personal');
        return;
      }
      if (action.nextId) {
        if (action.nextId === selectedId) {
          if (action.focus) queueFocus(action.focus);
          return;
        }
        if (items.some(item => item.id === action.nextId)) {
          await openDoc(action.nextId, undefined, undefined, action.focus, 'read');
        } else {
          setNotice(t('cognition.ontmd_jump_target_missing', '未找到目标本体「{target}」，可能已被删除或停用。', { target: action.nextId }));
        }
      }
      return;
    }
    if (!sameRevision(doc, action.reviewed)) {
      setError(t('cognition.inbox_error_version_conflict', '此文档已经更新，请重新核对。'));
      return;
    }
    if (action.kind === 'rollback') { await rollback(action.version); return; }
    if (action.kind === 'delete') { await removeDoc(); return; }
    await lifecycle('archive');
  };

  useEffect(() => {
    if (!searchQuery) return;
    let current = true;
    const account = accountGeneration.current;
    const timer = window.setTimeout(() => {
      void searchOntologyMdHits(searchQuery, filter === 'archived').then(hits => {
        if (current && account === accountGeneration.current) setSearchResult({ query: searchQuery, filter, hits });
      }, cause => {
        if (current && account === accountGeneration.current) {
          setSearchResult({ query: searchQuery, filter, hits: [], error: errorText(cause) });
        }
      });
    }, 200);
    return () => { current = false; window.clearTimeout(timer); };
  }, [accountGeneration, filter, items, searchQuery]);

  const spaceNameById = useMemo(
    () => new Map(spaces.map(space => [space.space_id, space.name.trim() || space.space_id])),
    [spaces],
  );
  const knownProjectIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.scope === 'project' && item.scopeId) set.add(item.scopeId);
    }
    return Array.from(set).sort();
  }, [items]);
  const resolveScopeDetailLabel = useCallback((scope: OntologyMdScope, scopeId?: string): string | undefined => {
    if (!scopeId) return undefined;
    if (scope === 'workspace') {
      const resolved = spaceNameById.get(scopeId);
      if (resolved) return resolved;
      return RAW_WORKSPACE_ID_RE.test(scopeId) ? undefined : scopeId;
    }
    if (scope === 'project') return spaceNameById.get(scopeId) ?? scopeId;
    return undefined;
  }, [spaceNameById]);

  const activeItems = useMemo(() => items.filter(item => item.status === 'active'), [items]);
  const archivedItems = useMemo(() => items.filter(item => item.status === 'archived'), [items]);
  const scopedPool = useMemo(() => (
    filter === 'archived' ? archivedItems : activeItems
  ), [activeItems, archivedItems, filter]);
  const scopedIds = useMemo(() => new Set(scopedPool.map(item => item.id)), [scopedPool]);
  const filteredSearchHits = useMemo(() => (
    (activeSearch?.hits ?? []).filter(hit => scopedIds.has(hit.ontologyId))
  ), [activeSearch, scopedIds]);
  const activeHitIds = useMemo(() => new Set(filteredSearchHits.map(hit => hit.ontologyId)), [filteredSearchHits]);
  const visibleItems = useMemo(() => scopedPool.filter(item => (
    !searchQuery
    || activeHitIds.has(item.id)
    || [item.title, item.description, item.id, scopeLabel(t, item.scope), resolveScopeDetailLabel(item.scope, item.scopeId) ?? '']
      .some(value => value.toLocaleLowerCase().includes(searchQuery.toLocaleLowerCase()))
  )), [activeHitIds, resolveScopeDetailLabel, scopedPool, searchQuery, t]);

  const groupedVisibleItems = useMemo(() => {
    if (filter !== 'all') return [];
    return SCOPE_ORDER
      .map(scope => ({
        scope,
        items: visibleItems.filter(item => item.scope === scope),
      }))
      .filter(group => group.items.length > 0);
  }, [filter, visibleItems]);

  const docHeadings = useMemo(
    () => (doc?.parsed.body ? extractMarkdownHeadings(doc.parsed.body) : []),
    [doc?.parsed.body],
  );
  const pendingForDoc = useMemo(() => {
    if (!doc) return [];
    return inboxItems.filter(item => inboxItemMatchesOntology(item, doc.id, doc.parsed.meta.title));
  }, [doc, inboxItems]);

  useEffect(() => {
    setActiveTocId(docHeadings[0]?.id ?? '');
  }, [doc?.id, docHeadings]);

  useEffect(() => {
    const container = detailRef.current;
    if (!container || view !== 'read' || !tocOpen || !docHeadings.length) return;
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
  }, [doc?.id, docHeadings.length, tocOpen, view]);

  const scrollToTocHeading = useCallback((headingId: string) => {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(headingId)
      : headingId.replace(/[^a-zA-Z0-9_-]/g, '');
    const target = detailRef.current?.querySelector<HTMLElement>(`[data-ontmd-toc-id="${escaped}"]`) ?? null;
    if (!target) return;
    setActiveTocId(headingId);
    flashElement(target);
  }, []);

  const closeDetail = () => {
    if (busy || saving) return;
    docToken.current += 1;
    setSelectedId('');
    setDoc(undefined);
    setDocState('idle');
    setView('read');
    setMoreOpen(false);
    setDraft('');
    setPreviewDraft('');
    setDirty(false);
    setSaveError(null);
    setNotice('');
    setActiveHighlightQuery('');
  };
  const backToList = () => {
    if (dirty) { setConfirm({ kind: 'discard', back: true }); return; }
    closeDetail();
  };
  const isOverVolume = Boolean(doc && (doc.parsed.rules.length > SOFT_MAX_RULES || doc.raw.length > SOFT_MAX_CHARS));
  const scopeDetail = doc ? resolveScopeDetailLabel(doc.parsed.meta.scope, doc.parsed.meta.scopeId) : undefined;

  const renderIndexRow = (item: OntologyMdSummary) => {
    const itemScopeName = resolveScopeDetailLabel(item.scope, item.scopeId);
    const metaParts = [
      countsText(t, item),
      filter === 'archived'
        ? (itemScopeName ? `${scopeLabel(t, item.scope)} · ${itemScopeName}` : scopeLabel(t, item.scope))
        : (itemScopeName ?? ''),
      item.access === 'owner_only' ? t('cognition.ontmd_private_short', '仅自己') : '',
      item.status === 'archived' ? t('cognition.ontmd_filter_archived', '已停用') : '',
    ].filter(Boolean);
    return (
      <button
        key={item.id}
        type="button"
        className={`cognition-index-row cognition-ontology-index-row${selectedId === item.id ? ' is-selected' : ''}`}
        data-ontology-md-id={item.id}
        aria-current={selectedId === item.id ? 'true' : undefined}
        disabled={busy || saving}
        onClick={() => requestSelect(item.id)}
      >
        <span className="cognition-ontology-row-top">
          <span className="cognition-ontology-row-title">{item.title}</span>
          <span className="cognition-ontology-row-ver">v{item.version}</span>
        </span>
        <span className="cognition-ontology-row-meta">{metaParts.join(' · ')}</span>
      </button>
    );
  };

  const showTocAside = view === 'read' && Boolean(doc) && docState === 'ready' && tocOpen && docHeadings.length > 0;

  return <section className="cognition-ontology" data-cognition-ontology-md>
    {listState === 'loading' && <p className="state-row cognition-ontology-state" role="status" data-ontology-md-list-status="loading">
      <Icon name="loader" />{t('common.loading', '加载中…')}</p>}
    {listState === 'error' && <div className="state-card plugin-error cognition-ontology-state" role="alert" data-ontology-md-list-status="error">
      <Icon name="x-circle" /><div><strong>{t('cognition.ontmd_load_failed', '本体列表暂时无法读取。')}</strong><p>{listError}</p></div>
      <SharedButton role="ghost" label={t('rendererNext.retry', '重试')} className="text-button"
        onClick={() => void loadList(initialRecordId)} />
    </div>}
    {notice && <p className="cognition-ontology-notice" role="status" data-ontology-md-notice>{notice}</p>}
    {error && <p className="plugin-install-error cognition-ontology-top-error" role="alert" data-ontology-md-error>{error}</p>}

    {listState === 'ready' && !items.length && <div className="empty-thread" data-ontology-md-list-status="empty">
      <Icon name="book-open" />
      <h3>{t('cognition.ontmd_empty_title', '还没有本体')}</h3>
      <p>{t('cognition.ontmd_empty_desc', '本体以真实 Markdown 文档存放，清晰表达概念边界、实体关系与规则；系统会按适用条件自动调度，无需手动维护常驻开关。')}</p>
      <SharedButton role="primary" label={t('cognition.ontmd_create_btn', '创建本体')} className="primary-button"
        icon="plus" onClick={() => openCreate('personal')} attrs={{ 'data-ontology-md-create-empty': '', 'data-ontology-md-create': '' }} />
    </div>}

    {listState === 'ready' && items.length > 0 && <CognitionSplitShell
      storageKey="cognition-ontology"
      defaultLeftWidth={264}
      minLeftWidth={220}
      maxLeftWidth={380}
      className="cognition-ontology-shell"
      hasSelection={Boolean(selectedId)}
      selectionAttrName="data-ontology-md-has-selection"
      left={
        <nav className="cognition-ontology-index" aria-label={t('cognition.tab_ontology', '本体')}>
          <div className="cognition-index-bar">
            <SharedField id="ontology-md-search" type="search" className="cognition-workspace-search" value={search}
              attrs={{
                'aria-label': t('cognition.ontmd_search_ph', '搜索本体、规则或概念…'),
                'data-ontology-md-search': '',
                maxlength: 200,
              }}
              placeholder={t('cognition.ontmd_search_short_ph', '搜索本体或规则…')}
              onChange={setSearch} />
            <button type="button" className="icon-button" disabled={busy || saving} onClick={() => openCreate('personal')}
              title={t('cognition.ontmd_create_btn', '创建本体')} aria-label={t('cognition.ontmd_create_btn', '创建本体')}
              data-ontology-md-create="">
              <Icon name="plus" />
            </button>
            <button type="button" className="icon-button" disabled={listState !== 'ready' || dirty || saving || busy}
              onClick={refresh} title={t('common.refresh', '刷新')} aria-label={t('common.refresh', '刷新')}
              data-ontology-md-refresh="">
              <Icon name="refresh" />
            </button>
          </div>

          <div className="cognition-index-scroll">
            {activeSearch?.error && <p role="alert" className="plugin-install-error cognition-ontology-index-msg">{activeSearch.error}</p>}
            {searchQuery && !activeSearch && <p role="status" className="section-empty cognition-ontology-index-msg">{t('common.loading', '加载中…')}</p>}
            {searchQuery && activeSearch && filteredSearchHits.length > 0 && <div className="cognition-ontology-search-hits" data-ontology-md-search-hits>
              {filteredSearchHits.slice(0, 50).map((hit, idx) => <button
                key={`${hit.ontologyId}:${hit.anchorId ?? hit.title ?? idx}`}
                type="button"
                className="cognition-ontology-search-hit"
                data-ontology-md-search-hit={hit.ontologyId}
                onClick={() => {
                  const focus: FocusRequest = hit.section === 'ontology'
                    ? { section: 'ontology' }
                    : { anchorId: hit.anchorId, label: hit.title, fallbackConcept: hit.section === 'concept' };
                  requestSelect(hit.ontologyId, focus, searchQuery, true);
                }}
              >
                <div className="cognition-ontology-search-hit-head">
                  <span>{hit.ontologyTitle || hit.ontologyId}</span>
                  {hit.section && <span>{sectionBadgeLabel(t, hit.section)}</span>}
                </div>
                {hit.title && <strong>{hit.title}</strong>}
                {hit.snippet && <p>{hit.snippet}</p>}
              </button>)}
            </div>}
            {!visibleItems.length && (!searchQuery || activeSearch) && <p className="section-empty cognition-ontology-index-msg" data-ontology-md-list-empty>
              {search.trim() ? t('cognition.ontmd_search_empty', '没有找到匹配内容')
                : filter === 'archived' ? t('cognition.ontmd_archived_empty', '没有已停用的本体')
                  : t('cognition.ontmd_list_empty', '还没有本体，点上方 + 创建一个')}
            </p>}
            {filter === 'all'
              ? groupedVisibleItems.map(group => (
                <div key={group.scope} className="cognition-ontology-index-group">
                  <div className="cognition-index-group-label">{scopeLabel(t, group.scope)}</div>
                  {group.items.map(renderIndexRow)}
                </div>
              ))
              : visibleItems.map(renderIndexRow)}
          </div>

          <div className="cognition-ontology-index-foot" role="group" aria-label={t('cognition.tab_ontology', '本体')}>
            <button
              type="button"
              className={`cognition-ontology-foot-toggle${filter === 'all' ? ' is-active' : ''}`}
              aria-pressed={filter === 'all'}
              data-ontology-md-filter="all"
              onClick={() => setFilter('all')}
            >
              {t('cognition.ontmd_filter_all', '全部')} <span className="cognition-ontology-foot-count">{activeItems.length}</span>
            </button>
            <span className="cognition-meta-sep" aria-hidden="true">·</span>
            <button
              type="button"
              className={`cognition-ontology-foot-toggle${filter === 'archived' ? ' is-active' : ''}`}
              aria-pressed={filter === 'archived'}
              data-ontology-md-filter="archived"
              onClick={() => setFilter('archived')}
            >
              {t('cognition.ontmd_filter_archived', '已停用')} <span className="cognition-ontology-foot-count">{archivedItems.length}</span>
            </button>
          </div>
        </nav>
      }
      right={
        <div ref={detailRef} className={`cognition-ontology-detail${view === 'graph' ? ' is-graph' : ''}`} data-ontology-md-detail>
          {selectedId && <SharedButton role="ghost" label={t('cognition.ontmd_back_list', '返回本体列表')} className="text-button recall-kstar-back"
            icon="chevron-left" onClick={backToList} hostRef={backRef} attrs={{ 'data-ontology-md-back-to-list': '' }} />}
          {docState === 'loading' && <p className="state-row" role="status"><Icon name="loader" />{t('common.loading', '加载中…')}</p>}
          {docState === 'error' && <div className="state-card plugin-error" role="alert" data-ontology-md-doc-status="error">
            <Icon name="x-circle" /><div><strong>{t('cognition.ontmd_read_failed', '本体文档暂时无法读取。')}</strong><p>{docError}</p></div>
            <SharedButton role="ghost" label={t('rendererNext.retry', '重试')} className="text-button"
              onClick={() => {
                const pinned = selectedId === deepLink(initialRecordId).id;
                void openDoc(selectedId, pinned ? initialRecordId : undefined, pinned ? initialVersion : undefined);
              }} />
          </div>}
          {docState === 'idle' && !selectedId && <p className="section-empty" data-ontology-md-select>
            {t('cognition.ontmd_select', '选择一个本体查看 Markdown 文档。')}
          </p>}
          {doc && docState === 'ready' && <>
            {doc.parsed.meta.status === 'archived' && <div className="cognition-ontology-banner" data-ontology-md-archived>
              <div><strong>{t('cognition.ontmd_archived_banner', '此本体已停用')}</strong>
                <p>{t('cognition.ontmd_archived_banner_desc', '停用后不再注入对话或被检索，所有历史快照仍保留，可随时恢复。')}</p></div>
              <SharedButton role="primary" label={t('cognition.ontmd_restore_btn', '恢复启用')} className="primary-button"
                disabled={busy} onClick={() => void lifecycle('restore')} attrs={{ 'data-ontology-md-restore': '' }} />
            </div>}

            <div className={`cognition-ontology-doc-shell${view === 'graph' ? ' is-graph' : ''}`} data-ontology-md-paper>
              <header className="cognition-ontology-doc-head">
                <div className="cognition-ontology-head-top">
                  <div className="cognition-meta-line">
                    <span>{scopeLabel(t, doc.parsed.meta.scope)}</span>
                    {scopeDetail && <>
                      <span className="cognition-meta-sep" aria-hidden="true">·</span>
                      <span data-ontology-md-scope-name>{scopeDetail}</span>
                    </>}
                    <span className="cognition-meta-sep" aria-hidden="true">·</span>
                    <span>{doc.parsed.meta.access === 'owner_only'
                      ? t('cognition.ontmd_access_private', '仅自己可见')
                      : t('cognition.ontmd_access_task', '可在任务中使用')}</span>
                    <span className="cognition-meta-sep" aria-hidden="true">·</span>
                    <span className="cognition-ontology-meta-ver">v{doc.parsed.meta.version}</span>
                    {isOverVolume && <>
                      <span className="cognition-meta-sep" aria-hidden="true">·</span>
                      <span
                        className="cognition-ontology-volume-note"
                        title={t('cognition.ontmd_volume_hint', '单份本体体量较大（规则超过 50 条或字符超过 24,000），建议按主题拆分为多份通过双链互联的文档以保持可读性与注入效率。')}
                        data-ontology-md-volume-pill
                      >
                        {t('cognition.ontmd_volume_pill', '体量较大 · 建议拆分')}
                      </span>
                    </>}
                    {pendingForDoc.length > 0 && onOpenApproval && <>
                      <span className="cognition-meta-sep" aria-hidden="true">·</span>
                      <button
                        type="button"
                        className="cognition-ontology-pending-link"
                        data-ontology-md-pending-link=""
                        disabled={dirty || busy || saving}
                        onClick={() => onOpenApproval(pendingForDoc[0]?.id)}
                      >
                        {t('cognition.ontmd_pending_link', '{n} 条待审批变更', { n: pendingForDoc.length })} →
                      </button>
                    </>}
                  </div>

                  <div className="cognition-ontology-actions">
                    {view !== 'edit' && <>
                      <div className="cognition-ontology-view-switch" role="tablist" aria-label={t('cognition.ontmd_view_switch', '本体视图切换')}>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={view === 'read'}
                          className={`cognition-ontology-view-tab${view === 'read' ? ' is-active' : ''}`}
                          disabled={busy || saving}
                          data-ontology-md-view="read"
                          onClick={() => { setView('read'); setVersionPreview(undefined); setMoreOpen(false); }}
                        >
                          {t('cognition.ontmd_tab_doc', '文档')}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={view === 'graph'}
                          className={`cognition-ontology-view-tab${view === 'graph' ? ' is-active' : ''}`}
                          disabled={busy || saving}
                          data-ontology-md-view="graph"
                          onClick={() => { setView('graph'); setMoreOpen(false); }}
                        >
                          {t('cognition.ontmd_tab_graph', '关系图')}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={view === 'versions'}
                          className={`cognition-ontology-view-tab${view === 'versions' ? ' is-active' : ''}`}
                          disabled={busy || saving}
                          data-ontology-md-versions=""
                          onClick={() => { setView('versions'); setVersionPreview(undefined); setMoreOpen(false); }}
                        >
                          {t('cognition.ontmd_versions_title', '版本历史')}
                        </button>
                      </div>

                      {doc.parsed.meta.status === 'active' && (
                        <button
                          type="button"
                          className="text-button"
                          data-ontology-md-edit=""
                          disabled={busy || saving}
                          onClick={() => { setMoreOpen(false); edit(); }}
                        >
                          {t('common.edit', '编辑')}
                        </button>
                      )}

                      <details ref={moreRef} className="cognition-ontology-more-wrap" open={moreOpen}
                        onToggle={event => setMoreOpen(event.currentTarget.open)}>
                        <summary className="text-button" aria-label={t('common.more', '更多')}>
                          {t('common.more', '更多')}
                        </summary>
                        <div className="cognition-ontology-more-menu" role="menu">
                          {doc.parsed.meta.status === 'active' && (
                            <button type="button" role="menuitem" className="cognition-ontology-more-item"
                              data-ontology-md-edit-meta="" disabled={busy || saving}
                              onClick={openEditMeta}>
                              {t('cognition.ontmd_edit_meta_title', '编辑本体名称与权限')}
                            </button>
                          )}
                          <button type="button" role="menuitem" className="cognition-ontology-more-item"
                            data-ontology-md-tar="" disabled={busy || saving}
                            onClick={() => { setView(view === 'tar' ? 'read' : 'tar'); setMoreOpen(false); }}>
                            {view === 'tar' ? t('cognition.ontmd_view_prose', '返回正文视图') : t('cognition.ontmd_tar_btn', '结构视图 (TAR)')}
                          </button>
                          <button type="button" role="menuitem" className="cognition-ontology-more-item"
                            data-ontology-md-copy="" disabled={busy || saving}
                            onClick={() => { setMoreOpen(false); void copyMarkdown(); }}>
                            {t('cognition.ontmd_copy_md', '复制 Markdown')}
                          </button>
                          <div className="cognition-ontology-more-sep" role="separator" />
                          {doc.parsed.meta.status === 'active' ? (
                            <button type="button" role="menuitem" className="cognition-ontology-more-item is-danger"
                              data-ontology-md-archive="" disabled={busy || saving}
                              onClick={() => { setMoreOpen(false); setConfirm({ kind: 'archive', reviewed: doc }); }}>
                              {t('cognition.ontmd_archive_btn', '停用本体')}
                            </button>
                          ) : (
                            <button type="button" role="menuitem" className="cognition-ontology-more-item is-danger"
                              data-ontology-md-delete="" disabled={busy || saving}
                              onClick={() => { setMoreOpen(false); setConfirm({ kind: 'delete', reviewed: doc }); }}>
                              {t('cognition.ontmd_delete_btn', '永久删除')}
                            </button>
                          )}
                        </div>
                      </details>

                      {view === 'read' && (
                        <button
                          type="button"
                          className={`icon-button cognition-ontology-toc-toggle${tocOpen && docHeadings.length > 0 ? ' is-active' : ''}`}
                          aria-pressed={tocOpen && docHeadings.length > 0}
                          aria-label={t('cognition.ontmd_toc_toggle', '目录大纲')}
                          title={t('cognition.ontmd_toc_toggle', '目录大纲')}
                          disabled={docHeadings.length === 0}
                          data-ontology-md-toc-toggle=""
                          onClick={() => setTocOpen(prev => !prev)}
                        >
                          <Icon name="panel-list" />
                        </button>
                      )}
                    </>}
                    {view === 'edit' && <>
                      <div className="cognition-ontology-edit-modes" role="group" aria-label={t('cognition.ontmd_edit_mode', '编辑视图')}>
                        <button type="button" className={`text-button${editMode === 'split' ? ' is-active' : ''}`}
                          onClick={() => { setPreviewDraft(draft); setEditMode('split'); }}>{t('cognition.ontmd_mode_split', '分栏预览')}</button>
                        <button type="button" className={`text-button${editMode === 'source' ? ' is-active' : ''}`}
                          onClick={() => setEditMode('source')}>{t('cognition.ontmd_mode_source', '纯源码')}</button>
                      </div>
                      {dirty && <span className="cognition-ontology-dirty">{t('cognition.ontmd_unsaved', '未保存')}</span>}
                      <SharedButton role="ghost" label={t('common.cancel', '取消')} className="text-button"
                        disabled={saving} onClick={cancelEdit} attrs={{ 'data-ontology-md-cancel': '' }} />
                      <SharedButton role="primary" label={saving ? t('cognition.ontmd_saving', '保存中…') : t('cognition.ontmd_save_md', '保存 (⌘S)')} className="primary-button"
                        disabled={!dirty || saving} onClick={() => void save()} attrs={{ 'data-ontology-md-save': '' }} />
                    </>}
                  </div>
                </div>

                <div className="cognition-ontology-head-title-row">
                  <h3 ref={headTitleRef}>
                    {view === 'read' && activeHighlightQuery
                      ? renderHighlightedText(doc.parsed.meta.title, activeHighlightQuery)
                      : doc.parsed.meta.title}
                  </h3>
                  {doc.parsed.meta.description && <p className="cognition-ontology-head-desc">
                    {view === 'read' && activeHighlightQuery
                      ? renderHighlightedText(doc.parsed.meta.description, activeHighlightQuery)
                      : doc.parsed.meta.description}
                  </p>}
                </div>
              </header>

              {view === 'read' && <article className="cognition-ontology-paper">
                {isOverVolume && <div className="cognition-ontology-banner is-warn" role="status" data-ontology-md-volume-banner>
                  <div>
                    <strong>{t('cognition.ontmd_volume_banner_title', '这份本体内容偏多，建议精简或拆分')}</strong>
                    <p>{t('cognition.ontmd_volume_banner_desc', '当前共 {rules} 条规则（建议 ≤ {maxRules}）、{chars} 字（建议 ≤ {maxChars}）；建议合并重复规则、归档过时条文，或按项目作用域拆分为独立本体。', {
                      rules: doc.parsed.rules.length,
                      maxRules: SOFT_MAX_RULES,
                      chars: doc.raw.length,
                      maxChars: SOFT_MAX_CHARS,
                    })}</p>
                  </div>
                  {doc.parsed.meta.status === 'active' && (
                    <SharedButton role="secondary" label={t('cognition.ontmd_volume_split_btn', '新建项目本体')} className="secondary-button"
                      disabled={busy || saving} onClick={() => openCreate('project')} attrs={{ 'data-ontology-md-volume-split': '' }} />
                  )}
                </div>}

                {doc.parsed.body.trim()
                  ? <OntologyMarkdown
                    markdown={doc.parsed.body}
                    title={doc.parsed.meta.title}
                    highlightQuery={activeHighlightQuery || undefined}
                    stripOntologyMarkers
                    onOpenSkill={onOpenSkill}
                    onOpenOntology={openInlineOntologyRef}
                  />
                  : <div className="cognition-ontology-inner-empty">
                    <h3>{t('cognition.ontmd_doc_empty_title', '这份本体还是空白的')}</h3>
                    <p>{t('cognition.ontmd_doc_empty_desc', '点击右上角「编辑」即可像写 Markdown 笔记一样记录概念、实体关系与规则，也可以直接在对话里让 AI 帮你整理写入。')}</p>
                    {doc.parsed.meta.status === 'active' && <SharedButton role="primary" label={t('common.edit', '编辑')} className="primary-button"
                      icon="edit-pencil" onClick={edit} />}
                  </div>}
                {backlinks.length > 0 && <section className="cognition-ontology-backlinks" data-ontology-md-backlinks>
                  <h4>{t('cognition.ontmd_backlinks_title', '被其他本体引用 ({n})', { n: backlinks.length })}</h4>
                  {backlinks.map((bl, idx) => <div key={`${bl.sourceId}:${bl.label}:${idx}`} className="cognition-ontology-backlink-row">
                    <SharedButton role="ghost" label={`${bl.sourceTitle} · ${bl.label}`} className="text-button"
                      onClick={() => requestSelect(
                        bl.sourceId,
                        bl.section === 'ontology'
                          ? { section: 'ontology' }
                          : { anchorId: bl.sourceAnchorId, label: bl.label },
                      )} />
                    <span className="cognition-workspace-note">{sectionBadgeLabel(t, bl.section)}</span>
                  </div>)}
                </section>}
              </article>}

              {view === 'graph' && (
                <OntologyGraphCanvas
                  t={t}
                  doc={doc}
                  items={items}
                  accountGeneration={accountGeneration}
                  docCache={docCacheRef}
                  onOpenModuleGraph={handleGraphOpenModule}
                  onJump={handleGraphJump}
                />
              )}

              {view === 'tar' && <section className="cognition-ontology-tar" data-ontology-md-tar-view>
                <div className="cognition-ontology-tar-group">
                  <h4>{t('cognition.ontmd_tar_tbox', 'T-Box · 概念与边界')} ({doc.parsed.concepts.length})</h4>
                  {doc.parsed.concepts.length === 0 ? <p className="section-empty">{t('cognition.ontmd_tar_empty', '暂无解析条目')}</p> : <ul className="cognition-ontology-tar-list">
                    {doc.parsed.concepts.map((concept, idx) => <li key={`${concept.name}:${idx}`} className="cognition-ontology-tar-item">
                      <strong>{concept.name}</strong>
                      {concept.description && <p>{concept.description}</p>}
                      {concept.boundary && <p className="cognition-workspace-note">{concept.boundary}</p>}
                    </li>)}
                  </ul>}
                </div>
                <div className="cognition-ontology-tar-group">
                  <h4>{t('cognition.ontmd_tar_abox', 'A-Box · 实体与关系')} ({doc.parsed.entities.length})</h4>
                  {doc.parsed.entities.length === 0 ? <p className="section-empty">{t('cognition.ontmd_tar_empty', '暂无解析条目')}</p> : <ul className="cognition-ontology-tar-list">
                    {doc.parsed.entities.map((entity, idx) => <li key={`${entity.name}:${idx}`} className="cognition-ontology-tar-item">
                      <strong>{entity.name}{entity.entityType ? ` (${entity.entityType})` : ''}</strong>
                      {entity.summary && <p>{entity.summary}</p>}
                      {entity.relations.length > 0 && <ul>
                        {entity.relations.map((rel, rIdx) => <li key={rIdx}>{rel.predicate} → {rel.target}{rel.note ? ` · ${rel.note}` : ''}</li>)}
                      </ul>}
                      {entity.facts.length > 0 && <ul>
                        {entity.facts.map((fact, fIdx) => <li key={fIdx}>{fact.key}: {fact.value}</li>)}
                      </ul>}
                    </li>)}
                  </ul>}
                </div>
                <div className="cognition-ontology-tar-group">
                  <h4>{t('cognition.ontmd_tar_rbox', 'R-Box · 约束规则')} ({doc.parsed.rules.length})</h4>
                  {doc.parsed.rules.length === 0 ? <p className="section-empty">{t('cognition.ontmd_tar_empty', '暂无解析条目')}</p> : <ul className="cognition-ontology-tar-list">
                    {doc.parsed.rules.map((rule, idx) => <li key={`${rule.title}:${idx}`} className="cognition-ontology-tar-item">
                      <strong>{rule.title}</strong>
                      {rule.condition && <p className="cognition-workspace-note">{t('cognition.ontmd_rule_condition', '适用条件')}：{rule.condition}</p>}
                      {rule.body && <p>{rule.body}</p>}
                      {rule.exception && <p className="cognition-workspace-note">{t('cognition.ontmd_rule_exception', '例外')}：{rule.exception}</p>}
                    </li>)}
                  </ul>}
                </div>
              </section>}

              {view === 'edit' && <div className={`cognition-ontology-editor is-${editMode}`} data-ontology-md-editor>
                <div className="cognition-ontology-editor-panes">
                  <SharedField id="ontology-md-source-editor" kind="textarea" value={draft} disabled={saving}
                    attrs={{
                      rows: 24,
                      spellcheck: 'false',
                      'data-ontology-md-editor-input': '',
                      'aria-label': t('cognition.ontmd_editor_label', '编辑 ONTOLOGY.md 原文'),
                    }}
                    onChange={value => { setDraft(value); setDirty(value !== doc.raw); }}
                    onKeyDown={event => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                        event.preventDefault();
                        void save();
                      }
                    }} />
                  {editMode === 'split' && (
                    <div className="cognition-ontology-editor-preview" aria-label={t('cognition.ontmd_live_preview', '实时预览')}>
                      <OntologyMarkdown
                        markdown={stripFrontmatter(previewDraft)}
                        title={extractFrontmatterTitle(previewDraft, doc.parsed.meta.title)}
                        stripOntologyMarkers
                      />
                    </div>
                  )}
                </div>
                <div className="cognition-ontology-editor-foot">
                  <span>{t('cognition.ontmd_editor_hint', '支持标准 Markdown、[[实体]] / [[skill:技能]] 双链、> 适用：条件 与 > 例外：说明；按 ⌘S 保存并自动保留历史快照。')}</span>
                  <details className="cognition-ontology-tech-details">
                    <summary>{t('rendererNext.taskDetails', '查看详情')}</summary>
                    <code>ontology/{doc.id}/ONTOLOGY.md</code>
                  </details>
                </div>
                {saveError && <div className="plugin-install-error cognition-ontology-save-error" role="alert" data-ontology-md-save-error>
                  <span>{saveError.message}</span>
                  {saveError.conflict && <div className="cognition-ontology-save-error-actions">
                    <SharedButton role="ghost" label={t('cognition.ontmd_copy_draft', '复制草稿')} className="text-button"
                      disabled={saving} onClick={() => void copyMarkdown(draft)} />
                    <SharedButton role="ghost" label={t('cognition.ontmd_reload', '读取最新版本')} className="text-button"
                      disabled={saving} onClick={() => void reloadDoc()} attrs={{ 'data-ontology-md-reload': '' }} />
                  </div>}
                </div>}
              </div>}

              {view === 'versions' && <section className="cognition-ontology-versions" data-ontology-md-versions-panel>
                <h3>{t('cognition.ontmd_versions_title', '版本历史')}</h3>
                <p className="cognition-workspace-note">{t('cognition.ontmd_versions_lead', '每次保存与结构变更都会保留完整 ONTOLOGY.md 快照；回退会生成新版本，不覆盖历史。')}</p>
                {!doc.versions.length && <p className="section-empty">{t('cognition.ontmd_ver_empty', '还没有历史快照记录。')}</p>}
                <ul className="cognition-workspace-list">
                  {doc.versions.map((entry, idx) => {
                    const isCurrent = entry.version === doc.parsed.meta.version;
                    const isPreview = versionPreview?.version === entry.version;
                    const prevEntry = idx + 1 < doc.versions.length ? doc.versions[idx + 1] : undefined;
                    const effectiveMode: DiffCompareMode = isPreview
                      ? (versionPreview.mode === 'prev' && !prevEntry ? 'raw' : versionPreview.mode)
                      : 'raw';
                    const diff = isPreview && effectiveMode !== 'raw'
                      ? computeLineDiff(
                        effectiveMode === 'current' ? versionPreview.markdown : versionPreview.prevMarkdown,
                        effectiveMode === 'current' ? doc.raw : versionPreview.markdown,
                      )
                      : undefined;
                    return <li key={entry.version} data-ontology-md-version={entry.version}>
                      <div className="cognition-workspace-row-copy">
                        <strong>v{entry.version}{isCurrent
                          ? ` · ${t('cognition.ontmd_ver_current', '当前生效')}` : ''}</strong>
                        <p>{actorLabel(t, entry.actor)} · {formatDate(entry.at)}</p>
                        {entry.summary && <p>{entry.summary}</p>}
                        {isPreview && <>
                          <div className="cognition-ontology-diff-bar">
                            <div className="cognition-ontology-diff-modes">
                              {prevEntry && <SharedButton role="ghost"
                                label={t('cognition.ontmd_diff_vs_prev_ver', '与上一版 (v{n}) 对比', { n: prevEntry.version })}
                                className={`text-button cognition-ontology-diff-tab${effectiveMode === 'prev' ? ' is-active' : ''}`}
                                onClick={() => setVersionPreview({ ...versionPreview, mode: 'prev' })} />}
                              {!isCurrent && <SharedButton role="ghost" label={t('cognition.ontmd_diff_vs_current', '与当前版本对比')}
                                className={`text-button cognition-ontology-diff-tab${effectiveMode === 'current' ? ' is-active' : ''}`}
                                onClick={() => setVersionPreview({ ...versionPreview, mode: 'current' })} />}
                              <SharedButton role="ghost" label={t('cognition.ontmd_diff_view_raw', '查看完整快照')}
                                className={`text-button cognition-ontology-diff-tab${effectiveMode === 'raw' ? ' is-active' : ''}`}
                                onClick={() => setVersionPreview({ ...versionPreview, mode: 'raw' })} />
                            </div>
                          </div>
                          {effectiveMode === 'raw'
                            ? <pre className="cognition-ontology-version-preview">{versionPreview.markdown}</pre>
                            : diff && !diff.hasChanges
                              ? <p className="cognition-workspace-note">{t('cognition.ontmd_diff_identical', '与对比版本内容完全一致。')}</p>
                              : diff && <>
                                <div className="cognition-ontology-diff-summary">
                                  <span className="cognition-ontology-diff-stat is-add">+{diff.added}</span>
                                  <span className="cognition-ontology-diff-stat is-del">-{diff.removed}</span>
                                </div>
                                <div className="cognition-ontology-diff-box" role="region" aria-label={t('cognition.ontmd_diff_aria', '行级变化对比')}>
                                  {diff.rows.map((row, rIdx) => row.type === 'sep'
                                    ? <div key={rIdx} className="cognition-ontology-diff-row is-sep">
                                      <span className="cognition-ontology-diff-ln" /><span className="cognition-ontology-diff-ln" />
                                      <span>⋯</span>
                                      <span className="cognition-ontology-diff-txt">{t('cognition.ontmd_diff_omitted', '省略 {n} 行未变化内容', { n: row.omitted })}</span>
                                    </div>
                                    : <div key={rIdx} className={`cognition-ontology-diff-row is-${row.type}`}>
                                      <span className="cognition-ontology-diff-ln">{row.oldLine ?? ''}</span>
                                      <span className="cognition-ontology-diff-ln">{row.newLine ?? ''}</span>
                                      <span>{row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' '}</span>
                                      <span className="cognition-ontology-diff-txt">{row.text}</span>
                                    </div>)}
                                </div>
                              </>}
                        </>}
                      </div>
                      <div className="cognition-ontology-version-actions">
                        <SharedButton role="ghost" label={isPreview
                          ? t('cognition.ontmd_ver_hide', '收起') : t('cognition.ontmd_ver_inspect', '查看快照')} className="text-button"
                          disabled={versionBusy !== undefined} onClick={() => void inspectVersion(entry.version)} attrs={{ 'data-ontology-md-inspect': entry.version }} />
                        {!isCurrent && <SharedButton role="secondary" label={t('cognition.ontmd_ver_rollback', '退回此版')} className="secondary-button"
                          disabled={busy} onClick={() => setConfirm({ kind: 'rollback', version: entry.version, reviewed: doc })} attrs={{ 'data-ontology-md-rollback': entry.version }} />}
                      </div>
                    </li>;
                  })}
                </ul>
              </section>}
            </div>
          </>}
        </div>
      }
      aside={showTocAside ? (
        <aside className="cognition-ontology-toc" aria-label={t('cognition.ontmd_toc_title', '目录')} data-ontology-md-toc>
          <div className="cognition-ontology-toc-title">{t('cognition.ontmd_toc_title', '目录')}</div>
          <nav className="cognition-ontology-toc-list">
            {docHeadings.map(heading => (
              <button
                key={heading.id}
                type="button"
                className={`cognition-ontology-toc-item is-l${heading.level}${activeTocId === heading.id ? ' is-active' : ''}`}
                data-ontology-md-toc-item={heading.id}
                onClick={() => scrollToTocHeading(heading.id)}
              >
                {heading.text}
              </button>
            ))}
          </nav>
        </aside>
      ) : undefined}
    />}

    {createOpen && <ContactsDialog title={t('cognition.ontmd_create_title', '创建本体')}
      description={t('cognition.ontmd_desc_ph', '这份本体记录哪一类长期知识、概念边界和协作约束？')}
      initialFocus="#ontology-md-create-title"
      onClose={() => { if (!busy) setCreateOpen(false); }}
      footer={<>
        <SharedButton role="secondary" label={t('common.cancel', '取消')}
          disabled={busy} onClick={() => setCreateOpen(false)} />
        <SharedButton role="primary" label={t('cognition.ontmd_create_confirm', '创建')}
          disabled={busy || !createTitle.trim()} onClick={() => createForm.current?.requestSubmit()} attrs={{ 'data-ontology-md-create-submit': '' }} />
      </>}>
      <form ref={createForm} id="ontology-md-create-form" className="cognition-ontology-form" onSubmit={event => void create(event)}>
        <label htmlFor="ontology-md-create-title">{t('cognition.ontmd_field_title', '本体名称')}
          <SharedField id="ontology-md-create-title" value={createTitle} required disabled={busy}
            attrs={{ maxlength: 200, 'data-ontology-md-create-title': '' }} onChange={setCreateTitle} />
        </label>
        <label htmlFor="ontology-md-create-desc">{t('cognition.ontmd_field_desc', '定位说明')}
          <SharedField id="ontology-md-create-desc" kind="textarea" value={createDescription} disabled={busy}
            attrs={{ maxlength: 1000, rows: 3 }} onChange={setCreateDescription} />
          <span className="cognition-ontology-field-hint">
            {t('cognition.ontmd_desc_hint', '定位说明仅用于分类和检索，不会自动作为对话规则执行；需要 AI 每次遵守的要求，请添加到「规则」中。')}
          </span>
        </label>
        <label htmlFor="ontology-md-create-scope">{t('cognition.ontmd_field_scope', '适用范围')}
          <SharedField id="ontology-md-create-scope" kind="select" value={createScope} disabled={busy}
            ariaLabel={t('cognition.ontmd_field_scope', '适用范围')}
            onChange={value => {
              const nextScope: OntologyMdScope = value === 'workspace' || value === 'project' ? value : 'personal';
              setCreateScope(nextScope);
              if (nextScope === 'personal') setCreateScopeId('');
              else if (nextScope === 'workspace') {
                if (!spaceNameById.has(createScopeId)) setCreateScopeId(spaces.length === 1 ? spaces[0].space_id : '');
              } else if (spaceNameById.has(createScopeId) || RAW_WORKSPACE_ID_RE.test(createScopeId)) {
                setCreateScopeId('');
              }
            }}
            options={[
              { value: 'personal', label: scopeLabel(t, 'personal') },
              { value: 'workspace', label: scopeLabel(t, 'workspace') },
              { value: 'project', label: scopeLabel(t, 'project') },
            ]} />
        </label>
        {(createScope === 'workspace' || createScope === 'project') && (
          <ScopeTargetField
            key={createScope}
            id="ontology-md-create-scope-id"
            scope={createScope}
            value={createScopeId}
            disabled={busy}
            spaces={spaces}
            knownProjectIds={knownProjectIds}
            onChange={setCreateScopeId}
            t={t}
          />
        )}
        <label htmlFor="ontology-md-create-access">{t('cognition.ontmd_field_access', '任务可见性')}
          <SharedField id="ontology-md-create-access" kind="select" value={createAccess} disabled={busy}
            ariaLabel={t('cognition.ontmd_field_access', '任务可见性')}
            onChange={value => setCreateAccess(value === 'task' ? 'task' : 'owner_only')}
            options={[
              { value: 'owner_only', label: t('cognition.ontmd_access_private_option', '仅本人查看（助手不可读）') },
              { value: 'task', label: t('cognition.ontmd_access_task_option', '允许助手在任务中读取') },
            ]} />
          <span className="cognition-ontology-field-hint">
            {t('cognition.ontmd_access_hint', '「允许助手在任务中读取」会在相关任务中按条件自动调度；「仅本人查看（助手不可读）」只在本页保留，不自动带入对话。')}
          </span>
        </label>
        {createError && <p className="plugin-install-error" role="alert">{createError}</p>}
      </form>
    </ContactsDialog>}

    {metaBaseline && doc && <ContactsDialog title={t('cognition.ontmd_edit_meta_title', '编辑本体名称与权限')}
      initialFocus="#ontology-md-meta-title"
      onClose={() => { if (!busy) setMetaBaseline(undefined); }}
      footer={<>
        <SharedButton role="secondary" label={t('common.cancel', '取消')}
          disabled={busy} onClick={() => setMetaBaseline(undefined)} />
        <SharedButton role="primary" label={t('common.save', '保存')}
          disabled={busy || !metaTitle.trim()} onClick={() => metaForm.current?.requestSubmit()} attrs={{ 'data-ontology-md-meta-submit': '' }} />
      </>}>
      <form ref={metaForm} id="ontology-md-meta-form" className="cognition-ontology-form" onSubmit={event => void saveMeta(event)}>
        <label htmlFor="ontology-md-meta-title">{t('cognition.ontmd_field_title', '本体名称')}
          <SharedField id="ontology-md-meta-title" value={metaTitle} required disabled={busy}
            attrs={{ maxlength: 200, 'data-ontology-md-meta-title': '' }} onChange={setMetaTitle} />
        </label>
        <label htmlFor="ontology-md-meta-desc">{t('cognition.ontmd_field_desc', '定位说明')}
          <SharedField id="ontology-md-meta-desc" kind="textarea" value={metaDescription} disabled={busy}
            attrs={{ maxlength: 1000, rows: 3 }} onChange={setMetaDescription} />
          <span className="cognition-ontology-field-hint">
            {t('cognition.ontmd_desc_hint', '定位说明仅用于分类和检索，不会自动作为对话规则执行；需要 AI 每次遵守的要求，请添加到「规则」中。')}
          </span>
        </label>
        <label htmlFor="ontology-md-meta-scope">{t('cognition.ontmd_field_scope', '适用范围')}
          <SharedField id="ontology-md-meta-scope" kind="select" value={metaScope} disabled={busy}
            ariaLabel={t('cognition.ontmd_field_scope', '适用范围')}
            onChange={value => {
              const nextScope: OntologyMdScope = value === 'workspace' || value === 'project' ? value : 'personal';
              setMetaScope(nextScope);
              if (nextScope === 'personal') setMetaScopeId('');
              else if (nextScope === 'workspace') {
                if (!spaceNameById.has(metaScopeId)) setMetaScopeId(spaces.length === 1 ? spaces[0].space_id : '');
              } else if (spaceNameById.has(metaScopeId) || RAW_WORKSPACE_ID_RE.test(metaScopeId)) {
                setMetaScopeId('');
              }
            }}
            options={[
              { value: 'personal', label: scopeLabel(t, 'personal') },
              { value: 'workspace', label: scopeLabel(t, 'workspace') },
              { value: 'project', label: scopeLabel(t, 'project') },
            ]} />
        </label>
        {(metaScope === 'workspace' || metaScope === 'project') && (
          <ScopeTargetField
            key={metaScope}
            id="ontology-md-meta-scope-id"
            scope={metaScope}
            value={metaScopeId}
            disabled={busy}
            spaces={spaces}
            knownProjectIds={knownProjectIds}
            onChange={setMetaScopeId}
            t={t}
          />
        )}
        <label htmlFor="ontology-md-meta-access">{t('cognition.ontmd_field_access', '任务可见性')}
          <SharedField id="ontology-md-meta-access" kind="select" value={metaAccess} disabled={busy}
            ariaLabel={t('cognition.ontmd_field_access', '任务可见性')}
            onChange={value => setMetaAccess(value === 'task' ? 'task' : 'owner_only')}
            options={[
              { value: 'task', label: t('cognition.ontmd_access_task_option', '允许助手在任务中读取') },
              { value: 'owner_only', label: t('cognition.ontmd_access_private_option', '仅本人查看（助手不可读）') },
            ]} />
          <span className="cognition-ontology-field-hint">
            {t('cognition.ontmd_access_hint', '「允许助手在任务中读取」会在相关任务中按条件自动调度；「仅本人查看（助手不可读）」只在本页保留，不自动带入对话。')}
          </span>
        </label>
        {metaError && <p className="plugin-install-error" role="alert">{metaError}</p>}
      </form>
    </ContactsDialog>}

    {confirm && <ContactsDialog
      alert={confirm.kind === 'delete' || confirm.kind === 'archive'}
      title={confirm.kind === 'discard'
        ? t('cognition.ontmd_discard_title', '放弃未保存的修改？')
        : confirm.kind === 'rollback'
          ? t('cognition.ontmd_rollback_title', '回退版本')
          : confirm.kind === 'delete'
            ? t('cognition.ontmd_delete_btn', '永久删除')
            : t('cognition.ontmd_archive_btn', '停用本体')}
      description={confirm.kind === 'discard'
        ? t('cognition.ontmd_discard_confirm', '当前 Markdown 有未保存的修改，放弃修改并切换？')
        : confirm.kind === 'rollback'
          ? t('cognition.ontmd_rollback_confirm', '确认退回到 v{n}？当前版本会保留在历史记录中。', { n: confirm.version })
          : confirm.kind === 'delete'
            ? t('cognition.ontmd_delete_confirm', '永久删除本体「{title}」及其全部历史快照？此操作不可撤销。', { title: confirm.reviewed.parsed.meta.title })
            : t('cognition.ontmd_archive_confirm', '停用本体「{title}」？停用后不再带入对话，可随时恢复。', { title: confirm.reviewed.parsed.meta.title })}
      initialFocus="[data-ontology-md-confirm-action]"
      onClose={() => setConfirm(undefined)}
      footer={<>
        <SharedButton role="secondary" label={t('common.cancel', '取消')}
          onClick={() => setConfirm(undefined)} attrs={{ 'data-ontology-md-confirm-cancel': '' }} />
        <SharedButton
          role={confirm.kind === 'delete' ? 'danger' : 'primary'}
          label={confirm.kind === 'discard'
            ? t('cognition.ontmd_discard_confirm_action', '放弃修改')
            : confirm.kind === 'rollback'
              ? t('cognition.ontmd_rollback_action', '确认回退')
              : confirm.kind === 'delete'
                ? t('cognition.ontmd_delete_action', '确认删除')
                : t('cognition.ontmd_archive_action', '确认停用')}
          disabled={busy}
          onClick={() => void confirmAction()}
          attrs={{ 'data-ontology-md-confirm-action': '' }}
        />
      </>}>
      {null}
    </ContactsDialog>}
  </section>;
}
