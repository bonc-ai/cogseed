import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  createKbDirectory, deleteKbEntry, importKbDuplicate, openKbFile, pickAndImportKbDirectory, pickAndImportKbFiles,
  readKbStatus, readKbTree, reconcileKbFiles, renameKbEntry, reprocessKbFile, subscribeKbEvents,
  type KbLiveEvent, type KbNode, type KbStatusFile,
} from '../api/kb';
import { listSpaces, type SpaceItem } from '../api/spaces';
import { ContactsDialog } from './ContactsDialog';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { KnowledgeGraphReview } from './KnowledgeGraphReview';
import { KnowledgeBaseWorkflows } from './KnowledgeBaseWorkflows';
import { KnowledgeLibraryMetadata, LibraryCoverFields } from './KnowledgeLibraryMetadata';
import { saveLibraryMeta, type LibraryMeta, type Evidence } from '../api/kbWorkflows';
import { KnowledgeBaseNotes } from './KnowledgeBaseNotes';
import { KnowledgeBaseDirectory } from './KnowledgeBaseDirectory';
import { KnowledgeFileViewer, type KnowledgeViewer } from './KnowledgeFileViewer';
import { KnowledgeFileList, listEntries, type SortBy } from './KnowledgeFileList';
import { SharedButton, SharedField } from './SharedFormControls';
import { SharedEmptyState, SharedPageTitle, SharedTabs } from './SharedPageParts';
import './knowledge-base.css';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function applyIndexEvent(rows: Map<string, KbStatusFile>, path: string, event: KbLiveEvent): void {
  if (event.status === 'deleted') { rows.delete(path); return; }
  const prior = rows.get(path);
  rows.set(path, { ...prior, ...event, path, error: event.error });
}

function findNode(nodes: KbNode[], path: string): KbNode | null {
  for (const node of nodes) {
    if (node.path === path) return node;
    const nested = node.children ? findNode(node.children, path) : null;
    if (nested) return nested;
  }
  return null;
}

function pathParts(path: string): string[] {
  return String(path || '').split('/').filter(Boolean);
}

function parentPath(path: string): string {
  const parts = pathParts(path);
  parts.pop();
  return parts.join('/');
}

/** A missing match indicates changed content. A repeated passage is still
 * present, but only a unique match can identify a safe highlight. */
function sourceExcerpt(text: string, snippet: string): { highlight?: string } | undefined {
  const normalized = text.replace(/\s+/g, ' ');
  let needle = snippet.replace(/\s+/g, ' ').trim();
  if (!needle) return;
  let start = normalized.indexOf(needle);
  // Keep real punctuation, but tolerate the legacy 600-unit preview suffix.
  if (start < 0 && snippet.length === 601 && snippet.endsWith('…')) {
    needle = needle.slice(0, -1).trimEnd();
    if (!needle) return;
    start = normalized.indexOf(needle);
  }
  if (start < 0) return;
  if (normalized.indexOf(needle, start + 1) >= 0) return {};

  // Convert the two normalized offsets back to the original document, with
  // one scan over collapsed whitespace runs and no per-character index.
  let end = start + needle.length;
  for (const run of text.matchAll(/\s{2,}/g)) {
    if (run.index >= end) break;
    const skipped = run[0].length - 1;
    if (run.index < start) start += skipped;
    end += skipped;
  }
  return { highlight: text.slice(start, end) };
}

function statusLabel(file: KbStatusFile | undefined, t: T): { label: string; tone: string } {
  if (!file) return { label: t('rendererNext.kb.unrecorded', '未记录'), tone: 'none' };
  if (file.status === 'ready') return { label: t('kb.workbench.file_indexed', '已索引'), tone: 'ready' };
  if (file.status === 'processing') return { label: t('kb.workbench.file_indexing', '索引中…'), tone: 'run' };
  if (file.status === 'pending') return { label: t('kb.workbench.file_queued', '排队中'), tone: 'run' };
  if (file.status === 'failed') return { label: t('kb.workbench.file_failed', '失败'), tone: 'failed' };
  return { label: t('rendererNext.kb.unknownStatus', '索引状态未知'), tone: 'unknown' };
}

type KnowledgeBaseProps = {
  t: T;
  accountGeneration: { current: number };
  target?: {
    name: string; spaceId?: string; spaceName: string;
    attach: (source: { path: string; spaceId?: string; current: () => boolean }) => Promise<void>;
  };
};

export function KnowledgeBasePage({ t, accountGeneration, visible, target }: KnowledgeBaseProps & { visible: boolean }) {
  const [spaces, setSpaces] = useState<SpaceItem[]>([]);
  const [spaceId, setSpaceId] = useState('');
  const [currentPath, setCurrentPath] = useState('');
  const [personalTree, setPersonalTree] = useState<KbNode[]>([]);
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [tab, setTab] = useState<'library' | 'notes'>('library');
  const [notesVisited, setNotesVisited] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const space = spaces.find(item => item.space_id === spaceId);
  useEffect(() => {
    if (!visible) return;
    let current = true;
    const generation = accountGeneration.current;
    setError('');
    void listSpaces().then(result => {
      if (!current || accountGeneration.current !== generation) return;
      setSpaces(result);
      if (spaceId && !result.some(item => item.space_id === spaceId)) {
        setSpaceId('');
        setCurrentPath('');
      }
    }).catch(cause => {
      if (current && accountGeneration.current === generation) setError(errorText(cause));
    });
    return () => { current = false; };
  }, [accountGeneration, reload, visible, spaceId]);

  const title = t('rendererNext.kb.title', '知识库');
  return <section className="kb-page" data-kb hidden={!visible}>
    <header className="kb-heading">
      <SharedPageTitle title={title} />
      <SharedTabs label={title} value={tab} onChange={next => {
        setTab(next);
        if (next === 'notes') setNotesVisited(true);
      }} className="kb-tabs" items={[
        { value: 'library', label: t('rendererNext.kb.materials', '资料'),
          attrs: { id: 'kb-tab-library', 'data-kb-tab': 'library', 'aria-controls': 'kb-panel-library' } },
        { value: 'notes', label: t('kb.eco.nav_notes', '笔记'),
          attrs: { id: 'kb-tab-notes', 'data-kb-tab': 'notes', 'aria-controls': 'kb-panel-notes' } },
      ]} />
      {visible && tab === 'library' && !spaceId && <KnowledgeGraphReview t={t} />}
    </header>
    <div id="kb-panel-library" role="tabpanel" aria-labelledby="kb-tab-library" hidden={tab !== 'library'}>
      {visible && tab === 'library' && <KnowledgeBaseLibrary key={space ? 'space:' + space.space_id : 'personal'}
        t={t} accountGeneration={accountGeneration} target={target} space={space} spaces={spaces}
        setSpaceId={setSpaceId} retrySpaces={error ? () => setReload(value => value + 1) : undefined}
        currentPath={currentPath} setCurrentPath={setCurrentPath}
        personalTree={personalTree} setPersonalTree={setPersonalTree}
        sidebarHidden={sidebarHidden} toggleSidebar={() => setSidebarHidden(value => !value)} />}
    </div>
    <div id="kb-panel-notes" role="tabpanel" aria-labelledby="kb-tab-notes" hidden={tab !== 'notes'}>
      {notesVisited && <KnowledgeBaseNotes t={t} accountGeneration={accountGeneration} spaces={spaces} active={visible && tab === 'notes'} />}
    </div>
  </section>;
}

function KnowledgeBaseLibrary({
  t, accountGeneration, target, space, spaces, setSpaceId, retrySpaces, currentPath, setCurrentPath,
  personalTree, setPersonalTree, sidebarHidden, toggleSidebar,
}: KnowledgeBaseProps & {
  space?: SpaceItem;
  spaces: SpaceItem[];
  setSpaceId: (id: string) => void;
  retrySpaces?: () => void;
  currentPath: string;
  setCurrentPath: (path: string) => void;
  personalTree: KbNode[];
  setPersonalTree: (nodes: KbNode[]) => void;
  sidebarHidden: boolean;
  toggleSidebar: () => void;
}) {
  const spaceId = space?.space_id;
  const libraryName = space?.name || t('rendererNext.kb.personal', '个人库');
  const [tree, setTree] = useState<KbNode[]>([]);
  const [treeState, setTreeState] = useState<LoadState>('loading');
  const [treeError, setTreeError] = useState('');
  const [status, setStatus] = useState<Map<string, KbStatusFile>>(new Map());
  const [statusState, setStatusState] = useState<LoadState>('loading');
  const [statusError, setStatusError] = useState('');
  const [liveUnavailable, setLiveUnavailable] = useState(false);
  const [viewer, setViewer] = useState<KnowledgeViewer | null>(null);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortBy>('name');
  const [selected, setSelected] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [retrying, setRetrying] = useState('');
  const [action, setAction] = useState<{ kind: 'mkdir' | 'rename' | 'delete'; node?: KbNode; value: string; directory: string } | null>(null);
  const [libraryDraft, setLibraryDraft] = useState<LibraryMeta>({});
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [duplicateBatch, setDuplicateBatch] = useState<{ directory: string; rows: Array<{ token: string; name: string; existingPath: string }> } | null>(null);
  const [attaching, setAttaching] = useState(false);
  const actionRequest = useRef(0);
  const actionLock = useRef(false);
  const importLock = useRef(false);
  const treeRequest = useRef(0);
  const statusRequest = useRef(0);
  const viewerRequest = useRef(0);
  const treeRef = useRef<KbNode[]>([]);
  const treeRefresh = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventsDuringStatusRead = useRef<Map<string, KbLiveEvent> | null>(null);
  const stream = useRef<{ promise: Promise<void>; cancel(): void } | null>(null);
  const streamGeneration = useRef(0);
  const mounted = useRef(true);
  const currentPathRef = useRef(currentPath);
  const listRef = useRef<HTMLDivElement>(null);

  const busy = actionBusy || importBusy || attaching;
  const wrongSpace = Boolean(spaceId && target?.spaceId !== spaceId);
  async function attachToAssistant(path: string) {
    if (!target || busy || wrongSpace) return;
    const epoch = accountGeneration.current;
    const request = viewerRequest.current;
    const current = () => mounted.current && accountGeneration.current === epoch && viewerRequest.current === request;
    setAttaching(true);
    setActionError('');
    try {
      await target.attach({ path, spaceId, current });
    } catch (error) {
      if (current()) setActionError(errorText(error));
    } finally {
      if (mounted.current) setAttaching(false);
    }
  }

  const navigate = useCallback((path: string) => {
    currentPathRef.current = path;
    viewerRequest.current += 1;
    setViewer(null);
    setDuplicateBatch(null);
    setCurrentPath(path);
    setSearch('');
    setSelected([]);
    setActionError('');
    setActionNotice('');
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [setCurrentPath]);

  const loadStatus = useCallback(async () => {
    const request = ++statusRequest.current;
    const account = accountGeneration.current;
    eventsDuringStatusRead.current = new Map();
    setStatusState('loading');
    setStatusError('');
    try {
      const snapshot = await readKbStatus(spaceId);
      if (!mounted.current || request !== statusRequest.current || account !== accountGeneration.current) return;
      const rows = new Map(snapshot.files.filter(file => file.path).map(file => [file.path, file]));
      if (eventsDuringStatusRead.current) {
        for (const [path, event] of eventsDuringStatusRead.current) applyIndexEvent(rows, path, event);
      }
      eventsDuringStatusRead.current = null;
      setStatus(rows);
      setStatusState('ready');
    } catch (cause) {
      if (!mounted.current || request !== statusRequest.current || account !== accountGeneration.current) return;
      eventsDuringStatusRead.current = null;
      setStatus(new Map());
      setStatusError(errorText(cause));
      setStatusState('error');
    }
  }, [accountGeneration, spaceId]);

  const loadTree = useCallback(async (background = false): Promise<KbNode[] | null> => {
    const request = ++treeRequest.current;
    const account = accountGeneration.current;
    if (!background) setTreeState('loading');
    setTreeError('');
    try {
      const next = await readKbTree(spaceId);
      if (!mounted.current || request !== treeRequest.current || account !== accountGeneration.current) return null;
      treeRef.current = next;
      setTree(next);
      if (!spaceId) setPersonalTree(next);
      setViewer(previous => previous && findNode(next, previous.path)?.type !== 'file' ? null : previous);
      setTreeState('ready');
      const path = currentPathRef.current;
      if (path && findNode(next, path)?.type !== 'dir') navigate('');
      return next;
    } catch (cause) {
      if (!mounted.current || request !== treeRequest.current || account !== accountGeneration.current) return null;
      setTree([]);
      setTreeError(errorText(cause));
      setTreeState('error');
      return null;
    }
  }, [accountGeneration, navigate, setPersonalTree, spaceId]);

  const startStream = useCallback(() => {
    stream.current?.cancel();
    const generation = ++streamGeneration.current;
    const account = accountGeneration.current;
    setLiveUnavailable(false);
    const active = () => mounted.current && generation === streamGeneration.current && account === accountGeneration.current;
    const handle = subscribeKbEvents(
      (event: KbLiveEvent) => {
        const path = event.relPath;
        if (!active() || !path) return;
        const known = findNode(treeRef.current, path);
        if ((!known || event.status === 'deleted') && !treeRefresh.current) {
          treeRefresh.current = setTimeout(() => {
            treeRefresh.current = null;
            if (active()) void loadTree(true);
          }, 100);
        }
        eventsDuringStatusRead.current?.set(path, event);
        setStatus(current => {
          const next = new Map(current);
          applyIndexEvent(next, path, event);
          return next;
        });
      },
      () => { if (active()) setLiveUnavailable(true); },
      spaceId,
    );
    if (handle) {
      stream.current = handle;
      void handle.promise.then(() => { if (active()) setLiveUnavailable(true); }, () => { if (active()) setLiveUnavailable(true); });
    } else if (active()) setLiveUnavailable(true);
  }, [accountGeneration, loadTree, spaceId]);

  useEffect(() => {
    mounted.current = true;
    void loadTree();
    void loadStatus();
    return () => {
      mounted.current = false;
      treeRequest.current += 1;
      statusRequest.current += 1;
      viewerRequest.current += 1;
      streamGeneration.current += 1;
      if (treeRefresh.current) clearTimeout(treeRefresh.current);
      treeRefresh.current = null;
      try { stream.current?.cancel(); } catch { /* ignore */ }
      stream.current = null;
    };
  }, [loadStatus, loadTree]);

  useEffect(() => { startStream(); }, [startStream]);

  const currentNode = useMemo(() => currentPath ? findNode(tree, currentPath) : null, [tree, currentPath]);
  const children = currentNode?.children ?? (currentPath ? [] : tree);
  const entries = useMemo(() => listEntries(children, search, sort), [children, search, sort]);
  const allFiles = useMemo(() => listEntries(children, '', 'name', true), [children]);
  const ready = useMemo(() => allFiles.filter(node => status.get(node.path)?.status === 'ready'), [allFiles, status]);
  const summary = { total: allFiles.length, ready: ready.length,
    failed: allFiles.filter(node => status.get(node.path)?.status === 'failed').length };
  const breadcrumb = pathParts(currentPath);
  const isExternal = !spaceId && breadcrumb[0] === 'external';
  const writable = !isExternal && treeState === 'ready' && (!currentPath || currentNode?.type === 'dir');
  const scopeLabel = t('rendererNext.kb.chooseLibrary', '选择知识库');
  const docSearch = t('kb.workbench.search_docs_placeholder', '搜索文档…');
  const category = isExternal ? t('kb.workbench.group_external', '外部来源')
    : spaceId ? t('rendererNext.kb.workspaces', '工作空间知识库') : t('kb.workbench.group_personal', '个人知识库');
  const title = currentNode?.name || libraryName;
  const checked = selected.filter(path => ready.some(node => node.path === path));
  const focusAfterBack = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (focusAfterBack.current) {
      const path = focusAfterBack.current;
      focusAfterBack.current = null;
      Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-kb-dir-path]') ?? [])
        .find(button => button.dataset.kbDirPath === path && button.getClientRects().length > 0)?.focus();
    }
  }, [currentPath]);

  const checkSource = async (ref: Evidence) => {
    const file = findNode(await readKbTree(spaceId), ref.path);
    if (file?.type !== 'file') return 'missing' as const;
    const version = ref.version;
    // Workspace trees expose whole seconds, personal trees expose fractional seconds.
    if (!version || file.bytes !== version.bytes ||
      file.mtime !== (spaceId ? Math.floor(version.mtime) : version.mtime)) return 'changed' as const;
    if (spaceId && /\.(md|markdown|txt|csv|tsv|json|html?)$/i.test(ref.path)) {
      const source = await openKbFile(ref.path, spaceId);
      if (!source.ok || source.spaceId !== spaceId || source.path !== ref.path) return 'missing' as const;
      if (!source.content || !sourceExcerpt(source.content, ref.snippet)) return 'changed' as const;
    }
    return 'ready' as const;
  };

  const openFile = useCallback(async (node: KbNode, citation?: Evidence) => {
    const account = accountGeneration.current;
    const request = ++viewerRequest.current;
    const isCurrent = () => mounted.current && account === accountGeneration.current && request === viewerRequest.current;
    setViewer({ path: node.path, result: { ok: false, error: '' }, state: 'loading' });
    try {
      const result = await openKbFile(node.path, spaceId);
      if (result.ok && (result.spaceId !== spaceId || (result.path && result.path !== node.path) ||
        (result.relPath && result.relPath !== node.path))) throw new Error(t('rendererNext.kb.selectionMismatch', '资料不匹配，请刷新后重试。'));
      if (!isCurrent()) return;
      if (!result.ok) {
        setViewer({ path: node.path, result, state: 'error', error: result.error });
        return;
      }
      // Match the live text too: the tree can be cached or a same-size edit
      // can land within the timestamp precision of the workspace.
      const excerpt = result.content !== undefined && citation ? sourceExcerpt(result.content, citation.snippet) : undefined;
      if (citation && result.content !== undefined && !excerpt) {
        throw new Error(t('rendererNext.kb.sourceChanged', '原文已更改，请刷新索引后重新提问。'));
      }
      if (findNode(treeRef.current, node.path)?.type === 'file') setViewer({ path: node.path, result, state: 'ready', snippet: excerpt?.highlight });
    } catch (cause) {
      if (isCurrent()) {
        setViewer({ path: node.path, result: { ok: false, error: errorText(cause) }, state: 'error', error: errorText(cause) });
      }
    }
  }, [accountGeneration, spaceId, t]);

  const readTreeUntil = useCallback(async (predicate: (next: KbNode[]) => boolean, isCurrent: () => boolean): Promise<KbNode[] | null> => {
    for (let attempt = 0; attempt < 8 && isCurrent(); attempt += 1) {
      const next = await loadTree(true);
      if (next && predicate(next)) return next;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return null;
  }, [loadTree]);

  const closeAction = useCallback(() => {
    if (actionBusy) return;
    actionRequest.current += 1;
    setAction(null);
    setActionError('');
  }, [actionBusy]);

  const runAction = useCallback(async () => {
    const next = action;
    if (!next || actionLock.current || actionBusy) return;
    const value = next.value.trim();
    if (next.kind !== 'delete' && (!value || value.startsWith('.') || /[/\\]/.test(value))) {
      setActionError(value.startsWith('.') ? t('kb.workbench.rename_err_hidden', '名称不能以 . 开头')
        : t('rendererNext.kb.nameRequired', '请输入名称。'));
      return;
    }
    const account = accountGeneration.current;
    const request = ++actionRequest.current;
    const isCurrent = () => mounted.current && request === actionRequest.current && account === accountGeneration.current;
    actionLock.current = true;
    setActionBusy(true);
    setActionError('');
    setActionNotice('');
    try {
      if (next.kind === 'mkdir') {
        const target = next.directory ? `${next.directory}/${value}` : value;
        if (findNode(treeRef.current, target)) {
          setActionError(t('kb.workbench.rename_err_exists', '该名称已存在，请换一个名称'));
          return;
        }
        const result = await createKbDirectory(target, spaceId);
        if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
        if (result.ok !== true) { setActionError(result.error); return; }
        if (result.existed) { setActionError(t('kb.workbench.rename_err_exists', '该名称已存在，请换一个名称')); return; }
        const treeAfter = await readTreeUntil(tree => findNode(tree, target)?.type === 'dir', isCurrent);
        if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
        if (!treeAfter) {
          setActionError(t('rendererNext.kb.notReadBack', '宿主未读回这次目录变更，未显示成功。'));
          return;
        }
        let metadataError = '';
        if (!spaceId && !next.directory && (libraryDraft.description || libraryDraft.cover)) {
          try { await saveLibraryMeta(target, libraryDraft); }
          catch (cause) { metadataError = errorText(cause); }
          if (!isCurrent()) return;
        }
        setAction(null);
        navigate(target);
        setActionNotice(t('kb.workbench.folder_created', '文件夹已创建'));
        setActionError(metadataError);
      } else if (next.kind === 'rename' && next.node) {
        const parent = parentPath(next.node.path);
        const target = parent ? `${parent}/${value}` : value;
        if (target === next.node.path) { setAction(null); return; }
        const result = await renameKbEntry(next.node.path, target, spaceId);
        if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
        if (result.ok !== true) { setActionError(result.error); return; }
        const treeAfter = await readTreeUntil(tree => !!findNode(tree, target) && !findNode(tree, next.node!.path), isCurrent);
        if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
        if (!treeAfter) {
          setActionError(t('rendererNext.kb.notReadBack', '宿主未读回这次目录变更，未显示成功。'));
          return;
        }
        if (currentPath === next.node.path || currentPath.startsWith(`${next.node.path}/`)) {
          const suffix = currentPath.slice(next.node.path.length);
          navigate(`${target}${suffix}`);
        }
        setAction(null);
        setActionNotice(t('kb.workbench.renamed', '已重命名'));
      } else if (next.kind === 'delete' && next.node) {
        const deletedPath = next.node.path;
        const result = await deleteKbEntry(deletedPath, spaceId);
        if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
        if (result.ok !== true) {
          setActionError(result.error === 'space_file_recycle_failed'
            ? t('rendererNext.kb.recycleFailed', '无法创建回收记录，原文件已保留。') : result.error);
          return;
        }
        const treeAfter = await readTreeUntil(tree => !findNode(tree, deletedPath), isCurrent);
        if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
        if (!treeAfter) {
          setActionError(t('rendererNext.kb.notReadBack', '宿主未读回这次目录变更，未显示成功。'));
          return;
        }
        if (currentPath === deletedPath || currentPath.startsWith(`${deletedPath}/`)) navigate(parentPath(deletedPath));
        setAction(null);
        setActionNotice('recycled' in result && !result.recycled
          ? t('kb.workbench.deleted', '已删除')
          : t('kb.workbench.delete_done', '已删除到回收站（设置 → 回收站可恢复）'));
      }
      await loadStatus();
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setActionError(errorText(cause));
    } finally {
      actionLock.current = false;
      if (mounted.current && account === accountGeneration.current) setActionBusy(false);
    }
  }, [accountGeneration, action, actionBusy, currentPath, libraryDraft, loadStatus, readTreeUntil, navigate, spaceId, t]);

  const importEntries = useCallback(async (kind: 'file' | 'directory') => {
    if (importLock.current || actionLock.current) return;
    importLock.current = true;
    const account = accountGeneration.current;
    const belongsToAccount = () => mounted.current && account === accountGeneration.current;
    const isCurrent = () => belongsToAccount() && currentPathRef.current === currentPath;
    setImportBusy(true);
    setActionError('');
    setActionNotice('');
    try {
      const result = await (kind === 'file' ? pickAndImportKbFiles : pickAndImportKbDirectory)(currentPath, spaceId);
      if (!isCurrent() || ('canceled' in result && result.canceled)) return;
      const items = result.files ?? [];
      if (!items.length) {
        if (kind === 'directory') setActionError(t('rendererNext.kb.noImportable', '所选文件夹没有可导入的文件'));
        return;
      }
      const accepted = items.flatMap(item => {
        const target = item.path || item.target;
        return item.ok === true && target ? [target] : [];
      });
      const duplicates = items.flatMap(item => item.code === 'duplicate_content' && item.duplicateToken && item.existingPath
        ? [{ token: item.duplicateToken, name: item.name || item.target || '', existingPath: item.existingPath }]
        : []);
      const represented = new Set(duplicates.map(item => item.token));
      const errors = items.filter(item => item.ok !== true && !represented.has(item.duplicateToken || '')).map(item =>
        [item.name || item.target, item.error || item.reason || t('rendererNext.kb.importFailed', '未导入')].filter(Boolean).join(' · '));
      if (accepted.length) {
        const treeAfter = await readTreeUntil(tree => accepted.every(target => findNode(tree, target)?.type === 'file'), isCurrent);
        if (!isCurrent()) return;
        if (treeAfter) {
          setSearch('');
          setActionNotice(t('rendererNext.kb.imported', '已导入 {count} 个文件', { count: accepted.length }));
          void loadStatus();
        } else {
          errors.push(t('rendererNext.kb.notReadBack', '宿主未读回这次目录变更，未显示成功。'));
        }
      }
      if (errors.length) setActionError(errors.join(' · '));
      if (duplicates.length) setDuplicateBatch({ directory: currentPath, rows: duplicates });
    } catch (cause) {
      if (isCurrent()) setActionError(errorText(cause));
    } finally {
      importLock.current = false;
      if (belongsToAccount()) setImportBusy(false);
    }
  }, [accountGeneration, currentPath, loadStatus, readTreeUntil, spaceId, t]);

  const confirmDuplicates = async () => {
    const batch = duplicateBatch;
    if (!batch || importLock.current || actionLock.current || currentPathRef.current !== batch.directory) return;
    const account = accountGeneration.current;
    const belongsToAccount = () => mounted.current && accountGeneration.current === account;
    const isCurrent = () => belongsToAccount() && currentPathRef.current === batch.directory;
    importLock.current = true;
    setImportBusy(true);
    setActionError('');
    setActionNotice('');
    const paths: string[] = [];
    const failed: string[] = [];
    try {
      for (const row of batch.rows) {
        if (!isCurrent()) return;
        try {
          paths.push((await importKbDuplicate(row.token)).path);
        } catch (error) {
          failed.push([row.name, errorText(error)].filter(Boolean).join(' · '));
        }
      }
      if (!isCurrent()) return;
      if (paths.length) {
        const after = await readTreeUntil(tree => paths.every(path => findNode(tree, path)?.type === 'file'), isCurrent);
        if (!isCurrent()) return;
        if (after) {
          setActionNotice(t('contexts.upload_duplicate_done', '已在本库导入 {count} 个副本', { count: paths.length }));
          void loadStatus();
        } else {
          failed.push(t('rendererNext.kb.notReadBack', '未读到本次变更，请刷新目录'));
        }
      }
      setDuplicateBatch(null);
      if (failed.length) setActionError(failed.join(' · '));
    } finally {
      importLock.current = false;
      if (belongsToAccount()) setImportBusy(false);
    }
  };

  const selectLibrary = (id: string, path: string) => {
    if (id !== (spaceId ?? '')) setSpaceId(id);
    navigate(path);
  };

  const startAction = (kind: 'mkdir' | 'rename' | 'delete', node?: KbNode, directory = currentPath) => {
    setActionError('');
    setActionNotice('');
    setLibraryDraft({});
    setAction({ kind, node, directory: node ? parentPath(node.path) : directory, value: kind === 'rename' ? node!.name : '' });
  };

  const refresh = async () => {
    if (refreshing) return;
    const account = accountGeneration.current;
    setRefreshing(true);
    setActionError('');
    setActionNotice('');
    if (liveUnavailable) startStream();
    // Keep the last tree available while the indexer reconciles external changes.
    void loadTree(true);
    try { await reconcileKbFiles(spaceId); }
    catch (cause) {
      if (mounted.current && account === accountGeneration.current) setActionError(errorText(cause));
    } finally {
      if (mounted.current && account === accountGeneration.current) {
        await loadStatus();
        setRefreshing(false);
      }
    }
  };

  const retryIndex = async (path: string) => {
    if (retrying) return;
    const account = accountGeneration.current;
    setRetrying(path);
    setActionError('');
    setActionNotice('');
    try {
      await reprocessKbFile(path, spaceId);
      if (!mounted.current || account !== accountGeneration.current) return;
      setActionNotice(t('rendererNext.kb.requeued', '已提交重新索引请求'));
      await loadStatus();
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setActionError(errorText(cause));
    } finally { setRetrying(''); }
  };

  const openSource = (path: string, citation?: Evidence) => {
    const node = findNode(tree, path);
    if (node?.type !== 'file' || (currentPath && !path.startsWith(currentPath + '/'))) {
      setActionError(t('kb.workbench.qa_source_missing', '没在当前知识库里找到来源文档：{name}', { name: path }));
      return;
    }
    if (parentPath(path) !== currentPath) navigate(parentPath(path));
    void openFile(node, citation);
  };

  const assistantLabel = target && (wrongSpace ? t('rendererNext.kb.matchSpace')
    : t('rendererNext.kb.toAssistant') + ' · ' + target.name + ' / ' + target.spaceName);
  const showIndex = statusState === 'ready' && treeState === 'ready';
  const profileName = !spaceId && !isExternal && breadcrumb.length === 1 ? breadcrumb[0] : undefined;
  return (
    <section data-kb-space={spaceId} className="kb-layout" data-collapsed={sidebarHidden}>
      <KnowledgeBaseDirectory t={t} personal={space ? personalTree : tree} space={space} spaces={spaces} tree={tree}
        currentPath={currentPath} onSelect={selectLibrary} retry={retrySpaces} disabled={busy || treeState !== 'ready'}
        onCreate={() => startAction('mkdir', undefined, '')} />
      <section className="kb-files" aria-label={t('rendererNext.kb.files', '目录文件')}>
        <div className="kb-breadcrumb" data-kb-breadcrumb>
          <SharedButton iconOnly icon="panel-list" className="kb-sidebar-toggle"
            attrs={{ 'data-kb-toggle-sidebar': true, 'aria-expanded': String(!sidebarHidden) }}
            label={sidebarHidden ? t('kb.workbench.side_expand', '展开知识库列表') : t('kb.workbench.side_collapse', '收起知识库列表')}
            onClick={toggleSidebar} />
          <div className="kb-narrow-scope">
            <SharedField id="kb-library-scope" kind="select" ariaLabel={scopeLabel}
              attrs={{ 'data-kb-scope': true }} value={spaceId || ''} onChange={id => selectLibrary(id, '')}
              options={[{ value: '', label: t('rendererNext.kb.personal', '个人库') },
                ...spaces.map(item => ({ value: item.space_id, label: item.name }))]} />
            {retrySpaces && <SharedButton iconOnly icon="refresh" label={t('rendererNext.kb.retrySpaces', '重新读取空间')} onClick={retrySpaces} />}
          </div>
          {currentPath && <SharedButton role="ghost" icon="chevron-left" className="kb-back"
            label={t('common.back', '返回')} attrs={{ 'data-kb-back': true }} onClick={() => {
              focusAfterBack.current = currentPath;
              navigate(parentPath(currentPath));
            }} />}
          <div className="kb-crumbs">
            <SharedButton role="ghost" label={libraryName} attrs={{ 'data-kb-root': true, title: libraryName }}
              onClick={() => navigate('')} />
            {breadcrumb.map((segment, index) => {
              const path = breadcrumb.slice(0, index + 1).join('/');
              return <span key={path}><Icon name="chevron-right" />
                <SharedButton role="ghost" label={segment} attrs={{ 'data-kb-crumb': path, title: path }}
                  onClick={() => navigate(path)} /></span>;
            })}
          </div>
          {statusState === 'loading' && <span role="status">{t('rendererNext.kb.statusLoading', '正在读取索引状态…')}</span>}
          {showIndex && <span data-kb-summary>{t('rendererNext.kb.summary', '索引 {ready}/{total} · 失败 {failed}', summary)}</span>}
        </div>
        <div className="kb-overview">
          <KnowledgeLibraryMetadata key={'profile:' + (profileName || '')} t={t} name={profileName} title={title} category={category}
            description={isExternal ? t('kb.workbench.external_description', '内容由来源同步管理。') : space?.description} />
          <KnowledgeBaseWorkflows key={'workflows:' + currentPath} t={t}
            scope={{ spaceId: spaceId ?? null, dir: currentPath || null }} documents={ready}
            checked={checked} focusedDoc={viewer?.state === 'ready' && status.get(viewer.path)?.status === 'ready' ? viewer.path : undefined}
            onSource={openSource} checkSource={checkSource} />
        </div>

        <div className="kb-content-bar">
          <strong>{t('kb.workbench.content', '内容')} <span>({entries.length})</span></strong>
          <label className="kb-search">
            <Icon name="search" />
            <SharedField id="kb-doc-search" type="search" value={search} onChange={setSearch}
              attrs={{ 'data-kb-search': true, 'aria-label': docSearch }} placeholder={docSearch} />
          </label>
          <div className="kb-content-tools">
            <SharedField id="kb-doc-sort" kind="select" value={sort} ariaLabel={t('kb.workbench.sort', '排序')}
              attrs={{ 'data-kb-sort': true }} onChange={value => setSort(value as SortBy)}
              options={[
                { value: 'name', label: t('kb.workbench.sort_name', '名称') },
                { value: 'updated', label: t('kb.workbench.sort_updated', '更新时间') },
                { value: 'size', label: t('kb.workbench.sort_size', '大小') },
                { value: 'type', label: t('kb.workbench.sort_type', '类型') },
              ]} />
            <SharedButton iconOnly icon={refreshing ? 'loader' : 'refresh'} disabled={refreshing || busy}
              label={t('rendererNext.refreshKnowledgeBase', '刷新知识库')} attrs={{ 'data-kb-refresh': true }}
              onClick={() => void refresh()} />
            {!isExternal && <>
              <SharedButton iconOnly icon="plus" label={t('rendererNext.kb.newFolder', '新建文件夹')}
                attrs={{ 'data-kb-mkdir': true }} disabled={!writable || busy} onClick={() => startAction('mkdir')} />
              <SharedButton iconOnly icon="folder-open" label={t('rendererNext.kb.importFolder', '导入文件夹')}
                attrs={{ 'data-kb-import-folder': true }} disabled={!writable || busy} onClick={() => void importEntries('directory')} />
              <SharedButton role="primary" icon="upload" attrs={{ 'data-kb-import-files': true }} disabled={!writable || busy}
                label={importBusy ? t('rendererNext.kb.importing', '正在导入…') : t('rendererNext.kb.importFiles', '导入文件')}
                onClick={() => void importEntries('file')} />
            </>}
          </div>
        </div>
        {statusState === 'error' && <div className="plugin-install-error" role="alert" data-kb-status="error">
          {t('rendererNext.kb.statusFailed', '索引状态不可用')} {statusError}
          <SharedButton role="ghost" label={t('rendererNext.retry', '重试')} attrs={{ 'data-kb-status-retry': true }}
            onClick={() => void loadStatus()} /></div>}
        {liveUnavailable && <p role="status">{t('rendererNext.kb.liveFailed', '实时索引状态不可用，可重试刷新。')}</p>}
        {actionNotice && <p className="kb-action-notice" role="status" data-kb-action-status="success">{actionNotice}</p>}
        {actionError && !action && <p className="plugin-install-error" role="alert" data-kb-action-status="error">{actionError}</p>}
        {treeState === 'loading' && <div className="state-row" role="status" data-kb-tree-status="loading">
          <Icon name="loader" />{t('rendererNext.kb.loading', '正在读取目录…')}</div>}
        {treeState === 'error' && <div className="state-card plugin-error" role="alert" data-kb-tree-status="error">
          <Icon name="x-circle" /><div><strong>{t('rendererNext.kb.treeFailed', '读取目录失败')}</strong><p>{treeError}</p></div>
          <SharedButton role="ghost" label={t('rendererNext.retry', '重试')} attrs={{ 'data-kb-retry': true }} onClick={() => void loadTree()} />
        </div>}
        {treeState === 'ready' && <div className="kb-file-list" ref={listRef}>
          {!entries.length && <SharedEmptyState icon={search.trim() ? 'search' : 'folder'}
            status={search.trim() ? { 'data-kb-search-status': 'empty' } : tree.length ? { 'data-kb-files-status': 'empty' } : { 'data-kb-tree-status': 'empty' }}
            title={search.trim() ? t('kb.workbench.files_no_match', '无匹配文档') : !tree.length
              ? t('rendererNext.kb.empty', '暂无资料') : t('rendererNext.kb.dirEmpty', '这个目录没有文件')} />}
          <KnowledgeFileList t={t} entries={entries} status={status}
            statusLabel={file => showIndex ? statusLabel(file, t)
              : { label: t('rendererNext.kb.unknownStatus', '索引状态未知'), tone: 'unknown' }}
            checked={checked} onCheck={setSelected} currentPath={currentPath} viewerPath={viewer?.path}
            busy={busy} retrying={retrying} onRetry={retryIndex}
            readOnly={node => !spaceId && (node.path === 'external' || node.path.startsWith('external/'))}
            onOpen={node => node.type === 'dir' ? navigate(node.path) : void openFile(node)}
            onAction={startAction} />
        </div>}
        {viewer && <KnowledgeFileViewer key={(viewer.snippet ? 'citation:' : 'preview:') + viewer.path} t={t} viewer={viewer} spaceId={spaceId}
          assistantAction={assistantLabel && viewer.state === 'ready' && viewer.result.ok &&
            <SharedButton role="ghost" attrs={{ 'data-kb-to-assistant': viewer.path, title: assistantLabel }}
              disabled={busy || wrongSpace} label={attaching ? t('common.loading') : assistantLabel}
              onClick={() => void attachToAssistant(viewer.path)} />}
          onRetry={() => openSource(viewer.path)} onClose={() => {
            viewerRequest.current += 1;
            setViewer(null);
            Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-kb-file-path]') ?? [])
              .find(button => button.dataset.kbFilePath === viewer.path)?.focus();
          }} />}
      </section>
      {duplicateBatch && (
        <ContactsDialog
          title={t('rendererNext.kb.duplicatesTitle', '文件已存在')}
          description={t('rendererNext.kb.targetDir', '目标目录：{path}', { path: duplicateBatch.directory || t('rendererNext.kb.personal', '个人库') })}
          initialFocus="[data-kb-duplicate-cancel]"
          onClose={() => { if (!importBusy) setDuplicateBatch(null); }}
          footer={<>
            <SharedButton role="secondary" label={t('contexts.upload_duplicate_keep', '跳过重复文件')} disabled={importBusy}
              attrs={{ 'data-kb-duplicate-cancel': true }} onClick={() => setDuplicateBatch(null)} />
            <SharedButton role="primary" label={importBusy ? t('rendererNext.kb.importing', '正在导入…') : t('contexts.upload_duplicate_override', '仍要导入一份')}
              attrs={{ 'data-kb-duplicate-confirm': true }} disabled={importBusy} onClick={() => void confirmDuplicates()} />
          </>}>
          <ul data-kb-duplicate-list>
            {duplicateBatch.rows.map(row => <li key={row.token}><strong>{row.name}</strong> · {row.existingPath}</li>)}
          </ul>
        </ContactsDialog>
      )}
      {action && (
        <ContactsDialog
          alert={action.kind === 'delete'}
          title={action.kind === 'mkdir' ? t('rendererNext.kb.newFolder', '新建文件夹')
            : action.kind === 'rename' ? t('rendererNext.kb.rename', '重命名')
              : t('rendererNext.kb.delete', '删除')}
          description={action.kind === 'delete'
            ? t('rendererNext.kb.confirmRemoval', '确认删除「{name}」？', { name: action.node?.name || '' })
            : t('rendererNext.kb.targetDir', '目标目录：{path}', { path: action.directory || libraryName })}
          onClose={closeAction}
          initialFocus={action.kind === 'delete' ? '[data-kb-action-cancel]' : '[data-kb-action-input]'}
          footer={<>
            <SharedButton role="secondary" attrs={{ 'data-kb-action-cancel': true }} disabled={actionBusy}
              onClick={closeAction} label={t('common.cancel', '取消')} />
            <SharedButton role={action.kind === 'delete' ? 'danger' : 'primary'} attrs={{ 'data-kb-action-confirm': true }}
              disabled={actionBusy || (action.kind !== 'delete' && !action.value.trim())} onClick={() => void runAction()}
              label={actionBusy ? t('rendererNext.kb.working', '正在处理…') : action.kind === 'delete' ? t('rendererNext.kb.delete', '删除')
                : action.kind === 'rename' ? t('rendererNext.kb.rename', '重命名') : t('rendererNext.kb.create', '创建')} />
          </>}>
          <div data-kb-action-dialog={action.kind}>
            {action.kind === 'delete' ? <p>{action.node?.path}</p> : (
              <>
                <label htmlFor="kb-action-name">{t('rendererNext.kb.name', '名称')}</label>
                <SharedField id="kb-action-name" attrs={{ 'data-kb-action-input': true }} disabled={actionBusy} value={action.value}
                  onChange={value => setAction(current => current ? { ...current, value } : current)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) void runAction();
                  }} />
              </>
            )}
            {action.kind === 'mkdir' && !spaceId && !action.directory && <LibraryCoverFields
              t={t} value={libraryDraft} onChange={setLibraryDraft} disabled={actionBusy} onError={setActionError} />}
            {actionError && <p className="plugin-install-error" role="alert" data-kb-action-error>{actionError}</p>}
          </div>
        </ContactsDialog>
      )}
    </section>
  );
}
