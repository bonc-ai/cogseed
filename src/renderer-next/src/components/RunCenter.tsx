import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { optionalRunCenterRead, reportRunCenterIssue } from '../api/runCenterLog';
import { listBots, type Bot } from '../api/directory';
import {
  readExternalAgents,
  readRemoteAgentNodes,
  type ExternalAgentsSnapshot,
  type RemoteAgentNode,
} from '../api/externalAgents';
import {
  actOnRunCenterTask,
  affectsRunCenterDetail,
  archiveRunCenterTasksBatch,
  listRunCenterWorktrees,
  purgeArchivedRunCenterTasks,
  readRunCenterAgents,
  readRunCenterBoard,
  readRunCenterDiagnostics,
  readRunCenterRuntime,
  recoverRunCenterTasks,
  restartRunCenterRuntime,
  runCenterTaskKindLabel,
  runCenterTaskTitle,
  watchRunCenterBoard,
  type BoardTask,
  type RunCenterAgentRegistry,
  type RunCenterDiagnostics,
  type RuntimeStatus,
  type WorktreeProjection,
} from '../api/runCenter';
import { listSpaces, type SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Glyph } from './Icon';
import { useRunCenterMinute } from './RunCenterClock';
import { Button } from './SharedFormControls';
import { SharedModuleHeader, SharedTabs } from './SharedPageParts';
import { RunCenterAnalyticsView } from './RunCenterAnalyticsView';
import type { AgentIdentity } from './RunCenterAvatar';
import {
  formatTaskTime,
  isTaskActive,
  RunCenterDetail,
} from './RunCenterDetail';
import { RunCenterFleetView, type FleetSectionFocus } from './RunCenterFleetView';
import { RunCenterLaunchpad, type LaunchpadDraft } from './RunCenterLaunchpad';
import { computeOverviewMetrics, RunCenterOverviewBand } from './RunCenterOverviewBand';
import { RunCenterTable, type LedgerTab } from './RunCenterTable';
import { isTaskArchivable, isTaskPurgeable, processTaskSelection } from './runCenterCleanup';
import { useLatestRequest } from './useLatestRequest';
import './run-center.css';

type T = ReturnType<typeof useI18n>['t'];
type MainView = 'ops' | 'fleet' | 'stats';

const NOTIFY_STORAGE_KEY = 'cogseed.runCenter.notify';

function isLiveRunning(task: BoardTask): boolean {
  return task.column !== 'archived'
    && (task.column === 'running' || task.status === 'running' || task.status === 'queued' || task.status === 'background');
}

function isUrgentHumanCheckpoint(task: BoardTask): boolean {
  if (task.column === 'archived') return false;
  if (task.status === 'waiting_user' && !isTaskArchivable(task)) return true;
  if (task.browser?.phase === 'waiting' || task.browser?.phase === 'manual' || task.browser?.phase === 'expired') return true;
  if (task.reviewStatus === 'waiting_confirmation' && task.status === 'completed') return true;
  return false;
}

/** Ordinary historical solo chat turns without deliverables or active issues are
 *  quietly folded behind an opt-in chip so the management table stays signal-rich. */
function isOrdinaryChatTurn(task: BoardTask): boolean {
  if (task.column === 'archived') return false;
  if (task.sourceKind !== 'agent-conversation') return false;
  if (isLiveRunning(task) || isUrgentHumanCheckpoint(task)) return false;
  if ((task.deliverableCount ?? 0) > 0 || task.libraryArchive || (task.childCount ?? 0) > 0) return false;
  if (task.status === 'failed' || task.status === 'recoverable' || task.status === 'planned') return false;
  return task.status === 'waiting_user' || task.status === 'completed';
}

export function RunCenter({
  t,
  accountGeneration,
  initialTaskId,
  agents = [],
  onOpenConversation,
}: {
  t: T;
  accountGeneration: { current: number };
  initialTaskId?: string;
  agents?: AgentIdentity[];
  onOpenConversation?: (target: { conversationId: string; agentId?: string; spaceId?: string }) => void;
}) {
  const [tasks, setTasks] = useState<BoardTask[]>([]);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [registry, setRegistry] = useState<RunCenterAgentRegistry | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [external, setExternal] = useState<ExternalAgentsSnapshot | null>(null);
  const [remoteNodes, setRemoteNodes] = useState<RemoteAgentNode[]>([]);
  const [spaces, setSpaces] = useState<SpaceItem[]>([]);
  const [worktreeProjection, setWorktreeProjection] = useState<WorktreeProjection | null>(null);
  const [worktreeError, setWorktreeError] = useState('');
  const [diagnostics, setDiagnostics] = useState<RunCenterDiagnostics | null>(null);
  const [diagDialogOpen, setDiagDialogOpen] = useState(false);

  const [mainView, setMainView] = useState<MainView>('ops');
  const [fleetSection, setFleetSection] = useState<FleetSectionFocus>('fleet');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(initialTaskId ?? null);
  const [ledgerTab, setLedgerTab] = useState<LedgerTab>('all');
  const [search, setSearch] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [showOrdinaryChats, setShowOrdinaryChats] = useState(false);
  const [pendingWakeCount, setPendingWakeCount] = useState(0);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());

  const [cmdOpen, setCmdOpen] = useState(false);
  const [draft, setDraft] = useState<LaunchpadDraft | null>(null);
  const [opsOpen, setOpsOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'err'; isManualRefresh?: boolean } | null>(null);

  const [confirmation, setConfirmation] = useState<Set<string> | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [notifyEnabled, setNotifyEnabled] = useState(() => {
    try { return localStorage.getItem(NOTIFY_STORAGE_KEY) === '1'; } catch (cause) {
      reportRunCenterIssue('preferences-read', cause);
      return false;
    }
  });

  // Changing UI language should not restart the stream or refetch the board.
  const translate = useRef(t);
  useEffect(() => { translate.current = t; }, [t]);
  const boardReq = useLatestRequest(accountGeneration);
  // A newer dashboard update can supersede a click while its receipt is still pending.
  const refreshAccount = useRef<number | null>(null);
  const fleetReq = useLatestRequest(accountGeneration);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const opsMenuRef = useRef<HTMLDivElement>(null);
  const prevStatusByIdRef = useRef<Map<string, string>>(new Map());
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const agentMap = useMemo(() => {
    const map = new Map<string, AgentIdentity>();
    for (const bot of bots) map.set(bot.agent_id, bot);
    for (const agent of agents) map.set(agent.agent_id, agent);
    return map;
  }, [agents, bots]);

  const taskById = useMemo(() => new Map(tasks.map(task => [task.taskId, task])), [tasks]);
  const selectedTask = selectedTaskId ? taskById.get(selectedTaskId) : undefined;
  const watchScope = useRef({ selectedTask, taskById });
  useLayoutEffect(() => { watchScope.current = { selectedTask, taskById }; }, [selectedTask, taskById]);
  const pendingDetailRefresh = useRef(false);

  const mergedRegistry = useMemo<RunCenterAgentRegistry>(() => {
    const base = registry ?? { agents: [], runtimes: [], channels: [] };
    const seen = new Set(base.agents.map(a => a.agentId));
    const extras: RunCenterAgentRegistry['agents'] = [];
    const activeByAgent = new Map<string, BoardTask>();
    const statsByAgent = new Map<string, { active: number; completed: number; failed: number }>();

    for (const item of tasks) {
      if (!item.agentId || item.isSubTurn) continue;
      const st = statsByAgent.get(item.agentId) ?? { active: 0, completed: 0, failed: 0 };
      // The board can arrive before the registry. Keep its newest pending
      // task as a fallback, but always let a live run take the shortcut.
      const live = isLiveRunning(item);
      if (live || (item.column !== 'archived' && (item.status === 'created' || item.status === 'waiting_user'))) {
        st.active += 1;
        const current = activeByAgent.get(item.agentId);
        if (!current || (live && !isLiveRunning(current))) activeByAgent.set(item.agentId, item);
      } else if (item.status === 'completed') {
        st.completed += 1;
      } else if (item.status === 'failed' || item.status === 'recoverable') {
        st.failed += 1;
      }
      statsByAgent.set(item.agentId, st);
    }

    for (const bot of [...bots, ...agents]) {
      if (!bot.agent_id || seen.has(bot.agent_id)) continue;
      seen.add(bot.agent_id);
      const currentTaskId = activeByAgent.get(bot.agent_id)?.taskId;
      extras.push({
        agentId: bot.agent_id,
        displayName: bot.name || bot.agent_id,
        sourceKind: 'cogseed',
        runtimeKind: 'cogseed-native',
        installed: true,
        dispatchable: true,
        health: currentTaskId ? 'busy' : 'ready',
        ...(currentTaskId ? { currentTaskId } : {}),
        stats: statsByAgent.get(bot.agent_id) ?? { active: 0, completed: 0, failed: 0 },
      });
    }
    // Registry "busy" also covers created and waiting tasks. Prefer a
    // running task for the shortcut without changing host capabilities.
    const registered = base.agents.map(agent => {
      const current = activeByAgent.get(agent.agentId);
      return current && isLiveRunning(current) && current.taskId !== agent.currentTaskId
        ? { ...agent, currentTaskId: current.taskId } : agent;
    });
    return { ...base, agents: [...registered, ...extras] };
  }, [agents, bots, registry, tasks]);

  const showToast = useCallback((text: string, options?: { isManualRefresh?: boolean; tone?: 'ok' | 'err' }) => {
    setToast({ text, tone: options?.tone ?? 'ok', isManualRefresh: options?.isManualRefresh });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  useEffect(() => {
    if (initialTaskId) {
      setMainView('ops');
      setSelectedTaskId(initialTaskId);
    }
  }, [initialTaskId]);

  const loadBoard = useCallback(async (manual = false, refreshDetail = true) => {
    const isCurrent = boardReq.begin();
    // A later unrelated read can supersede one that still owes the drawer
    // a refresh. Consume that obligation only on a successful current read.
    pendingDetailRefresh.current ||= refreshDetail;
    if (manual) {
      refreshAccount.current = accountGeneration.current;
      setRefreshing(true);
    }
    try {
      const [board, rt, diag] = await Promise.all([
        readRunCenterBoard(),
        optionalRunCenterRead('runtime', readRunCenterRuntime()),
        optionalRunCenterRead('diagnostics', readRunCenterDiagnostics()),
      ]);
      if (!isCurrent()) return;
      setTasks(board.tasks);
      if (rt) setRuntime(rt);
      if (diag) setDiagnostics(diag);
      setError('');
      if (pendingDetailRefresh.current) {
        pendingDetailRefresh.current = false;
        setRevision(r => r + 1);
      }
      if (refreshAccount.current === accountGeneration.current) showToast(translate.current('rendererNext.runCenter.refreshed'), { isManualRefresh: true });
    } catch (cause) {
      if (!isCurrent()) return;
      setError(cause instanceof Error ? cause.message : translate.current('rendererNext.runCenter.loadFailed'));
    } finally {
      if (isCurrent()) {
        refreshAccount.current = null;
        setRefreshing(false);
      }
    }
  }, [accountGeneration, boardReq, showToast]);

  const loadFleetAndContext = useCallback(async (forceCli = false) => {
    const isCurrent = fleetReq.begin();
    const [reg, botList, ext, remotes, spaceList, wt] = await Promise.all([
      optionalRunCenterRead('agents', readRunCenterAgents()),
      optionalRunCenterRead('bots', listBots().then(result => result.bots)),
      optionalRunCenterRead('external', readExternalAgents(forceCli)),
      optionalRunCenterRead('nodes', readRemoteAgentNodes()),
      optionalRunCenterRead('spaces', listSpaces()),
      listRunCenterWorktrees().then(
        projection => ({ ok: true as const, projection }),
        cause => ({ ok: false as const, error: cause instanceof Error ? cause.message : String(cause) }),
      ),
    ]);
    if (!isCurrent()) return;
    if (reg) setRegistry(reg);
    if (botList) setBots(botList);
    if (ext) setExternal(ext);
    if (remotes) setRemoteNodes(remotes);
    if (spaceList) setSpaces(spaceList);
    if (wt.ok) {
      setWorktreeProjection(wt.projection);
      setWorktreeError('');
    } else {
      setWorktreeProjection(null);
      setWorktreeError(wt.error);
    }
  }, [fleetReq]);

  useEffect(() => {
    void loadBoard(false);
    void loadFleetAndContext(false);
  }, [loadBoard, loadFleetAndContext]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const account = accountGeneration.current;
    let scheduled = false;
    let pending = false;
    let refreshDetail = false;
    const flush = () => {
      scheduled = false;
      if (account !== accountGeneration.current) return;
      if (document.visibilityState !== 'visible') {
        pending = true;
        return;
      }
      pending = false;
      void loadBoard(false, refreshDetail);
      refreshDetail = false;
    };
    const schedule = () => {
      pending = true;
      if (scheduled) return;
      scheduled = true;
      timer = setTimeout(flush, 120);
    };
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || !pending) return;
      refreshDetail = true;
      schedule();
    };
    const stop = watchRunCenterBoard(change => {
      const { selectedTask, taskById } = watchScope.current;
      const changed = change?.taskId ? taskById.get(change.taskId) : undefined;
      refreshDetail ||= affectsRunCenterDetail(selectedTask, changed, change);
      schedule();
    }, () => account === accountGeneration.current);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      stop?.cancel();
    };
  }, [accountGeneration, loadBoard]);

  const hasActiveRun = useMemo(() => tasks.some(item => isLiveRunning(item)), [tasks]);
  useRunCenterMinute(hasActiveRun && mainView === 'ops');

  useEffect(() => {
    const prev = prevStatusByIdRef.current;
    if (notifyEnabled && prev.size > 0 && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      for (const item of tasks) {
        if (item.isSubTurn) continue;
        const before = prev.get(item.taskId);
        if (!before || !isTaskActive(before)) continue;
        const finished = item.status === 'completed' || item.status === 'failed';
        const needsUser = item.status === 'waiting_user' || item.browser?.phase === 'waiting';
        if (finished || needsUser) {
          try {
            const notif = new Notification(runCenterTaskTitle(item, t), {
              body: needsUser ? t('rendererNext.runCenter.notifyAttention') : item.status === 'completed' ? t('rendererNext.runCenter.notifyCompleted') : t('rendererNext.runCenter.notifyFailed'),
            });
            notif.onclick = () => {
              window.focus();
              setMainView('ops');
              setSelectedTaskId(item.taskId);
            };
          } catch (cause) { reportRunCenterIssue('notification', cause); }
        }
      }
    }
    const nextMap = new Map<string, string>();
    for (const item of tasks) nextMap.set(item.taskId, item.status);
    prevStatusByIdRef.current = nextMap;
  }, [notifyEnabled, tasks, t]);

  useEffect(() => {
    if (!opsOpen) return;
    const onDown = (event: PointerEvent) => {
      if (!opsMenuRef.current?.contains(event.target as Node)) setOpsOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) setOpsOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [opsOpen]);

  const { rootTasks, childrenByParent } = useMemo(() => {
    const byParent = new Map<string, BoardTask[]>();
    const roots: BoardTask[] = [];
    for (const item of tasks) {
      if (item.isSubTurn && item.parentTaskId) {
        const list = byParent.get(item.parentTaskId) ?? [];
        list.push(item);
        byParent.set(item.parentTaskId, list);
      } else if (!item.isSubTurn) {
        roots.push(item);
      }
    }
    return { rootTasks: roots, childrenByParent: byParent };
  }, [tasks]);

  const hiddenChatCount = useMemo(
    () => rootTasks.filter(item => isOrdinaryChatTurn(item)).length,
    [rootTasks],
  );

  const visibleRoots = useMemo(
    () => (showOrdinaryChats ? rootTasks : rootTasks.filter(item => !isOrdinaryChatTurn(item))),
    [rootTasks, showOrdinaryChats],
  );

  const actorNameOf = useCallback((item: BoardTask): string => (
    (item.agentId && (agentMap.get(item.agentId)?.name
      || mergedRegistry.agents.find(a => a.agentId === item.agentId)?.displayName))
      || runCenterTaskKindLabel(item, t)
  ), [agentMap, mergedRegistry.agents, t]);

  const distinctAgents = useMemo(() => {
    const seen = new Map<string, string>();
    for (const item of rootTasks) {
      if (!item.agentId || seen.has(item.agentId)) continue;
      seen.set(item.agentId, actorNameOf(item));
    }
    return Array.from(seen, ([id, name]) => ({ id, name }));
  }, [actorNameOf, rootTasks]);

  const buckets = useMemo(() => {
    const running: BoardTask[] = [];
    const attention: BoardTask[] = [];
    const completed: BoardTask[] = [];
    const archived: BoardTask[] = [];
    const all: BoardTask[] = [];

    for (const item of visibleRoots) {
      if (item.column === 'archived') {
        archived.push(item);
        continue;
      }
      all.push(item);
      if (isLiveRunning(item)) running.push(item);
      if (item.column === 'attention' || isUrgentHumanCheckpoint(item)) attention.push(item);
      if (item.column === 'completed') completed.push(item);
    }

    // Surface running & urgent tasks first in 'all' so live ops never bury below old records
    const priority = (item: BoardTask) => (isLiveRunning(item) ? 0 : isUrgentHumanCheckpoint(item) ? 1 : 2);
    all.sort((a, b) => priority(a) - priority(b) || (b.updatedAt || '').localeCompare(a.updatedAt || ''));

    return { all, running, attention, completed, archived };
  }, [visibleRoots]);

  const query = search.trim().toLowerCase();
  const filteredRows = useMemo(() => {
    const source = buckets[ledgerTab];
    return source.filter(item => {
      if (agentFilter && item.agentId !== agentFilter) return false;
      if (!query) return true;
      const title = runCenterTaskTitle(item, t).toLowerCase();
      const actor = actorNameOf(item).toLowerCase();
      const kind = runCenterTaskKindLabel(item, t).toLowerCase();
      const code = (item.errorCode || '').toLowerCase();
      return title.includes(query) || actor.includes(query) || kind.includes(query) || code.includes(query);
    });
  }, [actorNameOf, agentFilter, buckets, ledgerTab, query, t]);

  const overviewMetrics = useMemo(
    () => computeOverviewMetrics(visibleRoots, pendingWakeCount, t('rendererNext.runCenter.today'), 7),
    [pendingWakeCount, visibleRoots, t],
  );

  // A new task or filter change must never expand a destructive confirmation.
  // A refreshed task may become protected, so intersect again at render time.
  useEffect(() => {
    setConfirmation(null);
    setCheckedIds(new Set());
  }, [agentFilter, ledgerTab, mainView, query, showOrdinaryChats]);

  const cleanupIds = useMemo(() => filteredRows
    .filter(item => (ledgerTab === 'archived' ? isTaskPurgeable(item) : (item.column === 'attention' && isTaskArchivable(item)))
      && (!confirmation || confirmation.has(item.taskId)))
    .map(item => item.taskId), [confirmation, filteredRows, ledgerTab]);
  const visibleChecked = useMemo(() => new Set(filteredRows
    .filter(item => checkedIds.has(item.taskId) && item.column !== 'archived' && isTaskArchivable(item))
    .map(item => item.taskId)), [checkedIds, filteredRows]);

  // Global keyboard shortcuts: ⌘K dispatch modal, ⌘F focus search, ↑↓ step tasks when drawer open
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape' && confirmation && !cmdOpen && !selectedTaskId) {
        if (!batchBusy) setConfirmation(null);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCmdOpen(true);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f' && mainView === 'ops' && !cmdOpen) {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (mainView === 'ops' && selectedTaskId && !cmdOpen
        && !(document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable)
        && !['INPUT', 'TEXTAREA', 'SELECT'].includes((document.activeElement?.tagName || '').toUpperCase())) {
        const idx = filteredRows.findIndex(r => r.taskId === selectedTaskId);
        if (event.key === 'ArrowDown' && idx >= 0 && idx < filteredRows.length - 1) {
          event.preventDefault();
          setSelectedTaskId(filteredRows[idx + 1]!.taskId);
        } else if (event.key === 'ArrowUp' && idx > 0) {
          event.preventDefault();
          setSelectedTaskId(filteredRows[idx - 1]!.taskId);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [batchBusy, cmdOpen, confirmation, filteredRows, mainView, selectedTaskId]);

  async function handleQuickRowAction(
    event: React.MouseEvent,
    item: BoardTask,
    action: 'abort' | 'retry' | 'start' | 'archive',
  ) {
    event.stopPropagation();
    if (rowBusyId || batchBusy) return;
    if (action === 'archive') {
      if (isTaskArchivable(item)) await handleCleanup('archive', [item.taskId]);
      return;
    }
    const account = accountGeneration.current;
    setRowBusyId(item.taskId);
    try {
      await actOnRunCenterTask(item.taskId, action);
      if (!boardReq.isAlive(account)) return;
      showToast(action === 'abort' ? t('rendererNext.runCenter.stoppedOne')
        : action === 'start' ? t('rendererNext.runCenter.startedOne')
          : t('rendererNext.runCenter.retriedOne'));
      void loadBoard(false);
    } catch (cause) {
      if (boardReq.isAlive(account)) showToast(cause instanceof Error ? cause.message
        : t('rendererNext.runCenter.actionFailed'), { tone: 'err' });
    } finally {
      if (boardReq.isAlive(account)) setRowBusyId(null);
    }
  }

  async function handleCleanup(kind: 'archive' | 'purge', ids: string[]) {
    if (!ids.length || batchBusy || rowBusyId) return;
    const account = accountGeneration.current;
    setBatchBusy(true);
    try {
      const result = await processTaskSelection(ids, async batch => {
        if (kind === 'purge') {
          const receipt = await purgeArchivedRunCenterTasks(batch);
          return { changed: receipt.purgedTaskIds, failed: receipt.failedTaskIds, retained: receipt.retainedTaskIds };
        }
        const receipt = await archiveRunCenterTasksBatch(batch);
        return {
          changed: receipt.archivedIds, failed: receipt.failedIds,
          changedCount: receipt.archivedCount, skippedCount: receipt.skippedCount,
        };
      }, () => boardReq.isAlive(account));
      if (!result) return;
      const { changed, skipped, failed, unconfirmed, issue } = result;
      if (issue) reportRunCenterIssue(`${kind}-${issue}`, result.cause, unconfirmed);
      setConfirmation(null);
      setCheckedIds(prev => new Set([...prev].filter(id => !changed.has(id) && !result.unknown.has(id))));
      setSelectedTaskId(prev => prev && changed.has(prev) ? null : prev);
      const notice = kind === 'purge'
        ? t('rendererNext.runCenter.purgedCount', undefined, { count: changed.size })
        : t('rendererNext.runCenter.archivedCount', undefined, { count: changed.size });
      const details = [notice];
      if (skipped) details.push(t('rendererNext.runCenter.skippedCount', undefined, { count: skipped }));
      if (failed) details.push(t('rendererNext.runCenter.failedCount', undefined, { count: failed }));
      if (unconfirmed) details.push(t('rendererNext.runCenter.unconfirmedCount', undefined, { count: unconfirmed }));
      if (issue === 'receipt' && !unconfirmed) details.push(t('rendererNext.runCenter.inconsistentReceipt'));
      showToast(details.join(' · '), { tone: failed || issue || !changed.size ? 'err' : 'ok' });
      void loadBoard(false);
    } finally {
      if (boardReq.isAlive(account)) setBatchBusy(false);
    }
  }

  async function handleOpsAction(kind: 'recover' | 'restart' | 'diagnostics') {
    setOpsOpen(false);
    try {
      if (kind === 'recover') {
        const res = await recoverRunCenterTasks();
        const count = res.recoveredTaskIds?.length ?? 0;
        showToast(count > 0 ? t('rendererNext.runCenter.recoveredCount', undefined, { count }) : t('rendererNext.runCenter.noRecovery'));
        void loadBoard(false);
      } else if (kind === 'restart') {
        await restartRunCenterRuntime();
        showToast(t('rendererNext.runCenter.restarted'));
        void loadBoard(false);
      } else {
        setDiagnostics(await readRunCenterDiagnostics());
        setDiagDialogOpen(true);
      }
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : t('rendererNext.runCenter.actionFailed'), { tone: 'err' });
    }
  }

  function toggleNotifications() {
    if (notifyEnabled) {
      setNotifyEnabled(false);
      try { localStorage.setItem(NOTIFY_STORAGE_KEY, '0'); } catch (cause) { reportRunCenterIssue('preferences-write', cause); }
      showToast(t('rendererNext.runCenter.notifyOff'));
      return;
    }
    const enable = () => {
      setNotifyEnabled(true);
      try { localStorage.setItem(NOTIFY_STORAGE_KEY, '1'); } catch (cause) { reportRunCenterIssue('preferences-write', cause); }
      showToast(t('rendererNext.runCenter.notifyOn'));
    };
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission().then(perm => {
        if (perm === 'granted') enable();
        else showToast(t('rendererNext.runCenter.notificationsDenied'), { tone: 'err' });
      }, cause => {
        reportRunCenterIssue('permission', cause);
        showToast(t('rendererNext.runCenter.notificationsDenied'), { tone: 'err' });
      });
    } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      enable();
    } else {
      showToast(t('rendererNext.runCenter.notificationsDenied'), { tone: 'err' });
    }
  }

  function openDispatch(nextDraft?: Partial<LaunchpadDraft>) {
    if (nextDraft) {
      setDraft({ id: Date.now(), text: nextDraft.text ?? '', agentId: nextDraft.agentId, spaceId: nextDraft.spaceId, worktreeName: nextDraft.worktreeName });
    }
    setCmdOpen(true);
  }

  function openFleet(section: FleetSectionFocus = 'fleet') {
    setOpsOpen(false);
    setSelectedTaskId(null);
    setFleetSection(section);
    setMainView('fleet');
    void loadFleetAndContext(true);
  }

  const title = t('rendererNext.runCenter.title');
  const dispatchLabel = t('run_center.create_task');
  const activeCount = Math.max(buckets.running.length, runtime?.activeTaskCount ?? 0);
  const hasGitRepo = Boolean(worktreeProjection && !worktreeError);

  return (
    <div className="rc-shell" data-run-center-shell>
      {toast && (
        <div
          className={`rc-toast${toast.tone === 'err' ? ' is-err' : ''}`}
          role={toast.tone === 'err' ? 'alert' : 'status'}
          {...(toast.isManualRefresh ? { 'data-run-center-refresh-notice': '' } : {})}
        >
          <Glyph name={toast.tone === 'err' ? 'warning' : 'check-circle'} className="ui-icon" />
          <span>{toast.text}</span>
        </div>
      )}

      <SharedModuleHeader
        title={title}
        tabs={<SharedTabs<MainView> label={t('rendererNext.runCenter.viewLabel')} value={mainView} items={[
          { value: 'ops', label: t('rendererNext.runCenter.management'),
            attrs: { id: 'rc-tab-ops', 'aria-controls': 'rc-view', 'data-run-center-tab': 'ops' } },
          { value: 'fleet', label: t('rendererNext.runCenter.fleet'),
            attrs: { id: 'rc-tab-fleet', 'aria-controls': 'rc-view', 'data-run-center-tab': 'agents' } },
          { value: 'stats', label: t('rendererNext.runCenter.analytics'),
            attrs: { id: 'rc-tab-stats', 'aria-controls': 'rc-view', 'data-run-center-tab': 'stats' } },
        ]} onChange={view => {
          if (view === 'fleet') return openFleet('fleet');
          if (view === 'stats') setSelectedTaskId(null);
          setMainView(view);
        }} onReselect={view => { if (view === 'fleet') openFleet('fleet'); }} />}
        actions={<>
          <span className={`rc-engine-dot-pill${activeCount > 0 ? ' is-live' : ''}`} data-run-center-runtime>
            <span className={activeCount > 0 ? 'rc-live-dot' : 'rc-idle-dot'} aria-hidden="true" />
            <span>{activeCount > 0 ? t('rendererNext.runCenter.runningBadge', undefined, { count: activeCount }) : t('run_center.status_idle')}</span>
          </span>
          <Button size="sm" role="primary" icon="plus" label={dispatchLabel}
            attrs={{ 'data-rc-open-dispatch': true, 'aria-label': dispatchLabel, 'aria-keyshortcuts': 'Meta+K Control+K',
              title: `${dispatchLabel} (${/Macintosh/.test(navigator.userAgent) ? '⌘K' : 'Ctrl+K'})` }}
            onClick={() => openDispatch()} />
          <Button size="sm" iconOnly icon="bell" pressed={notifyEnabled}
            label={t('rendererNext.runCenter.notifyToggle')}
            title={t(notifyEnabled ? 'rendererNext.runCenter.notifyEnabled' : 'rendererNext.runCenter.notifyEnable')}
            onClick={toggleNotifications} />
          <Button size="sm" iconOnly icon="refresh" label={t('common.refresh')}
            attrs={{ 'data-run-center-refresh': true }} busy={refreshing} disabled={refreshing}
            onClick={() => { void loadBoard(true); void loadFleetAndContext(false); }} />
          <div className="rc-menu-anchor" ref={opsMenuRef}>
            <Button size="sm" iconOnly icon="more-horizontal" label={t('rendererNext.runCenter.advanced')}
              attrs={{ 'aria-expanded': String(opsOpen), 'aria-haspopup': 'menu', 'data-rc-ops-trigger': true }}
              onClick={() => setOpsOpen(v => !v)} />
            {opsOpen && (
              <div className="rc-popover rc-popover--right" role="menu">
                <div className="rc-menu-heading">{t('rendererNext.runCenter.environment')}</div>
                <button type="button" role="menuitem" className="rc-menu-item" onClick={() => openFleet('fleet')}>
                  <span className="rc-menu-icon"><Glyph name="cpu" className="ui-icon" /></span>
                  <span className="rc-menu-copy">
                    <strong>{t('rendererNext.runCenter.agentsEngines')}</strong>
                    <small>{t('rendererNext.runCenter.manageNodes')}</small>
                  </span>
                </button>
                <button type="button" role="menuitem" className="rc-menu-item" onClick={() => openFleet('worktrees')}>
                  <span className="rc-menu-icon"><Glyph name="git-branch" className="ui-icon" /></span>
                  <span className="rc-menu-copy">
                    <strong>{t('rendererNext.runCenter.branches')}</strong>
                    <small>{t('rendererNext.runCenter.manageWorktrees')}</small>
                  </span>
                </button>
                <div className="rc-menu-group">
                  <div className="rc-menu-heading">{t('rendererNext.runCenter.maintenance')}</div>
                  <button type="button" role="menuitem" className="rc-menu-item" onClick={() => void handleOpsAction('recover')}>
                    <span className="rc-menu-icon"><Glyph name="history" className="ui-icon" /></span>
                    <span className="rc-menu-copy"><strong>{t('rendererNext.runCenter.recoverInterrupted')}</strong></span>
                  </button>
                  <button type="button" role="menuitem" className="rc-menu-item" onClick={() => void handleOpsAction('restart')}>
                    <span className="rc-menu-icon"><Glyph name="refresh" className="ui-icon" /></span>
                    <span className="rc-menu-copy"><strong>{t('rendererNext.runCenter.restartRuntime')}</strong></span>
                  </button>
                  <button type="button" role="menuitem" className="rc-menu-item" onClick={() => void handleOpsAction('diagnostics')}>
                    <span className="rc-menu-icon"><Glyph name="activity" className="ui-icon" /></span>
                    <span className="rc-menu-copy"><strong>{t('rendererNext.runCenter.snapshot')}</strong></span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </>}
      />

      {/* Main Full-Width Scrollable Canvas */}
      <div className="rc-canvas-scroll" role="tabpanel" id="rc-view" aria-labelledby={`rc-tab-${mainView}`}>
        <div className="rc-canvas-inner">
          {error && (
            <div className="rc-callout rc-callout--danger" role="alert">
              <Glyph name="warning" className="ui-icon" />
              <span>{error}</span>
              <button type="button" className="rc-btn rc-btn--ghost" onClick={() => void loadBoard(true)}>{t('common.retry')}</button>
            </div>
          )}

          {mainView === 'ops' && (
            <>
              <RunCenterOverviewBand
                t={t}
                taskById={taskById}
                metrics={overviewMetrics}
                registry={mergedRegistry}
                external={external}
                spaces={spaces}
                diagnostics={diagnostics}
                activeFilter={ledgerTab}
                onFilterBucket={bucket => setLedgerTab(prev => (prev === bucket ? 'all' : bucket))}
                onOpenFleet={() => openFleet('fleet')}
                onOpenStats={() => { setSelectedTaskId(null); setMainView('stats'); }}
                onInspectTask={id => setSelectedTaskId(id)}
                onQuickDispatchAgent={agentId => openDispatch({ agentId })}
              />

              <RunCenterTable
                t={t}
                allTasks={tasks}
                rows={filteredRows}
                counts={{
                  all: buckets.all.length,
                  running: buckets.running.length,
                  attention: buckets.attention.length + pendingWakeCount,
                  completed: buckets.completed.length,
                  archived: buckets.archived.length,
                }}
                ledgerTab={ledgerTab}
                onTabChange={setLedgerTab}
                search={search}
                onSearchChange={setSearch}
                searchInputRef={searchInputRef}
                agentFilter={agentFilter}
                onAgentFilterChange={setAgentFilter}
                distinctAgents={distinctAgents}
                showOrdinaryChats={showOrdinaryChats}
                hiddenChatCount={hiddenChatCount}
                onToggleOrdinaryChats={() => setShowOrdinaryChats(v => !v)}
                clearableAttentionCount={cleanupIds.length}
                confirmClearAttention={ledgerTab === 'attention' && !!confirmation}
                onRequestClearAttention={() => setConfirmation(new Set(cleanupIds))}
                onCancelClearAttention={() => setConfirmation(null)}
                onConfirmClearAttention={() => void handleCleanup('archive', cleanupIds)}
                archivedCount={cleanupIds.length}
                confirmPurgeArchived={ledgerTab === 'archived' && !!confirmation}
                onRequestPurgeArchived={() => setConfirmation(new Set(cleanupIds))}
                onCancelPurgeArchived={() => setConfirmation(null)}
                onConfirmPurgeArchived={() => void handleCleanup('purge', cleanupIds)}
                batchBusy={batchBusy || !!rowBusyId}
                selectedTaskId={selectedTaskId}
                checkedIds={visibleChecked}
                onToggleCheck={id => setCheckedIds(prev => {
                  const next = new Set(prev);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                })}
                onToggleCheckAll={(ids, checked) => setCheckedIds(checked ? new Set(ids) : new Set())}
                onClearChecks={() => setCheckedIds(new Set())}
                onBatchArchiveSelected={() => void handleCleanup('archive', [...visibleChecked])}
                onSelectTask={id => setSelectedTaskId(id)}
                onQuickAction={(e, item, action) => void handleQuickRowAction(e, item, action)}
                rowBusyId={rowBusyId}
                agentMap={agentMap}
                actorNameOf={actorNameOf}
                spaces={spaces}
                accountGeneration={accountGeneration}
                onBoardMutated={() => void loadBoard(false)}
                onPendingWakeCountChange={setPendingWakeCount}
                onOpenConversation={onOpenConversation}
              />
            </>
          )}

          {mainView === 'fleet' && (
            <RunCenterFleetView
              t={t}
              taskById={taskById}
              section={fleetSection}
              onSectionChange={setFleetSection}
              registry={mergedRegistry}
              external={external}
              remoteNodes={remoteNodes}
              worktreeProjection={worktreeProjection}
              worktreeError={worktreeError}
              agentMap={agentMap}
              onRefresh={() => loadFleetAndContext(true)}
              onOpenTask={id => { setMainView('ops'); setSelectedTaskId(id); }}
              onSelectAgent={agentId => openDispatch({ agentId })}
              onSelectWorktree={worktreeName => openDispatch({ worktreeName })}
            />
          )}

          {mainView === 'stats' && (
            <RunCenterAnalyticsView
              t={t}
              rootTasks={visibleRoots}
              registry={mergedRegistry}
              diagnostics={diagnostics}
              agentMap={agentMap}
              actorNameOf={actorNameOf}
              onFilterByAgent={agentId => {
                setAgentFilter(agentId);
                setLedgerTab('all');
                setMainView('ops');
              }}
              onSearchErrorCode={code => {
                setSearch(code);
                setLedgerTab('all');
                setMainView('ops');
              }}
              onRecoverOrphaned={() => void handleOpsAction('recover')}
              onRestartRuntime={() => void handleOpsAction('restart')}
            />
          )}
        </div>
      </div>

      {/* Collapsible On-Demand Slide-Over Detail Drawer (CLOSED by default!) */}
      {selectedTask && (
        <RunCenterDetail
          key={selectedTask.taskId}
          t={t}
          taskId={selectedTask.taskId}
          boardTask={selectedTask}
          childTasks={childrenByParent.get(selectedTask.taskId) ?? []}
          revision={revision}
          accountGeneration={accountGeneration}
          agentMap={agentMap}
          registry={mergedRegistry}
          spaces={spaces}
          onClose={() => setSelectedTaskId(null)}
          onSelectTask={id => setSelectedTaskId(id)}
          onMutated={notice => {
            if (notice) showToast(notice);
            void loadBoard(false);
          }}
          onOpenConversation={onOpenConversation}
          onReuseInLaunchpad={source => {
            openDispatch({
              text: runCenterTaskTitle(source, t),
              agentId: source.agentId,
              spaceId: source.spaceId,
              worktreeName: source.worktreeName,
            });
          }}
        />
      )}

      {/* Raycast-Style ⌘K Command Dispatch Modal */}
      <RunCenterLaunchpad
        t={t}
        open={cmdOpen}
        accountGeneration={accountGeneration}
        agentMap={agentMap}
        registry={mergedRegistry}
        external={external}
        spaces={spaces}
        worktrees={worktreeProjection?.worktrees ?? []}
        hasGitRepo={hasGitRepo}
        draft={draft}
        onClose={() => setCmdOpen(false)}
        onCreated={(created, mode) => {
          showToast(mode === 'save' ? t('rendererNext.runCenter.savedPlan') : t('rendererNext.runCenter.startedBackground'));
          setMainView('ops');
          setSelectedTaskId(created.taskId);
          void loadBoard(false);
        }}
        onRefreshFleet={() => void loadFleetAndContext(true)}
        onOpenWorktrees={() => openFleet('worktrees')}
      />

      {diagDialogOpen && diagnostics && (
        <ContactsDialog
          title={t('rendererNext.runCenter.snapshot')}
          initialFocus="[data-rc-diag-close]"
          onClose={() => setDiagDialogOpen(false)}
          footer={(
            <button type="button" className="rc-btn rc-btn--secondary" data-rc-diag-close onClick={() => setDiagDialogOpen(false)}>
              {t('common.close')}
            </button>
          )}
        >
          <div className="rc-diag-body">
            <dl className="rc-tech-grid">
              <div><dt>{t('rendererNext.runCenter.taskCount')}</dt><dd>{diagnostics.taskCount}</dd></div>
              <div><dt>{t('rendererNext.runCenter.active')}</dt><dd>{diagnostics.activeTaskCount}</dd></div>
              <div><dt>{t('rendererNext.runCenter.column.pending')}</dt><dd>{diagnostics.attentionTaskCount}</dd></div>
              <div><dt>{t('rendererNext.runCenter.engineState')}</dt><dd>{diagnostics.runtime.stateMatchesProjection ? t('rendererNext.runCenter.inSync') : t('rendererNext.runCenter.outOfSync')}</dd></div>
              <div><dt>{t('rendererNext.runCenter.snapshotTime')}</dt><dd>{formatTaskTime(t, diagnostics.generatedAt)}</dd></div>
            </dl>
            {diagnostics.errorCodes.length > 0 && (
              <div className="rc-diag-errors">
                <h4>{t('rendererNext.runCenter.recentErrors')}</h4>
                <ul>
                  {diagnostics.errorCodes.map(row => (
                    <li key={row.code}><code>{row.code}</code><span>{row.count}</span></li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </ContactsDialog>
      )}
    </div>
  );
}
