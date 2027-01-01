import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent } from 'react';
import {
  createKbDirectory, deleteKbEntry, importDroppedKbFiles, importKbDuplicate, openKbFile, pickAndImportKbDirectory, pickAndImportKbFiles,
  readKbStatus, readKbTree, reconcileKbFiles, renameKbEntry, reprocessKbFile, revealKbEntry, subscribeKbEvents,
  type KbLiveEvent, type KbNode, type KbStatusFile,
} from '../api/kb';
import { hasDroppedFiles, leftDropBoundary, readDroppedFiles } from '../utils/fileDrop';
import { deleteKbEntries, type KbBatchItem, type KbBatchReceipt } from '../api/kbBatch';
import { importWebUrl, migratePersonalLibrary, transferLibraryEntries, type KbTransferItem } from '../api/kbImport';
import { createSharedKnowledgeBase, deleteSharedKnowledgeBase, listSpaces, updateWorkspace, type SpaceItem } from '../api/spaces';
import { isSameKbLibraryScope, makeKbLibraryScope, type KbLibraryScope } from '../api/kbCommon';
import { ContactsDialog } from './ContactsDialog';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { KnowledgeGraphReview } from './KnowledgeGraphReview';
import { resolveLibrarySelection } from './librarySelection';
import { LibraryActions, type LibraryJob } from './LibraryTransfer';
import { KnowledgeLibraryMetadata, LibraryCoverFields } from './KnowledgeLibraryMetadata';
import { KnowledgeLibraryCreateDialog, type LibraryCreateKind } from './KnowledgeLibraryCreateDialog';
import { readLibraryMeta, saveLibraryMeta, type LibraryMeta, type Evidence } from '../api/kbWorkflows';
import { KnowledgeBaseNotes } from './KnowledgeBaseNotes';
import { KnowledgeDiscover } from './KnowledgeDiscover';
import { KB_DISCOVER_UI_ENABLED, KB_NOTES_UI_ENABLED } from './knowledgeFeatureFlags';
import { KnowledgeBaseDirectory, type KbDirectoryAction, type KbDirectoryTarget } from './KnowledgeBaseDirectory';
import { KnowledgeWorkbenchShell, resolveWorkbenchBreakpoint } from './KnowledgeWorkbenchShell';
import { KnowledgeLibraryProfileCard, type KbProfileMenuAction } from './KnowledgeLibraryProfileCard';
import { KnowledgeContentToolbar, type KbImportKind } from './KnowledgeContentToolbar';
import { KnowledgeFileContextMenu, type KbFileMenuAction, type KbFileMenuTarget } from './KnowledgeFileContextMenu';
import { KnowledgeGlossaryManager } from './KnowledgeGlossaryManager';
import { useWorkbenchColumns } from './useWorkbenchColumns';
import { KnowledgeWebImportDialog } from './KnowledgeWebImportDialog';
import { KnowledgeLibraryTransferDialog, type SourceSelection } from './KnowledgeLibraryTransferDialog';
import { KnowledgeBatchBar } from './KnowledgeBatchBar';
import { KnowledgeFileViewer, type KnowledgeViewer } from './KnowledgeFileViewer';
import { KnowledgeFileList, listEntries, type SortBy } from './KnowledgeFileList';
import { KnowledgeRecycle } from './KnowledgeRecycle';
import { Checkbox, SharedButton, SharedField } from './SharedFormControls';
import { SharedEmptyState, SharedModuleHeader, SharedTabs } from './SharedPageParts';
import './knowledge-base.css';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function transferErrorText(error: string | undefined, t: T): string {
  const key = {
    target_exists: 'rendererNext.kb.error.targetExists',
    not_found: 'rendererNext.kb.error.notFound',
    recycle_failed: 'rendererNext.kb.error.recycleFailed',
    account_changed: 'rendererNext.kb.error.accountChanged',
    nested_parent_selected: 'rendererNext.kb.error.nested',
    external_forbidden: 'rendererNext.kb.error.externalForbidden',
    source_delete_failed: 'rendererNext.kb.error.sourceDeleteFailed',
    rollback_failed: 'rendererNext.kb.error.rollbackFailed',
    invalid_url: 'rendererNext.kb.error.invalidUrl',
    fetch_failed: 'rendererNext.kb.error.fetchFailed',
    write_failed: 'rendererNext.kb.error.writeFailed',
    invalid_mode: 'rendererNext.kb.error.invalid',
    invalid_batch: 'rendererNext.kb.error.invalid',
    invalid_path: 'rendererNext.kb.error.invalid',
  }[error || ''] || 'rendererNext.kb.error.invalid';
  return t(key, '请求无效');
}

function transferFailures(results: KbTransferItem[] | undefined, t: T): string {
  return (results || []).filter(item => !item.ok)
    .map(item => `${item.source} · ${transferErrorText(item.error, t)}`).join('\n');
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
  accountKey: string;
  send: (job: LibraryJob) => void;
};

type PendingDirectoryAction = { token: number; action: KbDirectoryAction; target: KbDirectoryTarget };
type WorkbenchController = ReturnType<typeof useWorkbenchColumns>;

export function KnowledgeBasePage({ t, accountGeneration, accountKey, visible, send, education }: KnowledgeBaseProps & { visible: boolean; education: boolean }) {
  const [spaces, setSpaces] = useState<SpaceItem[]>([]);
  const [spaceId, setSpaceId] = useState('');
  const [currentPath, setCurrentPath] = useState('');
  const [personalTree, setPersonalTree] = useState<KbNode[]>([]);
  const [sidebarHidden, setSidebarHidden] = useState(() => typeof window !== 'undefined' && resolveWorkbenchBreakpoint(window.innerWidth) === 'narrow');
  const workbench = useWorkbenchColumns({
    storageKey: 'kb.workbench.columns',
    initialAssistantOpen: typeof window === 'undefined' || resolveWorkbenchBreakpoint(window.innerWidth) === 'wide',
  });
  const pendingActionToken = useRef(0);
  const [pendingDirectoryAction, setPendingDirectoryAction] = useState<PendingDirectoryAction>();
  const startDirectoryAction = (target: KbDirectoryTarget, action: KbDirectoryAction) => {
    const token = ++pendingActionToken.current;
    setPendingDirectoryAction({ token, action, target });
    setSpaceId(target.scopeId);
    setCurrentPath(target.kind === 'node' ? target.node.path : '');
  };
  const [tab, setTab] = useState<'library' | 'notes' | 'discover'>('library');
  const [notesVisited, setNotesVisited] = useState(false);
  const [notesCreateRequest, setNotesCreateRequest] = useState(0);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const space = spaces.find(item => item.space_id === spaceId);
  const currentScope = makeKbLibraryScope({
    spaceId,
    dir: currentPath,
    isExternal: !spaceId && (currentPath === 'external' || currentPath.startsWith('external/')),
  });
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

  const title = t('sidebar.kb', '知识库');
  return <section className="module-page kb-page" data-kb hidden={!visible} aria-label={title}>
    {(KB_NOTES_UI_ENABLED || KB_DISCOVER_UI_ENABLED || education) && <SharedModuleHeader
      title={title}
      className="kb-heading"
      tabs={(KB_NOTES_UI_ENABLED || KB_DISCOVER_UI_ENABLED) ? <SharedTabs label={title} value={tab} onChange={next => {
        setTab(next);
        if (next === 'notes') setNotesVisited(true);
      }} className="kb-tabs" items={[
        { value: 'library', label: t('rendererNext.kb.materials', '资料'),
          attrs: { id: 'kb-tab-library', 'data-kb-tab': 'library', 'aria-controls': 'kb-panel-library' } },
        ...(KB_NOTES_UI_ENABLED ? [{
          value: 'notes' as const, label: t('kb.eco.nav_notes', '笔记'),
          attrs: { id: 'kb-tab-notes', 'data-kb-tab': 'notes', 'aria-controls': 'kb-panel-notes' },
        }] : []),
        ...(KB_DISCOVER_UI_ENABLED ? [{
          value: 'discover' as const, label: t('kb.discover.tab_discover', '发现'),
          attrs: { id: 'kb-tab-discover', 'data-kb-tab': 'discover', 'aria-controls': 'kb-panel-discover' },
        }] : []),
      ]} /> : undefined}
      actions={education && visible && tab === 'library' && !spaceId ? <KnowledgeGraphReview t={t} /> : undefined}
    />}
    <div id="kb-panel-library" role={KB_NOTES_UI_ENABLED || KB_DISCOVER_UI_ENABLED ? 'tabpanel' : 'region'} aria-label={title} hidden={tab !== 'library'}>
      {visible && tab === 'library' && <KnowledgeBaseLibrary key={`${currentScope.kind}:${currentScope.spaceId ?? 'personal'}`}
        t={t} accountGeneration={accountGeneration} accountKey={accountKey} send={send} space={space} spaces={spaces}
        setSpaceId={setSpaceId} setSpaces={setSpaces} retrySpaces={error ? () => setReload(value => value + 1) : undefined}
        pendingDirectoryAction={pendingDirectoryAction}
        onPendingDirectoryActionConsumed={token => setPendingDirectoryAction(current => current?.token === token ? undefined : current)}
        startDirectoryAction={startDirectoryAction}
        onOpenNotes={() => {
          setNotesVisited(true);
          setTab('notes');
          setNotesCreateRequest(value => value + 1);
        }}
        currentPath={currentPath} setCurrentPath={setCurrentPath}
        personalTree={personalTree} setPersonalTree={setPersonalTree}
        sidebarHidden={sidebarHidden} toggleSidebar={() => setSidebarHidden(value => !value)}
        workbench={workbench} />}
    </div>
    {KB_NOTES_UI_ENABLED && <div id="kb-panel-notes" role="tabpanel" aria-labelledby="kb-tab-notes" hidden={tab !== 'notes'}>
      {notesVisited && <KnowledgeBaseNotes key={`notes:${spaceId}`} t={t} accountGeneration={accountGeneration}
        spaces={spaces} active={visible && tab === 'notes'} spaceId={spaceId} createRequest={notesCreateRequest} />}
    </div>}
    {KB_DISCOVER_UI_ENABLED && <div id="kb-panel-discover" role="tabpanel" aria-labelledby="kb-tab-discover"
      hidden={tab !== 'discover'} className="kb-discover-panel">
      {tab === 'discover' && <KnowledgeDiscover t={t} onOpenSource={path => {
        setTab('library');
        setSpaceId('');
        setCurrentPath(path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
      }} />}
    </div>}
  </section>;
}

function KnowledgeBaseLibrary({
  t, accountGeneration, accountKey, send, space, spaces, setSpaceId, setSpaces, retrySpaces, currentPath, setCurrentPath,
  personalTree, setPersonalTree, sidebarHidden, toggleSidebar, workbench, pendingDirectoryAction, onPendingDirectoryActionConsumed,
  startDirectoryAction, onOpenNotes,
}: KnowledgeBaseProps & {
  workbench: WorkbenchController;
  space?: SpaceItem;
  spaces: SpaceItem[];
  setSpaceId: (id: string) => void;
  setSpaces: (spaces: SpaceItem[]) => void;
  retrySpaces?: () => void;
  currentPath: string;
  setCurrentPath: (path: string) => void;
  personalTree: KbNode[];
  setPersonalTree: (nodes: KbNode[]) => void;
  sidebarHidden: boolean;
  toggleSidebar: () => void;
  pendingDirectoryAction?: PendingDirectoryAction;
  onPendingDirectoryActionConsumed: (token: number) => void;
  startDirectoryAction: (target: KbDirectoryTarget, action: KbDirectoryAction) => void;
  onOpenNotes: () => void;
}) {
  const spaceId = space?.space_id;
  const libraryName = space?.name || t('rendererNext.kb.allPersonal', '全部个人资料');
  const [binOpen, setBinOpen] = useState(false);
  const [details, setDetails] = useState(false);
  useEffect(() => setDetails(false), [currentPath]);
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
  const [expandedDirectories, setExpandedDirectories] = useState<ReadonlySet<string>>(new Set());
  const [refreshing, setRefreshing] = useState(false);
  const [retrying, setRetrying] = useState('');
  const [action, setAction] = useState<{ kind: 'mkdir' | 'rename' | 'delete'; node?: KbNode; workspace?: SpaceItem; value: string; directory: string } | null>(null);
  const [libraryDraft, setLibraryDraft] = useState<LibraryMeta>({});
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState('');
  const [libraryCreateKind, setLibraryCreateKind] = useState<LibraryCreateKind | null>(null);
  const [libraryCreateBusy, setLibraryCreateBusy] = useState(false);
  const [libraryCreateError, setLibraryCreateError] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [kbDragOver, setKbDragOver] = useState(false);
  const [duplicateBatch, setDuplicateBatch] = useState<{ directory: string; confirmDirectory: string; rows: Array<{ token: string; name: string; existingPath: string }> } | null>(null);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const [webImportOpen, setWebImportOpen] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferError, setTransferError] = useState('');
  const [transferRequest, setTransferRequest] = useState<{ mode: 'copy' | 'move'; source: SourceSelection; paths: string[] } | null>(null);
  const [transferConflicts, setTransferConflicts] = useState<KbTransferItem[] | null>(null);
  const [batchSelected, setBatchSelected] = useState<KbBatchItem[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchConfirm, setBatchConfirm] = useState<KbBatchItem[] | null>(null);
  const [glossaryOpen, setGlossaryOpen] = useState(false);
  const glossaryTriggerRef = useRef<HTMLButtonElement>(null);
  const [profileMeta, setProfileMeta] = useState<LibraryMeta>({});
  const [profileEditorOpen, setProfileEditorOpen] = useState(false);
  const [fileMenu, setFileMenu] = useState<{ node: KbNode; target: KbFileMenuTarget; position: { x: number; y: number }; trigger: HTMLElement | null } | null>(null);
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
  const currentSpaceIdRef = useRef(spaceId);
  currentPathRef.current = currentPath;
  currentSpaceIdRef.current = spaceId;
  const listRef = useRef<HTMLDivElement>(null);
  const profileName = !spaceId && !(currentPath === 'external' || currentPath.startsWith('external/')) && pathParts(currentPath).length === 1 ? currentPath : undefined;
  useEffect(() => {
    const account = accountGeneration.current;
    let current = true;
    if (!profileName) {
      setProfileMeta({});
      setProfileEditorOpen(false);
      return;
    }
    void readLibraryMeta(profileName).then(value => {
      if (current && accountGeneration.current === account) setProfileMeta(value);
    }).catch(() => {
      if (current && accountGeneration.current === account) setProfileMeta({});
    });
    return () => { current = false; };
  }, [accountGeneration, profileName]);

  useEffect(() => {
    if (!pendingDirectoryAction || pendingDirectoryAction.target.scopeId !== (spaceId ?? '')) return;
    const target = pendingDirectoryAction.target;
    setActionError('');
    setActionNotice('');
    setLibraryDraft({});
    setAction(target.kind === 'node' ? {
      kind: pendingDirectoryAction.action,
      node: target.node,
      directory: parentPath(target.node.path),
      value: target.node.name,
    } : {
      kind: pendingDirectoryAction.action,
      workspace: target.space,
      directory: '',
      value: target.space.name,
    });
    onPendingDirectoryActionConsumed(pendingDirectoryAction.token);
  }, [onPendingDirectoryActionConsumed, pendingDirectoryAction, spaceId]);

  const busy = actionBusy || importBusy || transferBusy || batchBusy;
  const navigate = useCallback((path: string) => {
    currentPathRef.current = path;
    viewerRequest.current += 1;
    setViewer(null);
    setDuplicateBatch(null);
    setBatchSelected([]);
    setBatchConfirm(null);
    setCurrentPath(path);
    setSearch('');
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

  const toggleDirectory = (node: KbNode) => {
    setExpandedDirectories(current => {
      const next = new Set(current);
      if (next.has(node.path)) next.delete(node.path);
      else next.add(node.path);
      return next;
    });
  };

  const generateMindMap = (path: string) => {
    setActionError('');
    send({action:'map',sourceLabel: libraryName,files:[{path,spaceId}]});
  };

  const currentNode = useMemo(() => currentPath ? findNode(tree, currentPath) : null, [tree, currentPath]);
  const children = useMemo(() => currentNode?.children ?? (currentPath ? [] :
    spaceId ? tree : tree.filter(node => node.path !== 'external')), [currentNode, currentPath, spaceId, tree]);
  const entries = useMemo(() => listEntries(children, search, sort, false, expandedDirectories), [children, search, sort, expandedDirectories]);
  const allFiles = useMemo(() => listEntries(children, '', 'name', true), [children]);
  const ready = useMemo(() => allFiles.filter(node => status.get(node.path)?.status === 'ready'), [allFiles, status]);
  const summary = { total: allFiles.length, ready: ready.length,
    failed: allFiles.filter(node => status.get(node.path)?.status === 'failed').length };
  const breadcrumb = pathParts(currentPath);
  const isExternal = !spaceId && breadcrumb[0] === 'external';
  const writable = !isExternal && treeState === 'ready' && (!currentPath || currentNode?.type === 'dir');
  const scopeLabel = t('rendererNext.kb.chooseLibrary', '选择知识库');
  const category = isExternal ? t('kb.workbench.group_external', '外部来源')
    : spaceId ? t('rendererNext.kb.workspaces', '工作空间知识库') : t('kb.workbench.group_personal', '个人知识库');
  const title = currentNode?.name || libraryName;
  const focusAfterBack = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (focusAfterBack.current) {
      const path = focusAfterBack.current;
      focusAfterBack.current = null;
      Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-kb-dir-path]') ?? [])
        .find(button => button.dataset.kbDirPath === path && button.getClientRects().length > 0)?.focus();
    }
  }, [currentPath]);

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
      if (next.workspace) {
        if (next.kind === 'rename') {
          if (value === next.workspace.name) { setAction(null); return; }
          const updated = await updateWorkspace(next.workspace.space_id, { name: value });
          if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
          const nextSpaces = await listSpaces();
          if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
          if (!nextSpaces.some(item => item.space_id === updated.space_id && item.name === value)) {
            setActionError(t('rendererNext.kb.notReadBack', '宿主未读回这次目录变更，未显示成功。'));
            return;
          }
          setSpaces(nextSpaces);
          setAction(null);
          setActionNotice(t('kb.workbench.renamed', '已重命名'));
        } else {
          await deleteSharedKnowledgeBase(next.workspace.space_id);
          if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
          const nextSpaces = await listSpaces();
          if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
          if (nextSpaces.some(item => item.space_id === next.workspace!.space_id)) {
            setActionError(t('rendererNext.kb.notReadBack', '宿主未读回这次目录变更，未显示成功。'));
            return;
          }
          setSpaces(nextSpaces);
          setAction(null);
          setSpaceId('');
          navigate('');
          return;
        }
      } else if (next.kind === 'mkdir') {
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
      } else if (next.kind === 'rename' && next.node && !next.workspace) {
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
        setBatchSelected([]);
        setAction(null);
        setActionNotice(t('kb.workbench.renamed', '已重命名'));
      } else if (next.kind === 'delete' && next.node && !next.workspace) {
        const deletedPath = next.node.path;
        const result = await deleteKbEntry(deletedPath, spaceId);
        if (!mounted.current || request !== actionRequest.current || account !== accountGeneration.current) return;
        if (result.ok !== true) {
          setActionError(['space_file_recycle_failed', 'recycle_failed'].includes(result.error)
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
        setBatchSelected(selected => selected.filter(item => item.path !== deletedPath && !item.path.startsWith(deletedPath + '/')));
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
  }, [accountGeneration, action, actionBusy, currentPath, libraryDraft, loadStatus, navigate, readTreeUntil, setSpaceId, setSpaces, spaceId, t]);

  const runKbImport = useCallback(async (
    run: () => Promise<{ canceled?: boolean; files?: Array<{
      ok?: boolean; name?: string; path?: string; target?: string; error?: string;
      reason?: string; code?: string; duplicateToken?: string; existingPath?: string;
    }>; scannedDirs?: number }>,
    targetDirectory: string,
    emptyDirNotice: boolean,
  ) => {
    if (importLock.current || actionLock.current) return;
    importLock.current = true;
    const account = accountGeneration.current;
    const originPath = currentPath;
    const originSpaceId = spaceId;
    const belongsToAccount = () => mounted.current && account === accountGeneration.current;
    const isCurrent = () => belongsToAccount() && currentSpaceIdRef.current === originSpaceId && currentPathRef.current === originPath;
    setImportBusy(true);
    setActionError('');
    setActionNotice('');
    try {
      const result = await run();
      if (!isCurrent() || ('canceled' in result && result.canceled)) return;
      const items = result.files ?? [];
      if (!items.length) {
        if (emptyDirNotice || result.scannedDirs) setActionError(t('rendererNext.kb.noImportable', '所选文件夹没有可导入的文件'));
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
      if (duplicates.length) setDuplicateBatch({ directory: targetDirectory, confirmDirectory: currentPath, rows: duplicates });
    } catch (cause) {
      if (isCurrent()) setActionError(errorText(cause));
    } finally {
      importLock.current = false;
      if (belongsToAccount()) setImportBusy(false);
    }
  }, [accountGeneration, currentPath, loadStatus, readTreeUntil, spaceId, t]);

  const importEntries = useCallback(async (kind: 'file' | 'directory', targetDirectory = currentPath) => {
    await runKbImport(
      () => (kind === 'file' ? pickAndImportKbFiles : pickAndImportKbDirectory)(targetDirectory, spaceId),
      targetDirectory,
      kind === 'directory',
    );
  }, [currentPath, runKbImport, spaceId]);

  const importDroppedEntries = useCallback(async (files: readonly File[], targetDirectory = currentPath) => {
    const dropped = Array.from(files).filter(Boolean);
    if (!dropped.length || isExternal || treeState !== 'ready' || busy) return;
    await runKbImport(
      () => importDroppedKbFiles(dropped, targetDirectory, spaceId),
      targetDirectory,
      false,
    );
  }, [busy, currentPath, isExternal, runKbImport, spaceId, treeState]);

  const confirmDuplicates = async () => {
    const batch = duplicateBatch;
    if (!batch || importLock.current || actionLock.current || currentPathRef.current !== batch.confirmDirectory) return;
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
    if (window.innerWidth <= 780 && !sidebarHidden) toggleSidebar();
    navigate(path);
  };

  const closeLibraryCreate = useCallback(() => {
    if (libraryCreateBusy) return;
    setLibraryCreateKind(null);
    setLibraryCreateError('');
  }, [libraryCreateBusy]);

  const submitLibraryCreate = useCallback(async (input: { name: string; description?: string; cover?: string }) => {
    if (!libraryCreateKind || libraryCreateBusy || !input.name.trim()) return;
    const account = accountGeneration.current;
    const isCurrent = () => mounted.current && account === accountGeneration.current;
    setLibraryCreateBusy(true);
    setLibraryCreateError('');
    try {
      if (libraryCreateKind === 'personal') {
        const created = await createKbDirectory(input.name);
        if (!isCurrent()) return;
        if (created.ok !== true) {
          setLibraryCreateError(created.error);
          return;
        }
        if (created.existed) {
          setLibraryCreateError(t('kb.workbench.rename_err_exists', '该名称已存在，请换一个名称'));
          return;
        }
        const personalTreeAfter = await readKbTree();
        if (!isCurrent()) return;
        if (findNode(personalTreeAfter, input.name)?.type !== 'dir') {
          setLibraryCreateError(t('rendererNext.kb.notReadBack', '宿主未读回这次目录变更，未显示成功。'));
          return;
        }
        let metadataError = '';
        if (input.description || input.cover) {
          try { await saveLibraryMeta(input.name, { description: input.description, cover: input.cover }); }
          catch (cause) { metadataError = errorText(cause); }
          if (!isCurrent()) return;
        }
        setPersonalTree(personalTreeAfter);
        if (!spaceId) {
          treeRef.current = personalTreeAfter;
          setTree(personalTreeAfter);
        }
        setLibraryCreateKind(null);
        selectLibrary('', input.name);
        if (metadataError) setActionError(metadataError);
        else setActionNotice(t('rendererNext.kb.libraryCreated', '知识库已创建'));
      } else {
        const space = await createSharedKnowledgeBase({ name: input.name, description: input.description, cover: input.cover });
        if (!isCurrent()) return;
        const nextSpaces = await listSpaces();
        if (!isCurrent()) return;
        if (!nextSpaces.some(item => item.space_id === space.space_id)) {
          setLibraryCreateError(t('rendererNext.kb.notReadBack', '宿主未读回这次目录变更，未显示成功。'));
          return;
        }
        setSpaces(nextSpaces);
        setLibraryCreateKind(null);
        selectLibrary(space.space_id, '');
        setActionNotice(t('rendererNext.kb.libraryCreated', '知识库已创建'));
      }
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setLibraryCreateError(errorText(cause));
    } finally {
      if (mounted.current && account === accountGeneration.current) setLibraryCreateBusy(false);
    }
  }, [accountGeneration, libraryCreateBusy, libraryCreateKind, selectLibrary, setPersonalTree, setSpaces, spaceId, t]);

  const destinationRef = (scope: KbLibraryScope) => scope.kind === 'workspace'
    ? { scope: 'space' as const, spaceId: scope.spaceId!, dir: scope.dir }
    : { scope: 'global' as const, dir: scope.dir };

  const runTransfer = async (request: NonNullable<typeof transferRequest>, confirmDuplicates = false) => {
    const account = accountGeneration.current;
    const requestScope = makeKbLibraryScope({ spaceId, dir: currentPath, isExternal });
    setTransferBusy(true);
    setTransferError('');
    try {
      const result = await transferLibraryEntries({
        mode: request.mode,
        source: request.source.spaceId
          ? { scope: 'space', spaceId: request.source.spaceId }
          : { scope: 'global' },
        paths: request.paths,
        destination: destinationRef(requestScope),
        confirmDuplicates,
      });
      if (!mounted.current || account !== accountGeneration.current) return;
      if (!isSameKbLibraryScope(requestScope, makeKbLibraryScope({
        spaceId: currentSpaceIdRef.current, dir: currentPathRef.current,
        isExternal: !currentSpaceIdRef.current && (currentPathRef.current === 'external' || currentPathRef.current.startsWith('external/')),
      }))) return;
      const conflicts = (result.results || []).filter(item => !item.ok && item.error === 'target_exists');
      if (conflicts.length && !confirmDuplicates) {
        setTransferRequest(request);
        setTransferConflicts(conflicts);
        return;
      }
      setTransferOpen(false);
      setTransferRequest(null);
      setTransferConflicts(null);
      if (result.failed) {
        setTransferError(transferFailures(result.results, t));
        setActionError(transferFailures(result.results, t));
      } else {
        setActionError('');
      }
      setActionNotice(t('rendererNext.kb.transferDone', '完成 {success} 项，失败 {failed} 项', {
        success: result.succeeded, failed: result.failed,
      }));
      if (result.succeeded) { await loadTree(); await loadStatus(); }
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setTransferError(transferErrorText(errorText(cause), t));
    } finally {
      if (mounted.current && account === accountGeneration.current) setTransferBusy(false);
    }
  };

  const runMigration = async (input: { from: string; to: string }) => {
    const account = accountGeneration.current;
    const requestScope = makeKbLibraryScope({ spaceId, dir: currentPath, isExternal });
    setTransferBusy(true);
    setTransferError('');
    try {
      const result = await migratePersonalLibrary(input);
      if (!mounted.current || account !== accountGeneration.current) return;
      if (!isSameKbLibraryScope(requestScope, makeKbLibraryScope({
        spaceId: currentSpaceIdRef.current, dir: currentPathRef.current,
        isExternal: !currentSpaceIdRef.current && (currentPathRef.current === 'external' || currentPathRef.current.startsWith('external/')),
      }))) return;
      setTransferOpen(false);
      setActionNotice(t('rendererNext.kb.migrateDone', '已复制 {success} 项，冲突 {skipped} 项，失败 {failed} 项', {
        success: result.succeeded, skipped: result.skipped, failed: result.failed,
      }));
      if (result.failed) {
        const failureText = transferFailures(result.results.map(item => ({ ...item })), t);
        setTransferError(failureText);
        setActionError(failureText);
      }
      const treeAfter = await loadTree();
      if (treeAfter) setPersonalTree(treeAfter);
      await loadStatus();
    } catch (cause) {
      if (mounted.current && account !== accountGeneration.current) return;
      setTransferError(errorText(cause));
    } finally {
      if (mounted.current && account === accountGeneration.current) setTransferBusy(false);
    }
  };

  const submitWebImport = async (url: string) => {
    const account = accountGeneration.current;
    const scope = makeKbLibraryScope({ spaceId, dir: currentPath, isExternal });
    setImportBusy(true);
    setActionError('');
    setActionNotice('');
    try {
      const result = await importWebUrl({ scope, url });
      if (!mounted.current || account !== accountGeneration.current) return;
      if (!result.ok) { setActionError(transferErrorText(result.error, t)); return; }
      setWebImportOpen(false);
      setActionNotice(t('rendererNext.kb.importWebSuccess', '已导入「{name}」', { name: result.fileName }));
      const treeAfter = await loadTree();
      if (treeAfter) setPersonalTree(treeAfter);
      await loadStatus();
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setActionError(errorText(cause));
    } finally {
      if (mounted.current && account === accountGeneration.current) setImportBusy(false);
    }
  };

  const runBatchDelete = async (items: KbBatchItem[]) => {
    const account = accountGeneration.current;
    const scope = makeKbLibraryScope({ spaceId, dir: currentPath, isExternal });
    setBatchBusy(true);
    setActionError('');
    setActionNotice('');
    try {
      const receipt: KbBatchReceipt = await deleteKbEntries({ scope, items });
      if (!mounted.current || account !== accountGeneration.current) return;
      if (!isSameKbLibraryScope(scope, makeKbLibraryScope({
        spaceId: currentSpaceIdRef.current, dir: currentPathRef.current,
        isExternal: !currentSpaceIdRef.current && (currentPathRef.current === 'external' || currentPathRef.current.startsWith('external/')),
      }))) return;
      const successful = receipt.results.filter(row => row.ok).map(row => row.path);
      if (successful.length) {
        const treeAfter = await readTreeUntil(tree => successful.every(path => !findNode(tree, path)), () =>
          mounted.current && account === accountGeneration.current);
        if (!treeAfter) setActionError(t('rendererNext.kb.notReadBack', '宿主未读回这次目录变更，未显示成功。'));
        if (currentPath && successful.some(path => currentPath === path || currentPath.startsWith(`${path}/`))) {
          navigate(successful.find(path => currentPath === path || currentPath.startsWith(`${path}/`))!.split('/').slice(0, -1).join('/'));
        }
      }
      const failures = receipt.results.filter(row => !row.ok && !(row.error === 'nested_parent_selected'
        && successful.some(parent => row.path.startsWith(parent + '/'))));
      setBatchSelected(failures.map(row => items.find(item => item.path === row.path)!).filter(Boolean));
      setBatchConfirm(null);
      const errors = failures.map(row => `${row.path} · ${transferErrorText(row.error, t)}`);
      if (receipt.recycled !== receipt.succeeded) {
        errors.push(t('rendererNext.kb.batchRecycleIncomplete', '回收记录不完整：已回收 {recycled}/{succeeded} 项。', {
          recycled: receipt.recycled, succeeded: receipt.succeeded,
        }));
      }
      if (receipt.reconcileError) {
        errors.push(t('rendererNext.kb.reconcileFailed', '删除后索引对账失败：{error}', { error: receipt.reconcileError }));
      }
      if (errors.length) setActionError(errors.join('\n'));
      else setActionNotice(t('kb.workbench.delete_done', '已删除到回收站（设置 → 回收站可恢复）'));
      await loadStatus();
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setActionError(errorText(cause));
    } finally {
      if (mounted.current && account === accountGeneration.current) setBatchBusy(false);
    }
  };

  const startAction = (kind: 'mkdir' | 'rename' | 'delete', node?: KbNode, directory = currentPath) => {
    setActionError('');
    setActionNotice('');
    setLibraryDraft({});
    setAction({ kind, node, directory: node ? parentPath(node.path) : directory, value: kind === 'rename' ? node!.name : '' });
  };

  const openFileMenu = (node: KbNode, event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    const trigger = event.currentTarget.querySelector<HTMLElement>('[data-kb-more]') ?? event.currentTarget;
    trigger.focus({ preventScroll: true });
    const bounds = trigger.getBoundingClientRect();
    setFileMenu({ node, target: { path: node.path, type: node.type },
      position: {
        x: Math.max(8, Math.min(event.clientX || bounds.left, window.innerWidth - 216)),
        y: Math.max(8, Math.min(event.clientY || bounds.bottom, window.innerHeight - 198)),
      }, trigger });
  };

  const runFileMenuAction = async (action: KbFileMenuAction, node: KbNode) => {
    if (action.kind === 'reveal') {
      setActionError('');
      setActionNotice('');
      try {
        await revealKbEntry({ path: node.path, ...(spaceId ? { spaceId } : {}) });
        setActionNotice(t('rendererNext.kb.revealed', '已在文件夹中定位'));
      } catch (cause) {
        setActionError(errorText(cause));
      }
      return;
    }
    if (action.kind === 'mindmap') {
      if (status.get(node.path)?.status !== 'ready') {
        setActionError(t('rendererNext.kb.unknownStatus', '索引状态未知'));
        return;
      }
      setActionError('');
      generateMindMap(node.path);
      return;
    }
    if (action.kind === 'open') { if (node.type === 'file') void openFile(node); else navigate(node.path); return; }
    startAction(action.kind, node);
  };

  const runProfileAction = (action: KbProfileMenuAction) => {
    if (action === 'refresh') {
      setSort('name');
      void refresh();
      return;
    }
    if (spaceId && space) {
      startDirectoryAction({ kind: 'workspace', scopeId: spaceId, space }, action);
      return;
    }
    if (!profileName) return;
    const node = tree.find(item => item.path === profileName);
    if (node?.type === 'dir') startAction(action, node);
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

  const picked = useMemo(() => resolveLibrarySelection(tree, batchSelected, spaceId),
    [tree, batchSelected, spaceId]);
  const checkedPaths = useMemo(() => new Set(batchSelected.map(item => item.path)), [batchSelected]);
  const selectionReady = treeState === 'ready' && picked !== null;
  const showIndex = statusState === 'ready' && treeState === 'ready';
  const canDropImport = writable && !busy && !importLock.current && !actionLock.current;
  const handleKbDragOver = (event: ReactDragEvent<HTMLElement>) => {
    if (event.defaultPrevented) {
      if (kbDragOver) setKbDragOver(false);
      return;
    }
    if (!canDropImport || !hasDroppedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!kbDragOver) setKbDragOver(true);
  };
  const handleKbDragLeave = (event: ReactDragEvent<HTMLElement>) => {
    if (leftDropBoundary(event.currentTarget, event.relatedTarget)) setKbDragOver(false);
  };
  const handleKbDrop = (event: ReactDragEvent<HTMLElement>) => {
    if (event.defaultPrevented) {
      if (kbDragOver) setKbDragOver(false);
      return;
    }
    if (!canDropImport || !hasDroppedFiles(event.dataTransfer)) return;
    event.preventDefault();
    setKbDragOver(false);
    const files = readDroppedFiles(event.dataTransfer);
    if (files.length) void importDroppedEntries(files, currentPath);
  };
  return (
    <section data-kb-space={spaceId || ''} className="kb-workbench-owner">
      <KnowledgeWorkbenchShell
        t={t}
        library={<KnowledgeBaseDirectory t={t} personal={space ? personalTree : tree} space={space} spaces={spaces} tree={tree}
        currentPath={currentPath} onSelect={selectLibrary} retry={retrySpaces} disabled={busy || treeState !== 'ready'}
        onCreatePersonal={() => setLibraryCreateKind('personal')} onCreateShared={() => setLibraryCreateKind('workspace')}
        onDirectoryAction={startDirectoryAction}
        onDropFiles={canDropImport ? (files, dirPath) => void importDroppedEntries(files, dirPath) : undefined}
        sidebarHidden={sidebarHidden} onToggleSidebar={toggleSidebar}
        footer={<div className="kb-tree-footer">
          <SharedButton role="ghost" icon="trash" label={t('settings.recycle.title')} disabled={busy}
            attrs={{ 'data-kb-bin': true }} onClick={() => setBinOpen(true)} />
          {statusState === 'loading' && <small role="status">{t('rendererNext.kb.statusLoading')}</small>}
          {showIndex && <small data-kb-summary><Icon name={summary.failed ? 'warning' : 'check-circle'} />
            {t('rendererNext.kb.summary', undefined, summary)}</small>}
        </div>} />}
      content={<section className={kbDragOver ? 'kb-files is-drag-over' : 'kb-files'} data-kb-drop-active={kbDragOver || undefined}
        aria-label={t('rendererNext.kb.files', '目录文件')}
        onDragOver={handleKbDragOver} onDragLeave={handleKbDragLeave} onDrop={handleKbDrop}>
        <div className="kb-breadcrumb" data-kb-breadcrumb>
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
            {currentPath && <SharedButton role="ghost" label={libraryName} onClick={() => navigate('')} />}
            {breadcrumb.map((segment, index) => {
              const path = breadcrumb.slice(0, index + 1).join('/');
              return <span key={path}><Icon name="chevron-right" />
                <SharedButton role="ghost" label={segment} attrs={{ 'data-kb-crumb': path, title: path }}
                  onClick={() => navigate(path)} /></span>;
            })}
          </div>
          {!currentPath && <span>{category}</span>}
        </div>
        {binOpen && <KnowledgeRecycle t={t} accountGeneration={accountGeneration} onClose={() => setBinOpen(false)}
          onRestore={async () => {
            const account = accountGeneration.current;
            const [nextSpaces, nextPersonal] = await Promise.all([listSpaces(), spaceId ? readKbTree() : undefined]);
            if (!mounted.current || account !== accountGeneration.current) return;
            setSpaces(nextSpaces);
            if (nextPersonal) setPersonalTree(nextPersonal);
            await Promise.all([loadTree(true), loadStatus()]);
          }} />}
        <KnowledgeContentToolbar t={t} count={entries.length} search={search} sortBy={sort}
          heading={<div className="kb-current-head">
            <h3 title={title}>{title}</h3>
            <SharedButton iconOnly icon="info" label={t('kb.ui.details')}
              attrs={{ 'data-kb-details': true, 'aria-expanded': String(details) }}
              onClick={() => setDetails(value => !value)} />
          </div>}
          selecting={!!batchSelected.length}
          busy={busy || treeState !== 'ready'} refreshing={refreshing}
          libraryEmpty={treeState === 'ready' && !search.trim() && !children.length}
          canCreateFolder={writable} canImport={!isExternal} showGlossary={!isExternal}
          glossaryTriggerRef={glossaryTriggerRef}
          onSearchChange={setSearch} onSortChange={setSort} onRefresh={() => { setSort('name'); void refresh(); }}
          onOpenGlossary={() => setGlossaryOpen(true)}
          onImport={(kind: KbImportKind) => {
            if (kind === 'files') void importEntries('file');
            else if (kind === 'folder') void importEntries('directory');
            else if (kind === 'web') setWebImportOpen(true);
            else if (kind === 'transfer') { setTransferError(''); setTransferOpen(true); }
            else if (kind === 'note-import') void importEntries('file', 'notes');
            else if (kind === 'note-new') onOpenNotes();
            else startAction('mkdir');
          }} />
        <div className="kb-details" hidden={!details}>
          <KnowledgeLibraryProfileCard t={t} title={profileName || libraryName} ownerLabel={t('rendererNext.kb.profile.owner', '我')}
            description={isExternal ? t('kb.workbench.external_description', '内容由来源同步管理。')
              : spaceId ? space?.description : profileMeta.description}
            cover={spaceId ? space?.cover : profileMeta.cover} categoryLabel={category}
            shareVisible={false}
            disabled={busy || treeState !== 'ready'} editable={!!profileName}
            onEditProfile={() => setProfileEditorOpen(true)}
            onAction={runProfileAction} />
          <KnowledgeLibraryMetadata key={'profile-editor:' + (profileName || '')} t={t} name={profileName}
            open={profileEditorOpen} onClose={() => setProfileEditorOpen(false)}
            onSaved={value => setProfileMeta(value)} />
        </div>
        {(children.length > 0 || batchSelected.length > 0) && <div className="kb-selection" data-active={!!batchSelected.length}>
          <small role="status" data-library-count={picked?.length} data-kb-batch-count={batchSelected.length || undefined}>
            {!batchSelected.length ? t('kb.ui.hint') : treeState === 'loading' ? t('common.loading')
              : !selectionReady ? t('libraryBot.incomplete')
              : !picked.length ? t('libraryBot.empty')
              : picked.length !== batchSelected.length
                ? t('kb.ui.effective', undefined, { count: batchSelected.length, usable: picked.length })
                : t('rendererNext.kb.batch.selected', undefined, { count: picked.length })}
          </small>
          <LibraryActions t={t} send={job => send({ ...job, sourceLabel: space?.name || category })}
            files={picked ?? []} disabled={busy || !selectionReady}/>
          {batchSelected.length > 0 && <KnowledgeBatchBar t={t} busy={busy}
            onDelete={() => setBatchConfirm(batchSelected)}
            onCancel={() => setBatchSelected([])} />}
        </div>}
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
        {treeState === 'ready' && (children.length > 0 || !!search.trim()) && <div className="kb-file-list" ref={listRef}>
          {!!entries.length && <div className="kb-columns">
            <Checkbox id="kb-select-visible" label={t('kb.ui.all')}
              value={entries.every(node => checkedPaths.has(node.path))}
              disabled={busy} onChange={include => {
                const visible = new Set(entries.map(node => node.path));
                const retained = batchSelected.filter(item => !visible.has(item.path));
                setBatchSelected(include ? retained.concat(entries.map(({ path, type }) => ({ path, type }))) : retained);
              }} />
            <span>{t('kb.workbench.sort_name')} ({entries.length})</span><span>{t('kb.ui.size')}</span>
            <span>{t('kb.workbench.sort_updated')}</span>
          </div>}
          {!entries.length && search.trim() && <>
            <SharedButton role="ghost" label={t('kb.ui.clear')} onClick={() => setSearch('')} />
            <SharedEmptyState icon="search"
            status={{ 'data-kb-search-status': 'empty' }}
            title={t('kb.workbench.files_no_match', '无匹配文档')} /></>}
          <KnowledgeFileList t={t} entries={entries} status={status}
            statusLabel={file => showIndex ? statusLabel(file, t)
              : { label: t('rendererNext.kb.unknownStatus', '索引状态未知'), tone: 'unknown' }}
            checked={batchSelected.map(item=>item.path)}
            batchChecked={batchSelected.map(item => item.path)}
            onBatchCheck={(paths, type) => setBatchSelected(paths.map(path => ({ path, type: findNode(tree,path)?.type ?? type })))}
            currentPath={currentPath} viewerPath={viewer?.path}
            busy={busy} retrying={retrying} onRetry={retryIndex}
            readOnly={node => !spaceId && (node.path === 'external' || node.path.startsWith('external/'))}
            onOpen={node => void openFile(node)}
            onToggleDirectory={toggleDirectory}
            expandedDirectories={expandedDirectories}
            onGenerateMindmap={generateMindMap}
            onContextMenu={openFileMenu}
            onDropFiles={canDropImport ? (files, dirPath) => void importDroppedEntries(files, dirPath) : undefined} />
        </div>}
        {fileMenu && <KnowledgeFileContextMenu t={t}
          target={fileMenu.target} readOnly={!spaceId && (fileMenu.target.path === 'external' || fileMenu.target.path.startsWith('external/'))}
          disabled={busy} position={fileMenu.position} trigger={fileMenu.trigger}
          onClose={() => setFileMenu(null)}
          onAction={action => void runFileMenuAction(action, fileMenu.node)} />}
        {!isExternal && <KnowledgeGlossaryManager t={t} open={glossaryOpen}
          scope={{ kind: spaceId ? 'workspace' : 'personal',
            spaceId: spaceId ?? null, dir: currentPath || '' }}
          onClose={() => {
            setGlossaryOpen(false);
            requestAnimationFrame(() => glossaryTriggerRef.current?.focus({ preventScroll: true }));
          }} onChanged={() => void loadTree(true)} />}
        {viewer && <KnowledgeFileViewer key={(viewer.snippet ? 'citation:' : 'preview:') + viewer.path} t={t} viewer={viewer} spaceId={spaceId}
          assistantAction={viewer.state === 'ready' && viewer.result.ok &&
            <LibraryActions t={t} files={[{path: viewer.path, spaceId}]} disabled={busy} send={job=>{setViewer(null);send({ ...job, sourceLabel: libraryName });}}/>}
          onRetry={() => openSource(viewer.path)} onSaved={() => void loadTree(true)} onClose={() => {
            viewerRequest.current += 1;
            setViewer(null);
            Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-kb-file-path]') ?? [])
              .find(button => button.dataset.kbFilePath === viewer.path)?.focus();
          }} />}
      </section>}
      libraryVisible={!sidebarHidden}
      onLibraryVisibleChange={visible => { if (visible === sidebarHidden) toggleSidebar(); }}
      assistantOpen={false}
      onAssistantOpenChange={workbench.setAssistantOpen}
      onResetColumns={workbench.reset}
      libraryWidth={workbench.columns.libraryWidth}
      assistantWidth={workbench.columns.assistantWidth}
      onLibraryWidthChange={workbench.setLibraryWidth}
      onAssistantWidthChange={workbench.setAssistantWidth}
    />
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
      {libraryCreateKind && (
        <KnowledgeLibraryCreateDialog
          t={t}
          kind={libraryCreateKind}
          busy={libraryCreateBusy}
          error={libraryCreateError}
          onClose={closeLibraryCreate}
          onSubmit={value => void submitLibraryCreate(value)}
        />
      )}
      {webImportOpen && <KnowledgeWebImportDialog t={t} busy={importBusy} error={actionError}
        onClose={() => { if (!importBusy) setWebImportOpen(false); }} onSubmit={url => void submitWebImport(url)} />}
      {transferOpen && <KnowledgeLibraryTransferDialog t={t} busy={transferBusy} error={transferError}
        destinationLabel={currentPath || libraryName} destinationIsPersonal={!spaceId && !isExternal}
        destinationSpaceId={spaceId}
        spaces={spaces} onClose={() => { if (!transferBusy) setTransferOpen(false); }}
        onTransfer={request => { setTransferRequest(request); setTransferConflicts(null); void runTransfer(request); }}
        onMigrate={input => void runMigration(input)} />}
      {transferConflicts && transferRequest && <ContactsDialog alert
        title={t('rendererNext.kb.transferConflictTitle', '目标文件已存在')}
        description={t('rendererNext.kb.transferConflictDescription', '跳过冲突可保留目标文件；确认后将为来源文件生成副本。')}
        initialFocus="[data-kb-transfer-conflict-skip]"
        onClose={() => { if (!transferBusy) { setTransferConflicts(null); setTransferRequest(null); } }}
        footer={<>
          <SharedButton role="secondary" attrs={{ 'data-kb-transfer-conflict-skip': true }} disabled={transferBusy}
            onClick={() => { setTransferConflicts(null); setTransferRequest(null); }}
            label={t('contexts.upload_duplicate_keep', '跳过重复文件')} />
          <SharedButton role="primary" attrs={{ 'data-kb-transfer-conflict-copy': true }} disabled={transferBusy}
            onClick={() => { const request = transferRequest; const conflicts = transferConflicts; setTransferConflicts(null); if (request) void runTransfer(request, true); void conflicts; }}
            label={transferBusy ? t('rendererNext.kb.working', '正在处理…') : t('rendererNext.kb.transferCreateCopy', '生成副本')} />
        </>}>
        <ul data-kb-transfer-conflict-list>
          {transferConflicts.map(item => <li key={item.source}>{item.source} · {item.destination}</li>)}
        </ul>
      </ContactsDialog>}
      {batchConfirm && <ContactsDialog alert
        title={t('rendererNext.kb.batch.deleteTitle', '删除到回收站')}
        description={t('rendererNext.kb.batch.deleteConfirm', '将 {total} 个文件和 {dirs} 个文件夹从「{library}」移到回收站。', {
          total: batchConfirm.filter(item => item.type === 'file').length,
          dirs: batchConfirm.filter(item => item.type === 'dir').length, library: libraryName,
        })}
        initialFocus="[data-kb-batch-cancel-dialog]"
        onClose={() => { if (!batchBusy) setBatchConfirm(null); }}
        footer={<>
          <SharedButton role="secondary" attrs={{ 'data-kb-batch-cancel-dialog': true }} disabled={batchBusy}
            onClick={() => setBatchConfirm(null)} label={t('common.cancel', '取消')} />
          <SharedButton role="danger" attrs={{ 'data-kb-batch-delete-confirm': true }} disabled={batchBusy}
            onClick={() => void runBatchDelete(batchConfirm)}
            label={batchBusy ? t('rendererNext.kb.working', '正在处理…') : t('rendererNext.kb.batch.delete', '删除到回收站')} />
        </>}>
        <p data-kb-batch-nested-warning>{t('rendererNext.kb.batch.nestedWarning', '父目录选中时，子项会一并删除。')}</p>
        <ul data-kb-batch-confirm-list>
          {batchConfirm.map(item => <li key={item.path}>{item.path}</li>)}
        </ul>
      </ContactsDialog>}
      {action && (
        <ContactsDialog
          alert={action.kind === 'delete'}
          title={action.kind === 'mkdir' ? t('rendererNext.kb.newFolder', '新建文件夹')
            : action.kind === 'rename' ? t('rendererNext.kb.rename', '重命名')
              : action.workspace ? t('kb.workbench.delete_to_trash', '删除到回收站')
                : t('kb.workbench.delete_to_trash', '删除到回收站')}
          description={action.kind === 'delete'
            ? action.workspace
              ? t('kb.ui.workspaceDelete', undefined, { name: action.workspace.name })
              : t('rendererNext.kb.deleteConfirm', '确认删除「{name}」？删除后可在回收站恢复。', { name: action.node?.name || '' })
            : t('rendererNext.kb.targetDir', '目标目录：{path}', { path: action.directory || libraryName })}
          onClose={closeAction}
          initialFocus={action.kind === 'delete' ? '[data-kb-action-cancel]' : '[data-kb-action-input]'}
          footer={<>
            <SharedButton role="secondary" attrs={{ 'data-kb-action-cancel': true }} disabled={actionBusy}
              onClick={closeAction} label={t('common.cancel', '取消')} />
            <SharedButton role={action.kind === 'delete' ? 'danger' : 'primary'} attrs={{ 'data-kb-action-confirm': true }}
              disabled={actionBusy || (action.kind !== 'delete' && !action.value.trim())} onClick={() => void runAction()}
              label={actionBusy ? t('rendererNext.kb.working', '正在处理…') : action.kind === 'delete'
                ? action.workspace ? t('kb.workbench.delete_to_trash', '删除到回收站')
                  : t('kb.workbench.delete_to_trash', '删除到回收站')
                : action.kind === 'rename' ? t('rendererNext.kb.rename', '重命名') : t('rendererNext.kb.create', '创建')} />
          </>}>
          <div data-kb-action-dialog={action.kind}>
            {action.kind === 'delete' ? <p>{action.workspace ? action.workspace.name : action.node?.path}</p> : (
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
