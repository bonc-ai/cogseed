import { BotAbilities, type AbilityArea } from './components/BotAbilities';
import { useBotPins } from './components/useBotPins';
import { MainBot } from './components/MainBot';
import { useDirectoryMenu } from './components/DirectoryMenu';
import { CogSeedHome, CreateMenu, BotGroups } from './components/CogSeedHome';
import { ForwardedBriefCard, HandbackNoteLine, FoldHandoff } from './components/HandoffBrief';
import { parseStudy, studyTaskForPrompt } from './components/studyResult';
import { StudyCard } from './components/StudyCard';
import { BotDestination, type LibraryJob, type Delivery } from './components/LibraryTransfer';
import { useMessageSelection } from './components/MessageSelection';
import { useDocumentInteractions } from './components/useDocumentInteractions';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { hasDroppedFiles, leftDropBoundary, readDroppedFiles } from './utils/fileDrop';
import {
  addBotToShelf, listBots, readThreadSearch, readThreadTasks, rememberAssistant,
  type Bot, type SearchResult, type ThreadFilter, type ThreadItem, type ThreadTask,
} from './api/directory';
import { listSpaceConversations, listSpaces, type SpaceConversation, type SpaceItem } from './api/spaces';
import { listBotSessions, listBotWorkspaces, readBotCollaborators, restoreBotWorkspace } from './api/botWorkspaces';
import { listAgents, type AgentSummary } from './api/agents';
import { invokeContract, streamChannel } from './api/bridge';
import { invalidateBotComposerModelCache } from './api/composerTools';
import { z } from 'zod';
import { loadEduSeedBot } from './api/eduseedBot';
import { EDUSEED_PACKAGE } from '../../shared/eduseed-bot-contract';
import { Avatar, brandAvatar, externalIdentity, useAvatarCatalog } from './components/Avatar';
import { APP_RAIL_ITEMS, type AppRailItem } from './navigation';
import { Icon } from './components/Icon';
import { MessagingConsent } from './components/MessagingConsent';
import { AutoTasksPage, type RoutineExecutionReceipt } from './components/AutoTasksPage';
import { ConnectionsCatalog } from './components/ConnectionsCatalog';
import { ContactsPage } from './components/ContactsPage';
import { BotSettings } from './components/BotSettings';
import { clearPendingContactQuestions } from './components/ContactConversationWorkspace';
import { ActionApprovalHost } from './components/ActionApprovalHost';
import { ChatInteractionHost } from './components/ChatInteractionHost';
import { InteractiveCliHost } from './components/InteractiveCliHost';
import { ReceptionNotice } from './components/ReceptionNotice';
import { Composer, clearComposerPending, readSessionDraftText, type LibraryDraftTarget } from './components/Composer';
import { TaskContinuation, clearTaskContinuations } from './components/TaskContinuation';
import { TaskCheckpoints } from './components/TaskCheckpoints';
import { TaskForm, clearTaskFormPending } from './components/TaskForm';
import { actOnRunCenterTask, watchRunCenterBoard } from './api/runCenter';
import { WorkspaceSpaces } from './components/WorkspaceSpaces';
import { RecallKstar } from './components/RecallKstar';
import { BotMessageCognition } from './components/BotMessageCognition';
import type { CognitionDestination } from './api/cognitionOntology';
import { BotAccountMenu } from './components/BotAccountMenu';
import { BotWorkspaceDialog } from './components/BotWorkspaceDialog';
import { BotConversationDetails, readAssistantHistory, type AssistantDetailTab, type AssistantHistoryRecord } from './components/BotConversationDetails';
import { BotDetailAction, TaskOutputEvidence } from './components/BotDetailArtifacts';
import { BotTaskKstarCard } from './components/BotTaskKstarCard';
import { BotLogin } from './components/BotLogin';
import type { ChatCreationDraft } from '../../shared/chat-creation-draft';
import { BotCreationForm, BotCreator, ReviewCreation } from './components/BotCreator';
import { ConvertToGroupDialog } from './components/GroupCollaboration';
import { AssistantDelete } from './components/AssistantDelete';
import { PaneResize, usePaneWidth } from './components/BotSidebarResize';
import { Field, SharedButton } from './components/SharedFormControls';
import { _stripUserStructuralBlocksForDisplay as userDisplayText } from './components/structuralBlocks';
import { isProjectionSidecar, messageFileNames, threadMessageText, useBotTimeline } from './components/useBotTimeline';
import { executionPhase, taskIsExecuting, ThreadExecution, type ExecutionTask } from './components/ThreadExecution';
import { executionKey, runningTurns, useThreadExecution } from './components/useThreadExecution';
import { ConnectorInstallConfirmation } from './components/ConnectorSetup';
import { DeleteConfirmations } from './components/DeleteConfirmations';
import { TranscriptGlossaryConfirmations } from './components/TranscriptGlossaryConfirmations';
import { EduSeedBot } from './components/EduSeedBot';
import { accountSettings, fitThreadWindow, onboardingSettings } from './api/desktopSettings';
import { useI18n } from './i18n';
import { Badge } from './components/SharedPageParts';
import { Tooltip } from './components/Tooltip';

// Keep the initial assistant timeline lean. These workbenches have their own
// sizeable dependency trees and are only needed after the user opens them.
const KnowledgeBasePage = lazy(() => import('./components/KnowledgeBasePage').then(module => ({ default: module.KnowledgeBasePage })));
const RunCenter = lazy(() => import('./components/RunCenter').then(module => ({ default: module.RunCenter })));

const BOT_MODULES = APP_RAIL_ITEMS.filter(item => item.module !== 'task');
const INVITE_TERMINAL_TEXT_KEYS = [
  'chat.invite_cancelled',
  'chat.invite_changed',
  'chat.invite_unavailable_disabled',
  'chat.invite_unavailable_outside_space',
  'chat.invite_unavailable_permission_denied',
  'chat.invite_unavailable_connection_unready',
  'chat.invite_unavailable_deleted',
  'chat.invite_unavailable_unknown',
] as const;

type LoadState = 'idle' | 'loading' | 'ready' | 'error';
type TaskCard = ExecutionTask;
type ThreadPanel = 'search' | 'tasks';
type WorkspaceAction = import('./components/BotWorkspaceDialog').BotWorkspaceAction;
type WorkspaceDirectory = {
  assistantId: string; state: LoadState; spaces: SpaceItem[];
  unavailable?: boolean; taskUnavailable?: boolean; anchorId?: string; error?: string;
};
type Collaborators = Awaited<ReturnType<typeof readBotCollaborators>>;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function taskRequestTime(task: ThreadTask): number {
  const created = Date.parse(task.createdAt ?? '');
  return Number.isFinite(created) ? created : Date.parse(task.updatedAt) || 0;
}

function taskNeedsAttention(task: TaskCard): boolean {
  return Boolean(task.waitingFor || task.blockedBy || task.childForms?.some(child => child.waitingFor))
    || task.reviewStatus === 'waiting_confirmation'
    || ['running', 'waiting_user', 'recoverable', 'awaiting_reconciliation'].includes(task.status)
    || ['needs-verification', 'waiting-collaborator'].includes(task.presentedState);
}

function messageRole(message: Record<string, unknown>): 'user' | 'assistant' | 'system' {
  const role = message.role ?? message.from ?? message.author;
  if (role === 'user') return 'user';
  if (role === 'system') return 'system';
  return 'assistant';
}

function messageId(item: ThreadItem): string {
  const message = item.kind === 'message' ? item.message : {};
  return item.origin.messageId
    || (typeof message.id === 'string' ? message.id : '')
    || item.key;
}

function startsMessageGroup(item: ThreadItem, previous?: ThreadItem) {
  if (!previous || item.origin.spaceScope !== previous.origin.spaceScope
    || item.origin.spaceId !== previous.origin.spaceId || item.origin.projectId !== previous.origin.projectId) return true;
  if (!item.timestamp || !previous.timestamp) return item.timestamp !== previous.timestamp;
  const current = new Date(item.timestamp);
  const last = new Date(previous.timestamp);
  return current.toDateString() !== last.toDateString() || current.getTime() - last.getTime() >= 5 * 60_000;
}

function actorIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && Boolean(id)) : [];
}

function Workbench({ lang, t, accountGeneration, accountKey, resumeEducationPlugin, onEducationSignIn }: ReturnType<typeof useI18n> & {
  accountGeneration: { current: number };
  accountKey: string;
  resumeEducationPlugin: boolean;
  onEducationSignIn: () => Promise<void>;
}) {
  const [view, setView] = useState(resumeEducationPlugin ? 'connections' : 'task');
  const [cognitionDestination, setCognitionDestination] = useState<CognitionDestination>();
  const [libraryJob, setLibraryJob] = useState<LibraryJob>();
  const [delivery, setDelivery] = useState<Delivery>();
  // Keep verified input revisions in the mounted account only. Model output
  // can never supply library paths to a subsequent task.
  const [studyInputs, setStudyInputs] = useState(new Map<string, Delivery>());
  const rememberStudy = useCallback((cid: string, message: string, job: Delivery) => {
    setStudyInputs(previous => {
      const next = new Map(previous);
      next.set(executionKey(cid,message), job);
      if (next.size > 100) next.delete(next.keys().next().value!);
      return next;
    });
  }, []);
  const libraryTarget = useRef<LibraryDraftTarget>(null);
  const [threadDragOver, setThreadDragOver] = useState(false);
  const [knowledgeBaseVisited, setKnowledgeBaseVisited] = useState(false);
  const [detailDestination, setDetailDestination] = useState<string | undefined>(resumeEducationPlugin ? EDUSEED_PACKAGE : undefined);
  const settingsReturnView = useRef('task');
  const settingsReturnFocus = useRef<HTMLElement | null>(null);
  const [settingsFocus, setSettingsFocus] = useState<{ tab?: string; skillId?: string }>();
  const [narrowDirectory, setNarrowDirectory] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = usePaneWidth('directory');
  const [detailWidth, setDetailWidth] = usePaneWidth('details');
  const sidebarToggle = useRef<HTMLSpanElement>(null);
  const [desktopDirectory, setDesktopDirectory] = useState(() => window.matchMedia('(min-width: 701px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(min-width: 701px)');
    const update = () => setDesktopDirectory(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const [actors, setActors] = useState<AgentSummary[]>([]);
  const [actorsState, setActorsState] = useState<LoadState>('loading');
  const [threadPanel, setThreadPanel] = useState<ThreadPanel | null>(null);
  const [detailTab, setDetailTab] = useState<AssistantDetailTab>('tasks');
  const catalogLoaded = useAvatarCatalog();
  const assistantSearch = useRef<HTMLInputElement>(null);
  const threadHeading = useRef<HTMLHeadingElement>(null);
  const threadPanelHeading = useRef<HTMLHeadingElement>(null);
  const panelOrigin = useRef<HTMLButtonElement>(null);
  const workspace = useRef<HTMLElement>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [botsState, setBotsState] = useState<LoadState>('idle');
  const [botsError, setBotsError] = useState('');
  const [educationId, setEducationId] = useState<string>();
  const [educationAssistantIds, setEducationAssistantIds] = useState<string[]>([]);
  const directoryRequest = useRef(0);
  const directoryLoaded = useRef(false);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [targetSpaceId, setTargetSpaceId] = useState<string | null>(null);
  const [allHistory, setAllHistory] = useState(false);
  const spaceValue = allHistory ? 'all' : targetSpaceId ?? 'default';
  const [spaces, setSpaces] = useState<SpaceItem[]>([]);
  const [directory, setDirectory] = useState<WorkspaceDirectory>();
  const [assistantDraft, setAssistantDraft] = useState<{ draft: ChatCreationDraft; account: number }>();
  const [workspaceAction, setWorkspaceAction] = useState<WorkspaceAction | null>(null);
  const [collaborators, setCollaborators] = useState<{ key: string; rows: Collaborators; failed?: boolean }>();
  const [teamRevision, setTeamRevision] = useState(0);
  const workspaceRequest = useRef(0);
  const activeAssistant = useRef<string | null>(null);
  // Updated synchronously when the accepted receipt arrives, even if a
  // history preview opens before the preference write finishes.
  const latestAnchorId = useRef<string | undefined>(undefined);
  const [historyRecord, setHistoryRecord] = useState<AssistantHistoryRecord & { fromRecent?: boolean }>();
  const delegationJumpRef = useRef<{ assistantId: string; cid?: string; messageId?: string } | null>(null);
  const [activeSessions, setActiveSessions] = useState(() => new Map<string, { cid: string; kind: "new-work" | "resume-session" }>());
  const [selectedRecentId, setSelectedRecentId] = useState<string>();
  const [recent, setRecent] = useState<{ scope: string; rows: AssistantHistoryRecord[] }>();
  const [sessionRevision, setSessionRevision] = useState(0);
  const [openingSession, setOpeningSession] = useState(false);
  const sessionLock = useRef(false);
  const [sessionError, setSessionError] = useState(false);
  const visibleConversations = useRef(new Set<string>());
  const acceptedConversations = useRef(new Set<string>());
  const [searchQuery, setSearchQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchState, setSearchState] = useState<LoadState>('idle');
  const [searchError, setSearchError] = useState('');
  const [tasks, setTasks] = useState<TaskCard[]>([]);
  const [tasksState, setTasksState] = useState<LoadState>('idle');
  const [tasksError, setTasksError] = useState('');
  const [expandedTaskIds, setExpandedTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const botNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const bot of bots) {
      if (bot.agent_id && bot.name) map.set(bot.agent_id, bot.name);
    }
    return map;
  }, [bots]);
  const [routineExecutionReceipts, setRoutineExecutionReceipts] = useState(() => new Map<string, RoutineExecutionReceipt>());
  const searchRequest = useRef(0);
  const tasksRequest = useRef(0);
  const composing = useRef(false);

  useLayoutEffect(() => { workspace.current?.scrollTo(0, 0); }, [view]);

  const labelFor = useCallback((item: AppRailItem) => t(item.labelKey, item.fallback), [t]);
  const selectedDirectory = directory?.assistantId === selectedId ? directory : undefined;
  const assistantSpaces = selectedDirectory?.spaces ?? [];
  const selectedSpace = assistantSpaces.find(space => space.space_id === targetSpaceId);
  const hasNamedScope = spaceValue !== 'all' && spaceValue !== 'default';
  const canReadScope = selectedDirectory?.state === 'ready';
  const hasWorkspace = canReadScope && !selectedDirectory.unavailable && !selectedDirectory.taskUnavailable
    && (targetSpaceId === null || Boolean(selectedSpace));
  const sessionScope = JSON.stringify([selectedId, targetSpaceId]);
  const activeSession = hasWorkspace && !allHistory ? activeSessions.get(sessionScope) : undefined;
  const activeCid = activeSession?.cid;
  const recentScope = hasWorkspace && selectedId ? sessionScope : undefined;
  useEffect(() => {
    if (!recentScope || !selectedId) return;
    let alive = true;
    const account = accountGeneration.current;
    void listBotSessions(selectedId, targetSpaceId, 5).then(({ sessions }) => {
      if (alive && account === accountGeneration.current) {
        setRecent({ scope: recentScope, rows: sessions.filter(row => row.space_id === targetSpaceId) });
      }
    }, () => { if (alive) setRecent(undefined); });
    return () => { alive = false; };
  }, [accountGeneration, recentScope, selectedId, targetSpaceId, sessionRevision]);
  const recentRows = recentScope && recent?.scope === recentScope ? recent.rows : [];
  useEffect(() => { setSessionError(false); }, [sessionScope]);
  useLayoutEffect(() => {
    if (delivery && (view !== 'task' || delivery.botId !== selectedId || delivery.account !== accountGeneration.current
      || selectedDirectory?.state === 'error' || (canReadScope && (!hasWorkspace || delivery.space !== targetSpaceId)))) setDelivery(undefined);
  }, [view, delivery, selectedId, selectedDirectory, canReadScope, hasWorkspace, targetSpaceId]);
  // Reading another source never grants action authority over it. Only an
  // explicitly opened checkpoint branch is an editable history view.
  const canCompose = hasWorkspace && (!historyRecord
    || (historyRecord.checkpoint_branch === true && historyRecord.space_id === targetSpaceId));
  const historyDraft = selectedId && hasWorkspace && historyRecord && !canCompose && historyRecord.space_id === targetSpaceId
    ? readSessionDraftText(selectedId, targetSpaceId, historyRecord.conversation_id) : undefined;
  const collaboratorKey = selectedId && canCompose ? JSON.stringify([selectedId, targetSpaceId, teamRevision]) : '';
  const activeCollaborators = collaborators?.key === collaboratorKey ? collaborators.rows : [];
  const spaceTeam = selectedSpace ? activeCollaborators.filter(person => person.agentId !== selectedId
    && !person.reasons.includes('outside_space')) : [];

  const loadAssistantSpaces = useCallback(async (assistantId: string, ordinary = false) => {
    const request = ++workspaceRequest.current;
    const account = accountGeneration.current;
    const current = () => request === workspaceRequest.current && account === accountGeneration.current;
    setHistoryRecord(undefined);
    setDirectory(previous => ({
      assistantId, state: 'loading', spaces: previous?.assistantId === assistantId ? previous.spaces : [],
    }));
    try {
      // Opening a BOT from the directory is independent of the last project.
      // History is aggregated for reading only. The composer gets an unscoped target.
      if (ordinary) {
        const spaces = await listBotWorkspaces(assistantId);
        if (!current()) return;
        latestAnchorId.current = undefined;
        setTargetSpaceId(null);
        setAllHistory(true);
        setCollaborators(undefined);
        setDirectory({ assistantId, spaces, state: 'ready' });
        return;
      }
      const { spaces, position, unavailable } = await restoreBotWorkspace(assistantId);
      if (!current()) return;
      latestAnchorId.current = position?.anchorId;
      setTargetSpaceId(position?.spaceId ?? null);
      setAllHistory(!!unavailable);
      // Older builds saved read-only previews. Re-enter the working space,
      // restoring a branch only when it was explicitly opened for editing.
      setHistoryRecord(position?.preview ? undefined : position?.history);
      setCollaborators(undefined);
      setDirectory({ assistantId, spaces, state: 'ready', unavailable,
        taskUnavailable: position?.taskUnavailable, anchorId: position?.anchorId });
    } catch (error) {
      if (current()) setDirectory({ assistantId, spaces: [], state: 'error', error: errorText(error) });
      throw error;
    }
  }, [accountGeneration]);

  useEffect(() => {
    if (!collaboratorKey || !selectedId || !canReadScope) return;
    let current = true;
    const account = accountGeneration.current;
    void readBotCollaborators(selectedId, selectedSpace?.space_id ?? null).then(rows => {
      if (current && account === accountGeneration.current) setCollaborators({ key: collaboratorKey, rows });
    }, () => {
      if (current && account === accountGeneration.current) setCollaborators({ key: collaboratorKey, rows: [], failed: true });
    });
    return () => { current = false; };
  }, [accountGeneration, canReadScope, collaboratorKey, selectedId, selectedSpace]);

  const [hiddenBots, setHiddenBots] = useState<Bot[]>([]);
  const loadDirectory = useCallback(async (background = false) => {
    const request = ++directoryRequest.current;
    const account = accountGeneration.current;
    const current = () => request === directoryRequest.current && account === accountGeneration.current;
    if (!background) setBotsState('loading');
    setBotsError('');
    try {
      const result = await listBots();
      if (!current()) return;
      setBots(result.bots.filter(bot => !result.hidden.has(bot.agent_id)));
      setHiddenBots(result.bots.filter(bot => result.hidden.has(bot.agent_id)));
      setBotsState('ready');
    } catch (error) {
      if (!current() || background) return;
      setBots([]);
      setHiddenBots([]);
      setBotsError(errorText(error));
      setBotsState('error');
    }
  }, [accountGeneration]);

  const loadSpaces = useCallback(async () => {
    try {
      setSpaces(await listSpaces());
    } catch {
      setSpaces([]);
    }
  }, []);

  useEffect(() => {
    void loadDirectory(directoryLoaded.current);
    directoryLoaded.current = true;
  }, [lang, loadDirectory]);
  useEffect(() => { void loadSpaces(); }, [loadSpaces]);
  useEffect(() => {
    const account = accountGeneration.current;
    let generation = 0;
    const load = async () => {
      const request = ++generation;
      try {
        const { bot, assistantIds } = await loadEduSeedBot();
        if (account !== accountGeneration.current || request !== generation) return;
        setEducationId(bot && bot.state !== 'recycled' && bot.state !== 'creating' ? bot.id : undefined);
        setEducationAssistantIds(assistantIds ?? []);
      } catch {
        // An unavailable education integration must not hide ordinary assistants.

      }
    };
    void load();
    const off = window.cogseed?.onPushEvent?.('packages:eduseed-bot-changed', () => {
      void load();
      void loadDirectory(true);
    });
    return () => { generation++; off?.(); };
  }, [accountGeneration, loadDirectory]);

  const loadActors = useCallback(async () => {
    const currentAccount = accountGeneration.current;
    setActorsState('loading');
    try {
      const result = await listAgents();
      if (currentAccount !== accountGeneration.current) return;
      setActors(result);
      setActorsState('ready');
    } catch {
      if (currentAccount === accountGeneration.current) setActorsState('error');
    }
  }, [accountGeneration]);
  useEffect(() => { void loadActors(); }, [loadActors]);

  const filter = useMemo<ThreadFilter>(() => (
    spaceValue === 'all'
      ? { kind: 'all-readable-spaces' }
      : { kind: 'current-space', spaceId: spaceValue === 'default' ? null : spaceValue }
  ), [spaceValue]);
  const sourceId = historyRecord?.conversation_id;
  const branchCid = historyRecord?.checkpoint_branch ? sourceId : undefined;
  const selection = useMessageSelection(JSON.stringify([
    view, selectedId, spaceValue, targetSpaceId, sourceId, canCompose, narrowDirectory,
  ]), libraryTarget, t, targetSpaceId);

  const { history, view: timeline, messages, rememberPosition, newMessages, loadEarlier, reset: resetTimeline, followTimelineContent,
    refresh: refreshTimeline, jumpToLatest } = useBotTimeline(selectedId, filter, sourceId,
    view === 'task' && canReadScope, accountGeneration, sourceId ? undefined : selectedDirectory?.anchorId);
  const items = useMemo(() => [...messages].reverse(), [messages]);
  const hasTimelineMessage = useCallback((cid: string, messageId: string) => messages.some(item =>
    item.origin.conversationId === cid && item.origin.messageId === messageId), [messages]);

  const loadTasks = useCallback(async (assistantId: string, nextFilter: ThreadFilter, background = false) => {
    const request = ++tasksRequest.current;
    if (!background) setTasksState('loading');
    setTasksError('');
    try {
      const result = await readThreadTasks(assistantId, nextFilter);
      if (request !== tasksRequest.current) return;
      // Parent tasks are the timeline rows; child tasks are represented by
      // their parent, matching the classic projection's read behavior.
      const byId = new Map<string, ThreadTask>();
      for (const task of result.items) {
        if (task.parentTaskId) continue;
        const key = task.routineRun ? JSON.stringify([task.routineRun.routineId, task.routineRun.runKey]) : task.id;
        const existing = byId.get(key);
        if (!existing || Date.parse(task.updatedAt) >= Date.parse(existing.updatedAt)) byId.set(key, task);
      }
      const childForms = new Map<string, ThreadTask[]>();
      for (const task of result.items) {
        if (!task.parentTaskId) continue;
        const siblings = childForms.get(task.parentTaskId) ?? [];
        siblings.push(task);
        childForms.set(task.parentTaskId, siblings);
      }
      setTasks([...byId.values()].map(task => ({ ...task, childForms: childForms.get(task.id) }))
        .sort((a, b) => taskRequestTime(b) - taskRequestTime(a)
          || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.id.localeCompare(b.id)));
      setTasksState('ready');
    } catch (error) {
      if (request !== tasksRequest.current) return;
      if (!background) setTasks([]);
      setTasksError(errorText(error));
      setTasksState(previous => background && previous === 'ready' ? 'ready' : 'error');
    }
  }, []);

  const refreshAfterComposer = useCallback((cid?: string) => {
    if (!selectedId) return;
    if (cid) acceptedConversations.current.add(cid);
    refreshTimeline(Boolean(cid));
    void loadTasks(selectedId, filter, true);
  }, [filter, loadTasks, refreshTimeline, selectedId]);

  const taskByRun = useMemo(() => {
    const byRun = new Map<string, TaskCard>();
    for (const task of tasks) {
      if (!task.runId) continue;
      const key = executionKey(task.cid, task.runId);
      if (!byRun.has(key) || (task.executionKind === 'group-chat' && byRun.get(key)?.executionKind !== 'group-chat')) byRun.set(key, task);
    }
    return byRun;
  }, [tasks]);
  const primaryCid = branchCid || latestAnchorId.current || messages.find(item => item.origin.spaceId === targetSpaceId)?.origin.conversationId;
  const [quote, setQuote] = useState<{ source_cid: string; source_msg_id: string; text: string }>();
  useLayoutEffect(() => setQuote(undefined), [selectedId, targetSpaceId, branchCid]);
  const activeCids = JSON.stringify(view === 'task' && canReadScope && selectedId
    ? [...new Set(tasks.filter(task => taskIsExecuting(task) && (!sourceId || task.cid === sourceId)).map(task => task.cid))].sort()
    : []);
  const confirmationCids = JSON.stringify(!canCompose ? [] : sourceId ? [sourceId] : [...new Set(
    messages.filter(item => item.kind === 'message').map(item => item.origin.conversationId),
  )].sort());
  const { runs: executionRuns, begin: beginExecution } = useThreadExecution(activeCids, accountGeneration, refreshAfterComposer, t);

  const liveTurns = runningTurns(executionRuns, primaryCid);
  useLayoutEffect(followTimelineContent, [executionRuns, tasks, followTimelineContent]);
  useEffect(() => {
    if (view !== 'task' || !selectedId || !canReadScope || !window.cogseed?.stream) return;
    const account = accountGeneration.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const handle = watchRunCenterBoard(change => {
      if (timer || (change && !change.browserChanged && !change.eventType?.startsWith('task.'))) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (accountGeneration.current === account) void loadTasks(selectedId, filter, true);
      }, 180);
    }, () => accountGeneration.current === account);
    return () => { clearTimeout(timer); handle?.cancel(); };
  }, [accountGeneration, canReadScope, filter, loadTasks, selectedId, view]);

  const executionAnchors = useMemo(() => {
    const requests = new Map<string, string>();
    const sources = new Map<string, string>();
    const fileRequests = new Map<string, string>();
    const clarification = new Map<string, string>();
    const outputRequests = new Map<string, string>();
    const sourceParticipants = new Map<string, { mention_agent_ids?: unknown; external_agent_ids?: unknown }>();
    const sourceFiles = new Map<string, string[]>();
    const replies = new Map<string, string>();
    const settledTurns = new Map<string, Set<string>>();
    for (const item of items) {
      if (item.kind !== 'message') continue;
      const { message, origin } = item;
      const role = messageRole(message);
      const key = executionKey(origin.conversationId, typeof message.run_id === 'string' ? message.run_id : '');
      if (message.deleted_at) {
        clarification.delete(origin.conversationId);
        fileRequests.delete(key);
      } else if (role === 'user') {
        const prior = clarification.get(origin.conversationId);
        const request = threadMessageText(message);
        fileRequests.set(key, prior ? `${prior}\n${request}` : request);
        clarification.delete(origin.conversationId);
      }
      if (!message.deleted_at && role === 'assistant' && !item.outputs?.length && !message.dispatch && !message.system_kind
        && /[?？]/.test(threadMessageText(message)) && fileRequests.has(key)) {
        clarification.set(origin.conversationId, fileRequests.get(key)!);
      }
      if (!message.deleted_at && role === 'assistant' && item.outputs?.length && !message.failure_code) {
        clarification.delete(origin.conversationId);
        const request = fileRequests.get(key);
        if (request) outputRequests.set(item.key, userDisplayText(request));
      }
      if (typeof message.run_id !== 'string') continue;
      const id = messageId(item);
      if (role === 'user') {
        requests.set(key, requests.has(key) || message.deleted_at ? '' : threadMessageText(message));
        if (!sources.has(key)) sources.set(key, id);
        const files = messageFileNames(message.attachments);
        if (files.length) sourceFiles.set(executionKey(origin.conversationId, id), files);
        if (message.member_snapshot && typeof message.member_snapshot === 'object') {
          sourceParticipants.set(executionKey(origin.conversationId, id), message.member_snapshot);
        }
      }
      if (role === 'assistant' && !message.dispatch && !message.deleted_at && !message.run_summary && !message.system_kind
        && (message.form || threadMessageText(message))) replies.set(key, id);
      if (message.turn_end !== true) continue;
      if (typeof message.turn_id === 'string') {
        const settled = settledTurns.get(key) ?? new Set<string>();
        settled.add(message.turn_id);
        settledTurns.set(key, settled);
      }
    }
    return { requests, sources, sourceParticipants, sourceFiles, replies, settledTurns, outputRequests };
  }, [items]);

  const inlineForms = useMemo(() => {
    const byMessage = new Map<string, ThreadTask>();
    if (threadPanel === 'tasks' && detailTab === 'tasks') return byMessage;
    for (const root of tasks) {
      for (const task of [root, ...(root.childForms ?? [])]) {
        const wait = task.waitingFor;
        if (task.status === 'waiting_user' && wait?.who === 'user' && typeof wait.formId === 'string'
          && typeof wait.messageId === 'string' && (wait.entry === 'native-form' || wait.what === 'form')) {
          byMessage.set(executionKey(task.cid, wait.messageId), task);
        }
      }
    }
    return byMessage;
  }, [detailTab, tasks, threadPanel]);

  useLayoutEffect(() => {
    const visible = new Set(items.map(item => item.origin.conversationId));
    visibleConversations.current = visible;
    for (const cid of visible) acceptedConversations.current.delete(cid);
  }, [items]);

  useLayoutEffect(() => {
    if (view !== 'task' || !selectedId || !canReadScope) return;
    const account = accountGeneration.current;
    let queued: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = window.cogseed?.onPushEvent?.('conversations:updated', event => {
      const cid = event.cid;
      if (account !== accountGeneration.current || typeof cid !== 'string' || !cid || event.from === 'user') return;
      // A routine can finish in a new conversation. A push only invalidates
      // the current host-filtered page, never authorizes reading the pushed id.
      if (!visibleConversations.current.has(cid) && !acceptedConversations.current.has(cid)
        && (sourceId || (event.from !== 'commander' && event.turnEnd !== true))) return;
      if (queued) return;
      queued = setTimeout(() => {
        queued = undefined;
        if (account === accountGeneration.current) refreshAfterComposer();
      }, 120);
    });
    return () => {
      clearTimeout(queued);
      unsubscribe?.();
      acceptedConversations.current.clear();
      visibleConversations.current.clear();
    };
  }, [accountGeneration, canReadScope, refreshAfterComposer, selectedId, sourceId, view]);

  const clearSearch = useCallback(() => {
    searchRequest.current += 1;
    setSearchQuery('');
    setSubmittedQuery('');
    setSearchResults([]);
    setSearchTotal(0);
    setSearchError('');
    setSearchState('idle');
  }, []);

  const runSearch = useCallback(async (queryText: string) => {
    const query = queryText.trim();
    if (!selectedId || !query || !canReadScope) {
      clearSearch();
      return;
    }
    const request = ++searchRequest.current;
    const spaceId = spaceValue === 'all' ? undefined : spaceValue === 'default' ? null : spaceValue;
    setSubmittedQuery(query);
    setSearchState('loading');
    setSearchError('');
    setSearchResults([]);
    setSearchTotal(0);
    try {
      const result = await readThreadSearch(selectedId, query, spaceId);
      if (request !== searchRequest.current) return;
      setSearchResults(result.results);
      setSearchTotal(result.total);
      setSearchState('ready');
    } catch (error) {
      if (request !== searchRequest.current) return;
      setSearchResults([]);
      setSearchTotal(0);
      setSearchError(errorText(error));
      setSearchState('error');
    }
  }, [clearSearch, selectedId, spaceValue, canReadScope]);

  const submitSearch = useCallback((event: FormEvent) => {
    event.preventDefault();
    if (composing.current) return;
    void runSearch(searchQuery);
  }, [runSearch, searchQuery]);

  useLayoutEffect(() => {
    // Scope/view changes invalidate both in-flight searches and task reads.
    searchRequest.current += 1;
    tasksRequest.current += 1;
    setSearchResults([]);
    setSearchTotal(0);
    setSearchError('');
    setSearchState('idle');
    setSubmittedQuery('');
    setTasks([]);
    setExpandedTaskIds(new Set());
    setTasksError('');
    setTasksState('idle');
  }, [selectedId, filter, view, canReadScope]);

  useEffect(() => {
    if (view !== 'task' || !selectedId || !canReadScope) return;
    void loadTasks(selectedId, filter);
  }, [view, selectedId, filter, loadTasks, canReadScope]);

  useEffect(() => {
    if (!selectedId || botsState !== 'ready') return;
    if (![...bots, ...hiddenBots].some(bot => bot.agent_id === selectedId)) setSelectedId(null);
  }, [bots, hiddenBots, botsState, selectedId]);

  const filteredBots = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return bots;
    return bots.filter((bot) => `${bot.name}\n${bot.description}\n${bot.agent_id}`.toLocaleLowerCase().includes(needle));
  }, [bots, query]);

  const selectedBot = [...bots, ...hiddenBots].find(bot => bot.agent_id === selectedId) ?? null;
  const [tooltipAnchor, setTooltipAnchor] = useState<HTMLElement | null>(null);
  const dismissTooltip = useCallback(() => setTooltipAnchor(null), []);
  const compactSidebar = desktopDirectory && sidebarCollapsed;
  const activeRecent = view === 'task' && !compactSidebar
    && (historyRecord ? historyRecord.fromRecent : selectedRecentId === sourceId)
    && recentRows.some(row => row.conversation_id === sourceId);
  const selectedAssistant = (view === 'task' && !activeRecent) || view === 'eduseed' ? selectedId : null;
  const [mainDetails, setMainDetails] = useState(false);
  const mainDetailsOpen = mainDetails && view === 'task' && !selectedBot;
  const [catalogTab, setCatalogTab] = useState<'skills'|'plugins'|'mcp'>();
  function manageAbilities(area: AbilityArea) {
    if (area === 'kb' || area === 'recall') return openModule(area);
    openModule('connections');
    setCatalogTab(area);
  }
  const detailsOpen = view === 'task' && Boolean(selectedBot && threadPanel);
  useLayoutEffect(() => {
    // A media query triggered by a manual resize must never resize the window back.
    fitThreadWindow(sidebarCollapsed, detailsOpen || mainDetailsOpen);
  }, [sidebarCollapsed, detailsOpen, mainDetailsOpen]);
  useLayoutEffect(() => () => fitThreadWindow(false, false), []);
  useEffect(() => { if (!compactSidebar || botsState !== 'ready') dismissTooltip(); }, [compactSidebar, botsState, bots, dismissTooltip]);
  const pins = useBotPins(accountKey);
  const directoryMenu = useDirectoryMenu();
  async function setShelfHidden(id: string, hidden: boolean) {
    const account = accountGeneration.current;
    try {
      await invokeContract({ channel: 'personal_bot.set_shelf_visibility',
        result: z.object({ ok: z.boolean(), hidden: z.boolean() }) }, { agentId: id, hidden });
      if (account !== accountGeneration.current) return false;
      if (hidden) pins.move(id, false);
      await loadDirectory(true);
      if (hidden && selectedId === id) showAssistantDirectory();
      return true;
    } catch (error) {
      if (account === accountGeneration.current) setBotsError(errorText(error));
      return false;
    }
  }
  function botMenu(event: React.MouseEvent, bot: Bot) {
    directoryMenu.open(event, [
      { label: pins.ids.includes(bot.agent_id) ? t('chat.conv_unpin_title', '取消置顶') : t('chat.conv_pin_title', '放在顶部'),
        run: () => pins.move(bot.agent_id, !pins.ids.includes(bot.agent_id)) },
      { label: t('home.hideAssistant', '收起这个助手'), run: () => void setShelfHidden(bot.agent_id, true) },
      { label: t('home.assistantSettings', '助手设置'), run: () => { openAssistant(bot.agent_id); setDetailTab('abilities'); setThreadPanel('tasks'); } },
    ]);
  }
  const matchingHiddenBots = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return needle ? hiddenBots.filter(bot => `${bot.name}\n${bot.description}\n${bot.agent_id}`.toLocaleLowerCase().includes(needle)) : hiddenBots;
  }, [hiddenBots, query]);
  const pinnedBots = pins.ids.flatMap(id => bots.filter(bot => bot.agent_id === id));
  const visibleBots = (compactSidebar ? bots : filteredBots).filter(bot => !pins.ids.includes(bot.agent_id));
  const canRecycleSelected = selectedBot?.source === 'custom' && !educationAssistantIds.includes(selectedBot.agent_id);
  const actorsById = useMemo(() => new Map([...actors, ...bots].map(actor => [actor.agent_id, actor])), [actors, bots]);

  function openAssistant(id: string, initial?: { spaceId: string | null; spaces: SpaceItem[] }, jump?: { cid?: string; messageId?: string }) {
    setMainDetails(false);
    delegationJumpRef.current = jump ? { assistantId: id, ...jump } : null;
    // 教育 BOT 与其他助手一致：默认进入对话。工作台由对话页头的“教育工作台”
    // 按钮（openEducation）显式打开，不再是点助手的默认落点。
    void rememberAssistant(id).catch(() => {});
    setHistoryRecord(undefined);
    if (id !== selectedId) {
      rememberPosition();
      setDetailDestination(undefined);
      if (view !== 'task' || threadPanel !== 'tasks' || detailTab !== 'routines') {
        setThreadPanel(null);
        setDetailTab('tasks');
      }
    }
    activeAssistant.current = id;
    if (initial) chooseWorkspace(id, initial.spaceId, initial.spaces);
    else void loadAssistantSpaces(id, true).catch(() => {});
    setView('task');
    setSelectedId(id);
    setNarrowDirectory(false);
    if (window.matchMedia('(max-width: 700px)').matches) requestAnimationFrame(() => threadHeading.current?.focus());
  }

  function openEducation(id: string) {
    void rememberAssistant(id).catch(() => {});
    activeAssistant.current = id;
    void loadAssistantSpaces(id).catch(() => {});
    setEducationId(id);
    setEducationAssistantIds(ids => ids.includes(id) ? ids : [...ids, id]);
    setSelectedId(id);
    setHistoryRecord(undefined);
    setQuery('');
    openModule('eduseed', id);
    void loadDirectory(true);
  }

  const [groupRevision, setGroupRevision] = useState(0);
  const [convertGroup, setConvertGroup] = useState<{
    owner: Bot; sourceCid: string; sourceTitle: string;
  }>();
  const [mainHome, setMainHome] = useState(0);
  const [mainRevision, setMainRevision] = useState(0);
  const [mainTarget, setMainTarget] = useState<string>();
  const [draftSeed, setDraftSeed] = useState<{ text: string; version: number }>();
  function openMainBot(fresh = false, target?: string) {
    if (!target && !fresh) setMainHome(value => value + 1);
    setMainTarget(target);
    setDraftSeed(undefined);
    setMainDetails(false);
    rememberPosition();
    ++workspaceRequest.current;
    activeAssistant.current = null;
    setSelectedId(null);
    setHistoryRecord(undefined);
    setDirectory(undefined);
    setThreadPanel(null);
    setSelectedRecentId(undefined);
    setTargetSpaceId(null);
    setNarrowDirectory(false);
    setView('task');
    if (fresh) setMainRevision(value => value + 1);
  }

  function openAssistantFromMainBot(assistantId: string, targetCid?: string, targetMessageId?: string) {
    const jump = { cid: targetCid, messageId: targetMessageId };
    if (!bots.some(bot => bot.agent_id === assistantId)) {
      void addBotToShelf(assistantId)
        .then(() => loadDirectory(true))
        .catch(() => {})
        .finally(() => openAssistant(assistantId, undefined, jump));
      return;
    }
    openAssistant(assistantId, undefined, jump);
  }

  useEffect(() => {
    const target = delegationJumpRef.current;
    if (!target || selectedBot?.agent_id !== target.assistantId || timeline.status !== 'ready') return;
    const container = history.current;
    if (!container) return;
    const selector = target.messageId
      ? `[data-thread-message-id="${CSS.escape(target.messageId)}"]`
      : target.cid
        ? `[data-conversation-id="${CSS.escape(target.cid)}"]`
        : '';
    const row = selector ? container.querySelector<HTMLElement>(selector) : null;
    if (row) {
      delegationJumpRef.current = null;
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      row.classList.remove('is-delegation-flash');
      void row.offsetWidth;
      row.classList.add('is-delegation-flash');
      const timer = window.setTimeout(() => row.classList.remove('is-delegation-flash'), 1800);
      return () => window.clearTimeout(timer);
    }
  }, [selectedBot, timeline.status, messages, sourceId]);

  function onEducationRemoved(id: string) {
    if (selectedId === id) setSelectedId(null);
    if (educationId === id) setEducationId(undefined);
    setEducationAssistantIds(ids => ids.filter(item => item !== id));
    setView('task');
    setDetailDestination(undefined);
    setNarrowDirectory(true);
    void loadDirectory(true);
  }

  function onAssistantRemoved(id: string) {
    directoryRequest.current += 1;
    if (activeAssistant.current === id) workspaceRequest.current += 1;
    setBots(rows => rows.filter(row => row.agent_id !== id));
    setActors(rows => rows.filter(row => row.agent_id !== id));
    setTeamRevision(revision => revision + 1);
    if (activeAssistant.current === id) {
      activeAssistant.current = null;
      setSelectedId(null);
      setHistoryRecord(undefined);
      setDirectory(undefined);
      setWorkspaceAction(null);
      setThreadPanel(null);
      setNarrowDirectory(true);
      setAllHistory(false);
      setTargetSpaceId(null);
      requestAnimationFrame(() => assistantSearch.current?.focus());
    }
    void loadDirectory(true);
    void loadActors();
  }

  function showCreatedBot(bot: Bot, open: boolean) {
    directoryRequest.current += 1;
    setBots(rows => rows.some(row => row.agent_id === bot.agent_id)
      ? rows.map(row => row.agent_id === bot.agent_id ? bot : row) : [...rows, bot]);
    setBotsState('ready');
    setBotsError('');
    void loadDirectory(true);
    void loadActors();
    if (open) {
      setQuery('');
      openAssistant(bot.agent_id);
    }
  }

  async function startWorkspaceTask(assistantId: string, spaceId: string) {
    const account = accountGeneration.current;
    const request = workspaceRequest.current;
    const sameAccount = () => account === accountGeneration.current && request === workspaceRequest.current;
    if (educationAssistantIds.includes(assistantId)) throw new Error(t('rendererNext.workspaces.unavailable'));
    const scope = await listBotWorkspaces(assistantId);
    if (!sameAccount()) return;
    if (!scope.some(space => space.space_id === spaceId)) throw new Error(t('rendererNext.workspaces.unavailable'));
    if (!bots.some(bot => bot.agent_id === assistantId)) {
      const bot = await addBotToShelf(assistantId);
      if (!sameAccount()) return;
      showCreatedBot(bot, false);
    }
    openAssistant(assistantId, { spaceId, spaces: scope });
    setThreadPanel(null);
  }

  // Only a concrete selection can change the send target. Main serializes the
  // write with restores, including a quick switch away from this assistant.
  function chooseWorkspace(assistantId: string, spaceId: string | null, spaces: SpaceItem[], record?: AssistantHistoryRecord, anchorId?: string) {
    const request = ++workspaceRequest.current;
    const account = accountGeneration.current;
    const current = () => request === workspaceRequest.current && account === accountGeneration.current
      && activeAssistant.current === assistantId;
    setDirectory({ assistantId, spaces, state: 'loading' });
    setHistoryRecord(undefined);
    setCollaborators(undefined);
    void rememberAssistant(assistantId, { spaceId, conversationId: anchorId ?? record?.conversation_id }).then(({ saved }) => {
      if (!current()) return;
      latestAnchorId.current = anchorId;
      setDirectory({ assistantId, spaces, state: 'ready', unavailable: !saved, anchorId });
      setAllHistory(!saved);
      setTargetSpaceId(saved ? spaceId : null);
      setHistoryRecord(saved ? record : undefined);
    }, error => {
      if (current()) setDirectory({ assistantId, spaces, state: 'error', error: errorText(error) });
    });
  }

  function returnToTimeline() {
    if (activeSession) setActiveSessions(previous => {
      const next = new Map(previous);
      next.delete(sessionScope);
      return next;
    });
    setHistoryRecord(undefined);
    rememberPositionInSpace(latestAnchorId.current);
  }

  function selectWorkspace(value: string) {
    if (!selectedId || !value) return;
    if (value !== spaceValue && detailTab !== 'routines') setDetailTab('tasks');
    if (value === 'all') {
      if (activeCid && !historyRecord) returnToTimeline();
      latestAnchorId.current = undefined;
      setHistoryRecord(undefined);
      setSelectedRecentId(undefined);
      setTargetSpaceId(null);
      setDirectory({ assistantId: selectedId, spaces: assistantSpaces, state: 'ready' });
      setAllHistory(true);
      return;
    }
    chooseWorkspace(selectedId, value === 'default' ? null : value, assistantSpaces);
  }

  function reviewCreation(draft: ChatCreationDraft, assistant: Pick<Bot, 'agent_id' | 'name'>) {
    if (draft.kind === 'assistant') setAssistantDraft({ draft, account: accountGeneration.current });
    else setWorkspaceAction({ kind: 'space', assistant, draft });
  }

  async function updateWorkspace(spaceId: string) {
    const owner = workspaceAction?.assistant.agent_id;
    if (!owner) return;
    const account = accountGeneration.current;
    const request = workspaceRequest.current;
    const [scope] = await Promise.all([listBotWorkspaces(owner), loadSpaces(), loadDirectory(), loadActors()]);
    if (account !== accountGeneration.current || activeAssistant.current !== owner || request !== workspaceRequest.current) return;
    chooseWorkspace(owner, spaceId, scope);
    setTeamRevision(value => value + 1);
  }

  function openModule(module: string, detailId?: string, focus?: { tab?: string; skillId?: string }) {
    const isSettingsView = (value: string) => value === 'settings' || BOT_MODULES.some(item => item.module === value);
    const enteringSettings = isSettingsView(module) && !isSettingsView(view);
    if (enteringSettings) {
      settingsReturnView.current = view;
      const origin = document.activeElement;
      settingsReturnFocus.current = origin?.closest('[data-bot-account-menu]')
        ? document.getElementById('bot-account-menu-trigger')
        : origin instanceof HTMLElement && origin !== document.body ? origin : null;
    }
    if (module === 'kb') setKnowledgeBaseVisited(true);
    setSettingsFocus(module === 'settings' ? focus : undefined);
    setCatalogTab(undefined);
    setView(module);
    setDetailDestination(detailId);
    setCognitionDestination(undefined);
    setNarrowDirectory(false);
    if (enteringSettings || (module !== 'task' && !isSettingsView(module) && window.matchMedia('(max-width: 700px)').matches)) {
      requestAnimationFrame(() => {
        if (workspace.current?.dataset.botModule === module) workspace.current.focus();
      });
    }
  }

  function closeSettings() {
    const origin = settingsReturnFocus.current;
    const destination = settingsReturnView.current;
    openModule(destination);
    if (origin?.id === 'bot-account-menu-trigger' && window.matchMedia('(max-width: 700px)').matches) setNarrowDirectory(true);
    requestAnimationFrame(() => {
      if (workspace.current?.dataset.botModule !== destination) return;
      (origin?.getClientRects().length ? origin : workspace.current).focus();
    });
  }

  function openAccountDestination(action: string) {
    if (action === 'settings' || action === 'configuration') {
      openModule('settings', undefined, action === 'configuration' ? { tab: 'configuration' } : undefined);
      return;
    }
    openModule(action);
  }

  function rememberPositionInSpace(conversationId?: string) {
    if (!selectedId || !hasWorkspace) return;
    const request = workspaceRequest.current;
    const account = accountGeneration.current;
    const current = () => request === workspaceRequest.current && account === accountGeneration.current;
    void rememberAssistant(selectedId, { spaceId: targetSpaceId, conversationId }).then(({ saved }) => {
      if (current() && !saved) void loadAssistantSpaces(selectedId).catch(() => {});
    }, error => {
      if (current()) setDirectory({ assistantId: selectedId, spaces: assistantSpaces, state: 'error', error: errorText(error) });
    });
  }

  function openHistory(record: AssistantHistoryRecord, fork = false) {
    if (!selectedId) return;
    if (hasWorkspace && record.checkpoint_branch && (fork || !allHistory)) {
      chooseWorkspace(selectedId, record.space_id, assistantSpaces, record);
    } else {
      setHistoryRecord({ ...record, checkpoint_branch: undefined });
    }
    setThreadPanel(null);
    requestAnimationFrame(() => history.current?.focus());
  }

  function closeHistory() {
    const returnId = historyRecord?.conversation_id;
    if (historyRecord?.checkpoint_branch) rememberPositionInSpace(latestAnchorId.current);
    setHistoryRecord(undefined);
    setThreadPanel('tasks');
    if (returnId) requestAnimationFrame(() => document.querySelector<HTMLElement>(
      `[data-bot-detail-history-open="${CSS.escape(returnId)}"]`,
    )?.focus());
  }

  useLayoutEffect(() => {
    workspace.current?.scrollTo(0, 0);
  }, [view]);

  // Focus on open, before a quick dialog interaction can restore its own trigger.
  useLayoutEffect(() => {
    if (detailsOpen && document.activeElement === panelOrigin.current) {
      threadPanelHeading.current?.focus();
    }
  }, [detailsOpen]);

  function closeThreadPanel() {
    setThreadPanel(null);
    requestAnimationFrame(() => panelOrigin.current?.focus());
  }

  function toggleAssistantDetails(trigger: HTMLButtonElement) {
    panelOrigin.current = trigger;
    if (threadPanel) {
      closeThreadPanel();
      return;
    }
    setThreadPanel('tasks');
  }

  function showAssistantDirectory() {
    // Settings uses a different grid from the mobile directory.
    if (view !== 'task') setView('task');
    setNarrowDirectory(true);
    requestAnimationFrame(() => {
      const row = selectedId && document.querySelector<HTMLElement>(`[data-assistant-shell-id="${CSS.escape(selectedId)}"]`);
      if (row && row.getClientRects().length) row.focus();
      else assistantSearch.current?.focus();
    });
  }

  const currentRail = APP_RAIL_ITEMS.find((item) => item.module === view) ?? APP_RAIL_ITEMS[0];
  const currentLabel = view === 'task' ? t('rendererNext.assistants', '助手') :
    view === 'settings' ? t('settings.title', '设置') : view === 'eduseed' ? t('eduseed.bot.title', '教育 BOT')
      : currentRail ? labelFor(currentRail) : '';
  const isMac = /Macintosh/.test(navigator.userAgent);

  const originLabel = useCallback((item: ThreadItem) => {
    const origin = item.origin;
    if (origin.spaceScope === 'legacy-unscoped') return t('personal_bot.thread_unknown_space', '旧记录空间未知');
    if (origin.spaceId) {
      return assistantSpaces.find(space => space.space_id === origin.spaceId)?.name
        || t('rendererNext.unknownWorkspaceName', '工作空间');
    }
    if (origin.projectId) return t('rendererNext.projectOrigin', `项目 ${origin.projectId}`, { id: origin.projectId });
    return t('rendererNext.defaultSpace', '默认空间');
  }, [assistantSpaces, t]);

  const dateFormat = useMemo(() => new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }), [lang]);
  const timeFormat = useMemo(() => new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }), [lang]);
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  function messageTime(date: Date) {
    const day = date.toDateString();
    const label = day === today.toDateString() ? t('sidebar.bucket.today')
      : day === yesterday.toDateString() ? t('sidebar.bucket.yesterday') : dateFormat.format(date);
    return `${label}  ${timeFormat.format(date)}`;
  }

  // Control messages still anchor execution, but do not split a visible group.
  const visibleItems = useMemo(() => items.filter(item => {
    if (item.kind !== 'message' || messageRole(item.message) !== 'assistant') return true;
    const message = item.message;
    return !(message.dispatch || message.system_kind || message.run_summary) || Boolean(message.form || threadMessageText(message));
  }), [items]);

  const taskStatusLabel = useCallback((task: ThreadTask) => {
    if (task.status === 'awaiting_reconciliation' || task.delegation?.state === 'awaiting_reconciliation')
      return t('personal_bot.delegation.awaiting_reconciliation');
    if (task.reviewStatus === 'acknowledged') return t('rendererNext.execution.acknowledged', '已阅，结果未核实');
    if (task.reviewStatus === 'waiting_confirmation') return t('rendererNext.execution.review', '待复核');
    if (task.blockedBy === 'gate') return t('personal_bot.status_blocked_gate', '等待审批');
    if (task.blockedBy === 'step') return t('personal_bot.status_blocked_step', '等待步骤');
    if (task.blockedBy === 'conflict') return t('personal_bot.status_blocked_conflict', '存在冲突');
    if (task.presentedState === 'needs-verification') return t('personal_bot.status_needs_verification', '需要核验');
    if (task.presentedState === 'waiting-collaborator') return t('personal_bot.status_waiting_collaborator', '等待协作');
    return t(`personal_bot.status.${task.presentedState}`, t('personal_bot.thread_unknown_status', '未知状态'));
  }, [t]);

  const taskSourceLabel = useCallback((task: ThreadTask) => {
    if (task.spaceId) {
      const name = spaces.find((space) => space.space_id === task.spaceId)?.name || task.spaceId;
      return t('rendererNext.spaceOrigin', `空间 ${name}`, { id: name });
    }
    if (task.projectId) return t('rendererNext.projectOrigin', `项目 ${task.projectId}`, { id: task.projectId });
    return t('rendererNext.taskDefaultSpace', '默认空间');
  }, [spaces, t]);

  const [currentTask, ...olderTasks] = tasks;
  const importantTasks = olderTasks.filter(taskNeedsAttention);
  const historicalTasks = olderTasks.filter(task => !taskNeedsAttention(task));

  const searchKindLabel = useCallback((kind: SearchResult['kind']) => {
    const key = `rendererNext.searchKind${kind[0].toUpperCase()}${kind.slice(1)}`;
    return t(key, kind);
  }, [t]);

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current)) event.preventDefault();
  };

  function renderTaskCard(task: TaskCard) {
    if (!selectedBot) return null;
    const status = taskStatusLabel(task);
    return (
      <article key={task.id} className="task-card" data-thread-task-id={task.id}>
        <div className="task-card-head">
          <h3>{(task.displayTitle?.trim() || task.title).trim() || t('personal_bot.current_task')}</h3>
          <span className="task-status">{status}</span>
        </div>
        <div className="task-card-meta">
          <span className="task-source">{taskSourceLabel(task)}</span>
          <span>{selectedBot.name}</span>
          {Boolean(task.steps?.length) && <span>{t('personal_bot.taskStepsCount', '{count} 个子步骤', { count: task.steps?.length ?? 0 })}</span>}
          {Boolean(task.artifacts?.length) && <span>{t('personal_bot.taskArtifactsCount', '{count} 份产物', { count: task.artifacts?.length ?? 0 })}</span>}
          <time dateTime={task.updatedAt}>{messageTime(new Date(task.updatedAt))}</time>
        </div>
        <details
          className="task-details"
          onToggle={event => {
            const isOpen = event.currentTarget.open;
            setExpandedTaskIds(prev => {
              if (isOpen === prev.has(task.id)) return prev;
              const next = new Set(prev);
              if (isOpen) next.add(task.id);
              else next.delete(task.id);
              return next;
            });
          }}
        >
          <summary>{t('rendererNext.taskDetails', '查看任务详情')}</summary>
          <BotDetailAction label={t('rendererNext.detail.openRun')} attrs={{ 'data-thread-open-run': task.id }}
            onClick={() => openModule('run-center', task.id)} />
          {expandedTaskIds.has(task.id) && (
            <BotTaskKstarCard
              taskId={task.id}
              botNames={botNameMap}
              t={t}
              accountGeneration={accountGeneration}
            />
          )}
          {canCompose && task.cid && <TaskCheckpoints key={task.cid} cid={task.cid} t={t} accountGeneration={accountGeneration}
            onFork={branch => {
              if (branch.assistantId !== selectedBot.agent_id) return;
              openHistory({ conversation_id: branch.cid, title: branch.title, space_id: branch.spaceId,
                updated_at: branch.updatedAt, checkpoint_branch: true }, true);
            }} />}
          {task.delegation && <p>{task.delegation.peerId} · {t('personal_bot.delegation.' + task.delegation.state)}</p>}
          {(Boolean(task.artifacts?.length) || task.delegation?.state === 'delivered') && <TaskOutputEvidence
            taskId={task.id} assistantId={selectedBot.agent_id} spaceId={task.spaceId} t={t} accountGeneration={accountGeneration} />}
          {Boolean(task.steps?.length) && (
            <div className="task-steps">
              <h4>{t('rendererNext.taskSteps', '步骤')}</h4>
              <ol>{task.steps?.map(step => <li key={step.id}><span>{step.title}</span><span>{step.status === 'awaiting_reconciliation' ? t('personal_bot.delegation.awaiting_reconciliation') : step.status}</span></li>)}</ol>
            </div>
          )}
          {canCompose && <TaskContinuation task={task} assistantId={selectedBot.agent_id} statusLabel={status} sourceLabel={taskSourceLabel(task)}
            t={t} accountGeneration={accountGeneration} onAccepted={refreshAfterComposer} />}
          {canCompose && threadPanel === 'tasks' && detailTab === 'tasks' && <>
            <TaskForm key={`form-${task.id}`} task={task} assistantId={selectedBot.agent_id} t={t}
              accountGeneration={accountGeneration} onAccepted={refreshAfterComposer}
              onCancel={async () => {
                const account = accountGeneration.current;
                await actOnRunCenterTask(task.id, 'abort');
                if (accountGeneration.current === account) refreshAfterComposer(task.cid);
              }} />
            {task.childForms?.map(child => <TaskForm key={child.id} task={child} assistantId={selectedBot.agent_id}
              t={t} accountGeneration={accountGeneration} onAccepted={refreshAfterComposer}
              onCancel={async () => {
                const account = accountGeneration.current;
                await actOnRunCenterTask(child.id, 'abort');
                if (accountGeneration.current === account) refreshAfterComposer(child.cid);
              }} />)}
          </>}
        </details>
      </article>
    );
  }

  return (
    <div className={`app-shell app-shell--bot${isMac ? ' app-shell--macos' : ''}${view === 'task' ? ' app-shell--task' : ''}${view === 'settings' || BOT_MODULES.some(item => item.module === view) ? ' app-shell--settings' : ''}`}
      data-narrow-assistant-directory={narrowDirectory}
      data-bot-sidebar-collapsed={compactSidebar}
      style={{
        '--bot-sidebar-preferred-width': sidebarWidth === undefined ? undefined : `${sidebarWidth}px`,
        '--bot-details-preferred-width': detailWidth === undefined ? undefined : `${detailWidth}px`,
      } as CSSProperties}>
      {isMac && <div className="window-drag-bar" aria-hidden="true">
        {(desktopDirectory || !narrowDirectory) && BOT_MODULES.some(item => item.module === view) && (
          <span className="bot-window-title">{currentLabel}</span>
        )}
      </div>}

      <aside id="bot-assistant-sidebar" className="assistant-sidebar" aria-label={t('rendererNext.assistants', '助手')}
        onMouseOver={event => {
          if (compactSidebar && event.target instanceof Element) setTooltipAnchor(event.target.closest<HTMLElement>('[data-ui-tooltip]'));
        }}
        onMouseLeave={dismissTooltip} onBlur={dismissTooltip} onClickCapture={dismissTooltip}
        onFocus={event => {
          if (compactSidebar && event.target.matches('[data-ui-tooltip]:focus-visible')) setTooltipAnchor(event.target);
        }}>
        {compactSidebar && tooltipAnchor && <Tooltip anchor={tooltipAnchor} onDismiss={dismissTooltip} />}
        <header className="sidebar-header">
          <h1 className="bot-sidebar-brand">
            <img className="brand-mark" alt="" src={brandAvatar} />
            <span className={compactSidebar ? 'sr-only' : undefined}>CogSeed BOT</span>
          </h1>
          <div className="bot-sidebar-actions">
            {desktopDirectory && <SharedButton iconOnly
              icon="panel" role="ghost" hostRef={sidebarToggle}
              className="bot-sidebar-toggle" label={t(compactSidebar ? 'rendererNext.sidebar.expand' : 'rendererNext.sidebar.collapse')}
              attrs={{ [compactSidebar ? 'data-bot-sidebar-expand' : 'data-bot-sidebar-collapse']: '',
                'aria-controls': 'bot-assistant-sidebar', 'aria-expanded': String(!compactSidebar) }}
              onClick={() => {
                setSidebarCollapsed(!compactSidebar);
                requestAnimationFrame(() => sidebarToggle.current?.querySelector('button')?.focus());
              }} />}
            <SharedButton iconOnly icon="home" role="ghost" label={t('home.title', '首页')}
              onClick={() => openModule('home')} />
            <CreateMenu t={t} generation={accountGeneration} bots={bots} onCreated={showCreatedBot}
              onGroup={cid => { setGroupRevision(n => n + 1); setMainDetails(false); openMainBot(false, cid); }} />
          </div>
        </header>

        <div className="bot-primary-actions">
          {sessionError && <span role="alert">{t('rendererNext.session.failed')}</span>}
        </div>
        <div className="assistant-directory">
          <div className="sidebar-search">
            <label className="search-box">
              <Icon name="search" />
              <span className="sr-only">{t('rendererNext.searchAssistants', '搜索助手')}</span>
              <input ref={assistantSearch} value={query} onChange={(event) => setQuery(event.target.value)}
                placeholder={t('rendererNext.searchAssistants', '搜索助手')} type="search" />
            </label>
            <SharedButton iconOnly icon="refresh" role="ghost" className="bot-sidebar-refresh"
              label={t('rendererNext.refreshAssistants', '刷新助手目录')} onClick={() => void loadDirectory()} />
          </div>

          <div className="bot-pin-grid" {...pins.zone(true)} aria-label={t('sidebar.pinned_section')}>
            <button type="button" className="bot-pin bot-pin-main" data-main-bot-entry=""
              aria-label={t('mainBot.title')} aria-pressed={view === 'task' && !selectedBot && !mainTarget}
              title={t('mainBot.title')} onClick={() => openMainBot()}>
              <img src={brandAvatar} draggable={false} alt="" />
              <strong>{t('mainBot.title')}</strong>
              <small>{t('mainBot.subtitle', '主助手')}</small>
            </button>
            {pinnedBots.map(bot => <button key={bot.agent_id} type="button" className="bot-pin"
              {...pins.handle(bot.agent_id)} data-assistant-shell-id={bot.agent_id}
              aria-current={selectedAssistant === bot.agent_id ? 'page' : undefined}
              onContextMenu={event => botMenu(event, bot)}
              title={bot.name + ' · ' + t('chat.conv_unpin_title') + ' (Alt+↓)'}
              aria-label={bot.name} onClick={() => openAssistant(bot.agent_id)}>
              <Avatar identity={bot} size={36} catalogLoaded={catalogLoaded} />
              <strong>{bot.name}</strong>
              {!bot.enabled && <small>{t('rendererNext.connections.disabled')}</small>}
            </button>)}
          </div>
          <BotGroups t={t} generation={accountGeneration} revision={groupRevision} menu={directoryMenu.open} onChanged={() => setGroupRevision(n => n + 1)} active={view === 'task' && !selectedBot ? mainTarget : undefined}
            onOpen={(cid, details) => { openMainBot(false, cid); setMainDetails(!!details); }} />
          <div className="bot-unpin-zone" {...pins.zone(false)}>
          <div className="directory-heading">
            {botsState === 'ready' && <span className="count">{t('personal_bot.specialist_group')} · {visibleBots.length}</span>}
            <BotCreator t={t} accountGeneration={accountGeneration} onCreated={showCreatedBot} />
          </div>

          <div className="assistant-list" data-assistant-directory-state={botsState} aria-busy={botsState === 'loading' || undefined}>
            {botsState === 'loading' && (
              <div className="state-row" role="status">
                <Icon name="loader" />{t('rendererNext.loadingAssistants', '正在读取助手目录…')}
              </div>
            )}
            {botsState === 'error' && (
              <div className="state-card" role="alert">
                <Icon name="x-circle" />
                <div><strong>{t('rendererNext.assistantLoadFailed', '无法读取助手')}</strong><p>{botsError}</p></div>
                <button type="button" className="text-button" onClick={() => void loadDirectory()}>
                  {t('rendererNext.retry', '重试')}
                </button>
              </div>
            )}
            {botsState === 'ready' && !visibleBots.length && (!pinnedBots.length || (!!query && !filteredBots.length)) && (
              <div className="state-card" role="status">
                <Icon name="message-square" />
                <div><strong>{bots.length ? t('rendererNext.noMatchingAssistants', '没有匹配的助手') : t('rendererNext.noAssistants', '还没有助手')}</strong>
                  <p>{bots.length ? t('rendererNext.changeSearch', '换一个搜索词。') : t('rendererNext.noAssistantsForAccount', '当前账户没有可显示的助手。')}</p></div>
              </div>
            )}
            {botsState === 'ready' && visibleBots.map((bot) => (
              <button
                key={bot.agent_id}
                onContextMenu={event => botMenu(event, bot)}
                {...pins.handle(bot.agent_id)}
                type="button"
                className={`assistant-item${selectedAssistant === bot.agent_id ? ' is-selected' : ''}`}
                data-assistant-shell-id={bot.agent_id}
                aria-current={selectedAssistant === bot.agent_id ? 'page' : undefined}
                aria-label={compactSidebar ? [bot.name, !bot.enabled && t('rendererNext.connections.disabled')].filter(Boolean).join(' · ') : undefined}
                title={!compactSidebar ? (bot.description || bot.name) + ' · ' + t('chat.conv_pin_title') + ' (Alt+↑)' : undefined}
                data-ui-tooltip={compactSidebar ? '' : undefined}
                onClick={event => {
                  openAssistant(bot.agent_id);
                  if (desktopDirectory && event.detail > 0) workspace.current?.focus({ preventScroll: true });
                }}
              >
                <Avatar identity={bot} size={28} catalogLoaded={catalogLoaded} />
                <span className="assistant-copy">
                  <span className="assistant-title">
                    <span className="assistant-name">{bot.name}</span>
                    {educationAssistantIds.includes(bot.agent_id) && <span className="assistant-plugin-source">
                      <Badge label={t('eduseed.lifecycle.pluginBadge', '教育插件')}
                        attrs={{ 'data-eduseed-assistant-badge': '', title: 'EduSeed' }} />
                    </span>}
                  </span>
                  {!bot.enabled && <span className="assistant-availability">{t('rendererNext.connections.disabled', '已停用')}</span>}
                </span>
                {selectedAssistant === bot.agent_id && <Icon name="chevron-right" />}
              </button>
            ))}
          </div>
          {compactSidebar && hiddenBots.length > 0 && <button type="button" className="hidden-bots-expand"
            aria-label={t('home.hiddenAssistants', '收起的助手')} title={t('home.hiddenAssistants', '收起的助手')}
            onClick={() => setSidebarCollapsed(false)}>···</button>}
          {matchingHiddenBots.length > 0 && <details className="hidden-bot-list" open={query.trim() ? true : undefined} key={query.trim() ? 'search' : 'browse'}>
            {!query.trim() && <summary><span>{t('home.hiddenAssistants', '收起的助手')}</span>
              <span>{hiddenBots.length} <Icon name="chevron-right" /></span></summary>}
            <div className="hidden-bot-rows">
              {matchingHiddenBots.map(bot => <button key={bot.agent_id} type="button"
                className="assistant-item hidden-assistant-row" aria-current={selectedAssistant === bot.agent_id ? 'page' : undefined}
                onClick={() => openAssistant(bot.agent_id)}
                onContextMenu={event => directoryMenu.open(event, [
                  { label: t('chat.conv_pin_title', '放在顶部'), run: () => { void setShelfHidden(bot.agent_id, false).then(ok => { if (ok) pins.move(bot.agent_id, true); }); } },
                  { label: t('home.restoreAssistant', '放回列表'), run: () => void setShelfHidden(bot.agent_id, false) },
                  { label: t('home.assistantSettings', '助手设置'), run: () => { openAssistant(bot.agent_id); setDetailTab('abilities'); setThreadPanel('tasks'); } },
                ])}>
                <Avatar identity={bot} size={28} catalogLoaded={catalogLoaded} />
                <span className="assistant-copy"><span className="assistant-name">{bot.name}</span></span>
              </button>)}
            </div>
          </details>}
          {pins.drag && pins.ids.includes(pins.drag) && <div className="bot-drop-caption">{t('chat.conv_unpin_title')}</div>}
          </div>
        </div>
        {view !== 'task' && selectedBot && <div className="bot-back-action">
          <SharedButton icon="chevron-left" iconOnly={compactSidebar} role="ghost" label={t('rendererNext.backToTask')} title={false}
            attrs={{ 'data-bot-back-thread': '', 'data-ui-tooltip': compactSidebar }} onClick={() => openModule('task')} />
        </div>}
        <BotAccountMenu t={t} view={view} onSelect={openAccountDestination} />
        <PaneResize pane="directory" label={t('rendererNext.sidebar.resize')} onResize={setSidebarWidth} />
      </aside>

      {directoryMenu.popup}
      <main className="workspace" data-bot-module={view} ref={workspace} aria-label={currentLabel} tabIndex={-1}>
        {view !== 'task' && <div className="bot-mobile-directory-back">
          <SharedButton icon="chevron-left" label={t('rendererNext.assistants')} role="ghost" onClick={showAssistantDirectory} />
          {selectedBot && <SharedButton label={t('rendererNext.backToTask')} role="ghost" onClick={() => openModule('task')} />}
        </div>}
        {view !== 'task' && view !== 'settings' && view !== 'eduseed' && view !== 'home'
          && !BOT_MODULES.some(item => item.module === view) && <div className="placeholder">
            <Icon name={currentRail?.icon ?? 'message-square'} />
            <h2>{currentLabel}</h2>
            <p>{t('rendererNext.unwired')}</p>
            <SharedButton role="ghost" label={t('rendererNext.backToTask')} onClick={() => openModule('task')} />
          </div>}
        {view === 'home' && <CogSeedHome t={t} onTasks={() => openModule('run-center')} onStart={text => {
          openMainBot();
          setDraftSeed({ text, version: Date.now() });
        }} />}
        {view === 'eduseed' && (
          <EduSeedBot t={t} accountGeneration={accountGeneration} targetId={detailDestination}
            onManagePlugin={() => openModule('connections', EDUSEED_PACKAGE)} onRemoved={onEducationRemoved} />
        )}
        <BotSettings t={t} lang={lang} onNavigate={openModule} onBack={closeSettings}
          visible={view === 'settings' || BOT_MODULES.some(item => item.module === view)}
          area={view === 'settings' ? undefined : view}
          areas={BOT_MODULES.map(item => ({ value: item.module, label: labelFor(item) }))}
          tab={settingsFocus?.tab} onTabChange={tab => {
            if (view === 'settings') setSettingsFocus({ tab });
            else openModule('settings', undefined, { tab });
          }} initialSkillId={settingsFocus?.skillId}>
          <Suspense fallback={<div className="renderer-module-loading" role="status">{t('common.loading', '加载中…')}</div>}>
            {view === 'connections' ? (
              <ConnectionsCatalog t={t} lang={lang} accountGeneration={accountGeneration} agents={actors} agentsState={actorsState}
                catalogLoaded={catalogLoaded} onRefreshAgents={loadActors}
                availableAgentIds={new Set(bots.map(bot => bot.agent_id))} onOpenAssistant={openAssistant}
                key={detailDestination ?? catalogTab ?? 'connections'} initialTab={catalogTab} initialPackage={detailDestination}
                onOpenEducation={openEducation} onEducationSignIn={onEducationSignIn}
                onOpenSecurity={skillId => openModule('settings', undefined, { tab: 'security', skillId })} />
            ) : view === 'contacts' ? (
              <ContactsPage t={t} accountGeneration={accountGeneration} />
            ) : view === 'run-center' ? (
              <RunCenter
                t={t}
                accountGeneration={accountGeneration}
                initialTaskId={detailDestination}
                agents={actors}
                onOpenConversation={({ agentId, spaceId }) => {
                  const target = (agentId && bots.find(bot => bot.agent_id === agentId)) ?? bots[0];
                  if (!target) {
                    setView('task');
                    return;
                  }
                  if (spaceId) {
                    void listBotWorkspaces(target.agent_id).then(
                      scope => openAssistant(target.agent_id, { spaceId, spaces: scope }),
                      () => openAssistant(target.agent_id),
                    );
                  } else {
                    openAssistant(target.agent_id);
                  }
                }}
              />
            ) : view === 'workspace' ? (
              <WorkspaceSpaces t={t} lang={lang} accountGeneration={accountGeneration} onStartTask={startWorkspaceTask}
                onOpenTask={taskId => openModule('run-center', taskId)} onChanged={() => {
                void loadSpaces();
                if (selectedId) void loadAssistantSpaces(selectedId).catch(() => {});
                setTeamRevision(value => value + 1);
              }} />
            ) : view === 'recall' ? (
              <RecallKstar t={t} accountGeneration={accountGeneration} destination={cognitionDestination} />
            ) : null}
            {knowledgeBaseVisited && <KnowledgeBasePage t={t} accountGeneration={accountGeneration} accountKey={String(accountKey)} visible={view === 'kb'}
              education={Boolean(selectedId && educationAssistantIds.includes(selectedId))}
              send={setLibraryJob} />}
          </Suspense>
        </BotSettings>
        {view === 'kb' && libraryJob && <BotDestination t={t} job={libraryJob} currentBot={selectedId ?? undefined} currentSpace={targetSpaceId} bots={bots} generation={accountGeneration}
          close={() => setLibraryJob(undefined)} created={bot => showCreatedBot(bot, false)}
          deliver={(job, spaces) => {
            setLibraryJob(undefined);
            setDelivery(job);
            openAssistant(job.botId, { spaceId: job.space, spaces });
          }} />}
        <MainBot key={`${mainTarget ?? 'main-primary'}:${mainHome}`} details={mainDetailsOpen} onDetails={setMainDetails} manage={manageAbilities} home={mainHome} revision={mainRevision} target={mainTarget} draftSeed={draftSeed} visible={view === 'task' && !selectedBot} t={t} spaces={spaces}
          generation={accountGeneration} onBack={showAssistantDirectory} actors={actorsById} catalogLoaded={catalogLoaded}
          onOpenAssistant={openAssistantFromMainBot}
          onOpenCognition={destination => { openModule('recall'); setCognitionDestination(destination); }} />
        {convertGroup && <ConvertToGroupDialog t={t} sourceCid={convertGroup.sourceCid}
          sourceTitle={convertGroup.sourceTitle} owner={convertGroup.owner} bots={bots}
          onClose={() => setConvertGroup(undefined)}
          onCreated={cid => {
            setConvertGroup(undefined);
            setGroupRevision(value => value + 1);
            setMainDetails(false);
            openMainBot(false, cid);
          }} />}
        <section className="thread-view" hidden={view !== 'task' || !selectedBot} aria-label={t('rendererNext.timeline', '助手时间线')}>
          <div className="thread-toolbar">
            {selectedBot && <button type="button" className="text-button thread-directory-back" data-thread-directory-back
              onClick={showAssistantDirectory}><Icon name="chevron-left" />{t('rendererNext.assistants', '助手')}</button>}
            <header className="thread-header">
              <div className="thread-identity">
                {selectedBot && <Avatar identity={selectedBot} size={24} catalogLoaded={catalogLoaded} />}
                <div>
                  <h2 ref={threadHeading} tabIndex={-1} id="assistant-thread-title">{selectedBot ? selectedBot.name : t('rendererNext.selectAssistant', '选择助手')}</h2>
                </div>
                {selectedBot && <button type="button" className="bot-title-toggle" data-thread-panel-toggle="tasks"
                  aria-expanded={Boolean(threadPanel)} aria-controls="assistant-thread-panel"
                  aria-label={detailsOpen ? t('rendererNext.detail.collapse') : t('rendererNext.detail.tabsLabel')}
                  onClick={event => toggleAssistantDetails(event.currentTarget)}>
                  <Icon name="chevron-right" />
                </button>}
              </div>
              {selectedBot && <div className="thread-panel-actions">
                {canCompose && primaryCid && !historyRecord && !educationAssistantIds.includes(selectedBot.agent_id)
                  && <SharedButton role="ghost" icon="users" label={t('groups.convert', 'Start a group from this chat')}
                    attrs={{ 'data-convert-group': '' }}
                    onClick={() => setConvertGroup({
                      owner: selectedBot, sourceCid: primaryCid,
                      sourceTitle: selectedBot.name,
                    })} />}
                {educationId === selectedBot.agent_id && <SharedButton role="ghost"
                  icon="book-open" label={t('eduseed.bot.workbench', '教育工作台')}
                  attrs={{ 'data-eduseed-workbench': '' }}
                  onClick={() => openEducation(selectedBot.agent_id)} />}
                {selectedSpace && canCompose && <div className="thread-team" aria-label={t('rendererNext.botWorkspace.currentMembers')}>
                  <div className="thread-team-portraits">
                    {spaceTeam.slice(0, 4).map(person => <span key={person.agentId} title={person.name}
                      data-team-avatar={person.agentId} className="thread-team-member">
                      <Avatar identity={actorsById.get(person.agentId) ?? { agent_id: person.agentId }}
                        size={28} catalogLoaded={catalogLoaded} />
                    </span>)}
                    {spaceTeam.length > 4 && <span className="thread-team-more">+{spaceTeam.length - 4}</span>}
                  </div>
                  <SharedButton iconOnly icon="plus" role="ghost" label={t('rendererNext.workspaces.manageCollaborators')}
                    attrs={{ 'data-thread-team-open': '', title: [t('rendererNext.workspaces.manageCollaborators'),
                      ...spaceTeam.map(person => person.name)].join(' · ') }}
                    onClick={() => setWorkspaceAction({ kind: 'team', assistant: selectedBot, space: selectedSpace })} />
                </div>}

              </div>}
            </header>
          </div>

          <div className="thread-columns" data-thread-panel-open={detailsOpen}>
            {detailsOpen && <PaneResize pane="details" label={t('sidebar.resize_title')} onResize={setDetailWidth} />}
            {view === 'task' && selectedBot && (
              <aside className="thread-inspector" hidden={!threadPanel} aria-labelledby="assistant-thread-panel-title" id="assistant-thread-panel"
                onKeyDown={event => {
                  if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing
                    && event.target instanceof Node && event.currentTarget.contains(event.target)) closeThreadPanel();
                }}>
                <header className="thread-inspector-header">
                  <h3 id="assistant-thread-panel-title" ref={threadPanelHeading} tabIndex={-1}>
                    {threadPanel === 'search' ? t('rendererNext.search', '搜索') : t('rendererNext.detail.tabsLabel', '助手详情')}
                  </h3>
                  <div className="thread-panel-actions">
                    {threadPanel === 'tasks' && <SharedButton iconOnly role="ghost" icon="search"
                      label={t('rendererNext.historySearch', '搜索历史')} attrs={{ 'data-thread-panel-toggle': 'search' }}
                      onClick={() => {
                        setThreadPanel('search');
                        requestAnimationFrame(() => document.getElementById('react-thread-search-input')?.focus());
                      }} />}
                    <SharedButton iconOnly role="ghost" icon={threadPanel === 'search' ? 'chevron-left' : 'x'}
                      label={threadPanel === 'search' ? t('rendererNext.detail.tabsLabel', '助手详情') : t('rendererNext.detail.collapse', '收起详情')}
                      attrs={{ 'data-thread-panel-close': '' }} onClick={() => {
                        if (threadPanel !== 'search') { closeThreadPanel(); return; }
                        setThreadPanel('tasks');
                        requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-thread-panel-toggle="search"]')?.focus());
                      }} />
                  </div>
                </header>
                <div hidden={threadPanel !== 'search'}>
                  <form id="react-thread-search-form" className="search-form" onSubmit={submitSearch} role="search">
                    <label htmlFor="react-thread-search-input" className="sr-only">
                      {t('rendererNext.search', '搜索')}
                    </label>
                    <div className="search-form-row">
                      <input
                        id="react-thread-search-input"
                        type="search"
                        value={searchQuery}
                        onChange={(event) => setSearchQuery(event.target.value)}
                        onCompositionStart={() => { composing.current = true; }}
                        onCompositionEnd={() => { composing.current = false; }}
                        onKeyDown={onSearchKeyDown}
                        placeholder={t('rendererNext.searchPlaceholder', '搜索该助手的历史消息…')}
                        aria-label={t('rendererNext.search', '搜索')}
                      />
                      <button type="submit" className="primary-button" disabled={searchState === 'loading'}>
                        {t('rendererNext.searchSubmit', '搜索')}
                      </button>
                      <button type="button" className="text-button" data-react-thread-search-clear
                        onClick={clearSearch} disabled={searchState === 'idle' && !searchQuery}>
                        {t('rendererNext.searchClear', '清除')}
                      </button>
                    </div>
                  </form>

                  {searchState === 'loading' && (
                    <div className="state-row" role="status">
                      <Icon name="loader" />{t('rendererNext.searching', '正在搜索…')}
                    </div>
                  )}
                  {searchState === 'error' && (
                    <div className="state-card search-error" role="alert">
                      <Icon name="x-circle" />
                      <div><strong>{t('rendererNext.searchFailed', '搜索失败')}</strong><p>{searchError}</p></div>
                      <button type="button" className="text-button" onClick={() => void runSearch(submittedQuery || searchQuery)}>
                        {t('rendererNext.retry', '重试')}
                      </button>
                    </div>
                  )}
                  {searchState === 'ready' && (
                    <section className="search-results" aria-label={t('rendererNext.search', '搜索')}>
                      <div className="section-heading">
                        <span>{t('rendererNext.searchTotal', '共 {count} 条', { count: searchTotal })}</span>
                        {submittedQuery && <span className="submitted-query">“{submittedQuery}”</span>}
                      </div>
                      {!searchResults.length && (
                        <div className="state-card" role="status">
                          <Icon name="search" />
                          <div><strong>{t('rendererNext.searchNoResults', '没有匹配结果')}</strong></div>
                        </div>
                      )}
                      {searchResults.map((result, index) => {
                        const cid = typeof result.cid === 'string' ? result.cid : undefined;
                        const messageId = typeof result.msg_id === 'string' ? result.msg_id : undefined;
                        const spaceId = typeof result.space_id === 'string' ? result.space_id : undefined;
                        const spaceName = typeof result.space_name === 'string' ? result.space_name : spaceId;
                        const source = typeof result.conv_title === 'string' ? result.conv_title : cid;
                        return (
                          <article key={`${cid ?? result.kind}-${messageId ?? index}`} className="search-result"
                            data-react-thread-search-result data-search-kind={result.kind}
                            data-search-conversation-id={cid} data-search-message-id={messageId}
                            data-search-space-id={spaceId}>
                            <div className="message-meta">
                              <span className="message-role">{source || searchKindLabel(result.kind)}</span>
                              <span className="message-origin">{spaceName
                                ? t('rendererNext.spaceOrigin', `空间 ${spaceName}`, { id: spaceName })
                                : t('rendererNext.defaultSpace', '默认空间')}</span>
                            </div>
                            <p className="message-body">{result.snippet}</p>
                          </article>
                        );
                      })}
                    </section>
                  )}

                </div>
                <div hidden={threadPanel !== 'tasks'}>
                  <div className="ability-profile">
                    <Avatar identity={selectedBot} size={38} catalogLoaded={catalogLoaded} />
                    <strong>{selectedBot.name}</strong>
                  </div>
                  {selectedBot.description && <p className="thread-subtitle">{selectedBot.description}</p>}
                <BotConversationDetails abilities={threadPanel === 'tasks' && <BotAbilities key={selectedBot.agent_id} id={selectedBot.agent_id} t={t}
                  readOnly={!canCompose || educationAssistantIds.includes(selectedBot.agent_id)} manage={manageAbilities} />} readOnly={!canCompose} key={JSON.stringify([selectedBot.agent_id, spaceValue])} assistantName={selectedBot.name}
                  assistantId={selectedBot.agent_id} spaceId={hasNamedScope ? spaceValue : spaceValue === 'default' ? null : undefined}
                  keepReadPanel={threadPanel === 'tasks' || (detailTab === 'history' && !!historyRecord)}
                  t={t} accountGeneration={accountGeneration} onOpenHistory={openHistory} active={detailTab} onTabChange={setDetailTab}
                  routines={threadPanel === 'tasks' && <AutoTasksPage assistant={selectedBot} t={t} accountGeneration={accountGeneration}
                    executionReceipts={routineExecutionReceipts}
                    onExecutionReceipt={(key, receipt) => setRoutineExecutionReceipts(current => new Map(current).set(key, receipt))} />}>
                <section className="task-section" aria-label={t('rendererNext.tasks', '相关任务')}>
                  {tasksState === 'loading' && (
                    <div className="state-row" role="status">
                      <Icon name="loader" />{t('rendererNext.tasksLoading', '正在读取任务…')}
                    </div>
                  )}
                  {tasksState === 'error' && (
                    <div className="state-card" role="alert">
                      <Icon name="x-circle" />
                      <div><strong>{t('rendererNext.tasksFailed', '读取任务失败')}</strong><p>{tasksError}</p></div>
                      <button type="button" className="text-button" onClick={() => void loadTasks(selectedBot.agent_id, filter)}>
                        {t('rendererNext.retry', '重试')}
                      </button>
                    </div>
                  )}
                  {tasksState === 'ready' && !tasks.length && (
                    <p className="section-empty">{t('rendererNext.taskNone', '没有相关任务')}</p>
                  )}
                  {tasksState === 'ready' && currentTask && <>
                    {renderTaskCard(currentTask)}
                    {importantTasks.map(renderTaskCard)}
                    {historicalTasks.length > 0 && <section className="task-history" data-thread-task-history>
                      <h4>{t('personal_bot.task_history')}<span>{historicalTasks.length}</span></h4>
                      <div className="task-history-list">{historicalTasks.map(renderTaskCard)}</div>
                    </section>}
                  </>}
                </section>
                </BotConversationDetails>
                {canRecycleSelected && <div className="thread-inspector-delete">
                  <AssistantDelete key={selectedBot.agent_id} assistant={selectedBot} t={t}
                    accountGeneration={accountGeneration} onRemoved={onAssistantRemoved} />
                </div>}
                </div>
              </aside>
            )}

            <div className={threadDragOver ? 'thread-conversation is-drag-over' : 'thread-conversation'}
              data-thread-drop-active={threadDragOver || undefined}
              onDragOver={(event) => {
                if (event.defaultPrevented) {
                  if (threadDragOver) setThreadDragOver(false);
                  return;
                }
                if (!hasDroppedFiles(event.dataTransfer) || !libraryTarget.current?.canAcceptDrop?.()) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
                if (!threadDragOver) setThreadDragOver(true);
              }}
              onDragLeave={(event) => {
                if (leftDropBoundary(event.currentTarget, event.relatedTarget)) setThreadDragOver(false);
              }}
              onDrop={(event) => {
                if (event.defaultPrevented) {
                  if (threadDragOver) setThreadDragOver(false);
                  return;
                }
                if (!hasDroppedFiles(event.dataTransfer) || !libraryTarget.current?.canAcceptDrop?.()) return;
                event.preventDefault();
                setThreadDragOver(false);
                const files = readDroppedFiles(event.dataTransfer);
                if (files.length) void libraryTarget.current.dropFiles?.(files);
              }}>              {historyRecord && <div className="task-card-head thread-history-source" data-thread-history-source={historyRecord.conversation_id}>
                <strong>{historyRecord.title || t('chat.untitled')}</strong>
                <BotDetailAction label={t('rendererNext.detail.returnTimeline')} attrs={{ 'data-thread-history-close': '' }} onClick={closeHistory} />
              </div>}
              {selection.dialog}
              <div className="thread-history" onContextMenu={selection.open} ref={history} onScroll={rememberPosition} tabIndex={0} aria-label={t('rendererNext.timeline', '助手时间线')}>
                {!selectedBot && (
                  <div className="empty-thread">
                    <Icon name="message-square" />
                    <p>{t('rendererNext.nav.pickAssistant', '从列表选择一位助手。')}</p>
                  </div>
                )}

                {selectedBot && timeline.status === 'loading' && (
                  <div className="state-row thread-loading" role="status">
                    <Icon name="loader" />{t('rendererNext.loadingTimeline', '正在读取时间线…', { name: selectedBot.name })}
                  </div>
                )}
                {selectedBot && timeline.status === 'error' && (
                  <div className="state-card thread-error" role="alert">
                    <Icon name="x-circle" />
                    <div><strong>{t('rendererNext.timelineLoadFailed', '读取时间线失败')}</strong><p>{timeline.error}</p></div>
                    <BotDetailAction label={t('rendererNext.retry', '重试')} onClick={resetTimeline} />
                  </div>
                )}
                {selectedBot && timeline.status === 'ready' && !visibleItems.length && (
                  selectedBot.enabled && canCompose && !historyRecord && !timeline.items.length && !timeline.nextCursor
                    ? <div className="empty-thread bot-welcome" data-bot-welcome>
                    <Avatar identity={selectedBot} size={64} catalogLoaded={catalogLoaded} />
                    <h3>{t('rendererNext.session.welcome')}</h3>
                    <p>{selectedBot.description || selectedBot.name}</p>
                    <div className="bot-starters">
                      {Object.entries({ summary: 'file-text', plan: 'clipboard-list', review: 'check-circle' }).map(([key, icon]) =>
                        <SharedButton key={key} role="secondary" icon={icon} label={t(`rendererNext.session.${key}`)}
                        attrs={{ 'data-bot-starter': key, title: t(`rendererNext.session.${key}Prompt`) }}
                        onClick={() => libraryTarget.current?.append(t(`rendererNext.session.${key}Prompt`))} />)}
                    </div>
                  </div> :
                  <div className="empty-thread">
                    <Icon name="message-square" />
                    <h3>{t('rendererNext.noMessages', '还没有可读消息')}</h3>
                  </div>
                )}

                {selectedBot && timeline.status === 'ready' && (timeline.nextCursor || timeline.paging === 'error') && (
                  <div className="thread-pagination">
                    {timeline.paging === 'error' && <span role="alert">{t('rendererNext.paginationFailed', '加载更早消息失败')}</span>}
                    <BotDetailAction label={timeline.paging === 'loading' ? t('rendererNext.loadingMore', '加载中…')
                      : timeline.paging === 'error' ? t('rendererNext.retry', '重试') : t('rendererNext.loadEarlier', '加载更早消息')}
                      loading={timeline.paging === 'loading'} disabled={timeline.paging === 'loading'}
                      attrs={{ 'data-thread-load-more': '' }} onClick={() => {
                        if (document.activeElement?.matches('[data-thread-load-more]')) history.current?.focus({ preventScroll: true });
                        loadEarlier();
                      }} />
                    {timeline.paging === 'error' && <BotDetailAction label={t('rendererNext.timelineReload', '重新读取时间线')}
                      onClick={resetTimeline} />}
                  </div>
                )}
                {selectedBot && timeline.status === 'ready' && visibleItems.map((item, index) => {
                  const origin = item.origin;
                  const unavailable = item.kind === 'unavailable';
                  const message = item.kind === 'message' ? item.message : {};
                  const role = messageRole(message);
                  const actor = !unavailable && role === 'assistant' && typeof message.from === 'string'
                    ? actorsById.get(message.from) : undefined;
                  const roleLabel = role === 'user' ? t('personal_bot.thread_you', '你')
                    : role === 'system' ? t('rendererNext.roleSystem', '系统')
                      : t('rendererNext.roleAssistant', '助手');
                  const runId = typeof message.run_id === 'string' ? message.run_id : '';
                  const runKey = executionKey(origin.conversationId, runId);
                  const live = executionRuns.get(runKey);
                  const task = taskByRun.get(runKey);
                  const anchor = live?.sourceMessageId || task?.sourceMessageId
                    || (!timeline.nextCursor ? executionAnchors.sources.get(runKey) : undefined);
                  const phase = executionPhase(task, live);
                  const reply = executionAnchors.replies.get(runKey);
                  // Invite prompts are host notices, not worker turns. A
                  // terminal invite notice (cancelled / invalid / unavailable)
                  // must not keep a phantom running footer, and once the user
                  // sent a newer message the old prompt footer is stale. The
                  // prompt while still awaiting confirmation keeps its Stop
                  // action because no later user message exists yet.
                  const noticeId = messageId(item);
                  const inviteNotice = role === 'assistant' && noticeId.startsWith('notice_');
                  const inviteNoticeText = inviteNotice ? threadMessageText(message).trim() : '';
                  const inviteTerminal = inviteNotice && INVITE_TERMINAL_TEXT_KEYS.some(key => inviteNoticeText === t(key).trim());
                  const laterUser = inviteNotice && visibleItems.slice(index + 1).some(next =>
                    next.kind === 'message' && next.origin.conversationId === origin.conversationId
                    && messageRole(next.message) === 'user');
                  const showExecution = (reply ? role === 'assistant' && reply === messageId(item)
                    : role === 'user' && anchor === messageId(item)) && !(inviteTerminal || laterUser);
                  // A turn-end event can arrive before the durable assistant
                  // message. Keep the live footer visible in that short
                  // handoff so users see the finishing state instead of a
                  // disappearing run.
                  const showSettlingExecution = phase === 'completed' && !reply && live?.phase === 'completed';
                  const displayPhase = showSettlingExecution ? 'running' : phase;
                  const snapshot = anchor ? executionAnchors.sourceParticipants.get(executionKey(origin.conversationId, anchor)) : undefined;
                  const form = inlineForms.get(executionKey(origin.conversationId, messageId(item)));
                  const formMessage = message.form as { submitted?: boolean } | undefined;
                  const attachments = messageFileNames(message.attachments);
                  const outputRows = item.kind === 'message' && role === 'assistant' ? item.outputs : undefined;
                  const outputs = outputRows?.length ? [] : messageFileNames(message.produced);
                  // Historical failure bubbles predate the explicit uncertainty label.
                  const uncertain = role === 'assistant' && (message.failure_code === 'p3394_execution_uncertain'
                    || task?.status === 'awaiting_reconciliation' && message.from === selectedBot.agent_id
                      && message.failure_code === 'model_stream_error');
                  const raw = uncertain ? t('personal_bot.delegation.awaiting_reconciliation') : threadMessageText(message);
                  const studyTask = role === 'user' && attachments.length && raw.includes('"study-')
                    ? studyTaskForPrompt(raw, t) : undefined;
                  const text = studyTask ? t('libraryBot.'+studyTask) : role === 'user' && raw
                    ? userDisplayText(raw) || t('chat.form.submitted_no_time', '已提交')
                    : raw;
                  const study = role === "assistant" && !unavailable ? parseStudy(raw) : null;
                  const inputs = study && anchor ? studyInputs.get(executionKey(origin.conversationId, anchor)) : undefined;
                  const studyFiles = inputs?.files.map(file => (file.spaceId
                    ? spaces.find(space => space.space_id === file.spaceId)?.name ?? file.spaceId
                    : t('libraryBot.personal')) + ' / ' + file.path)
                    ?? (anchor ? executionAnchors.sourceFiles.get(executionKey(origin.conversationId, anchor)) : undefined);
                  const groupStart = startsMessageGroup(item, visibleItems[index - 1]);
                  const date = item.timestamp ? new Date(item.timestamp) : null;
                  const source = originLabel(item);
                  const showSource = Boolean(origin.spaceId || origin.projectId || origin.spaceScope === 'legacy-unscoped');
                  const speaker = unavailable ? t('rendererNext.unavailableMessage', '不可用消息') : actor?.name || roleLabel;
                  const showSpeaker = unavailable || role === 'system' || (actor && actor.agent_id !== selectedBot.agent_id);
                  const body = text || (formMessage
                    ? formMessage.submitted ? t('chat.form.submitted_no_time', '已提交')
                      : form ? '' : t('chat.form.title', '请确认参数')
                    : outputRows?.length || outputs.length || attachments.length ? '' : t('rendererNext.emptyMessage', '（空消息）'));
                  const handbackNote = !unavailable && message.handback_note && typeof message.handback_note === 'object'
                    ? message.handback_note as { target_cid?: string; reason?: string }
                    : undefined;
                  const handoffCid = !unavailable && typeof message.main_bot_handoff_cid === 'string'
                    ? message.main_bot_handoff_cid
                    : handbackNote?.target_cid;
                  const forwardedFrom = !unavailable && message.forwarded_from && typeof message.forwarded_from === 'object'
                    ? message.forwarded_from as {
                      actor_id?: string;
                      actor_name?: string;
                      conversation_id?: string;
                      message_id?: string;
                      files?: string[];
                    }
                    : undefined;

                  if (handoffCid && (handbackNote || (!outputRows?.length && !outputs.length && !form))) {
                    return (
                      <article
                        key={item.key}
                        className="thread-message hob-handback-article"
                        data-thread-message-id={messageId(item)}
                        data-thread-item-key={item.key}
                        data-source-id={origin.sourceId}
                        data-conversation-id={origin.conversationId}
                        data-space-id={origin.spaceId ?? ''}
                        data-space-scope={origin.spaceScope}
                        data-project-id={origin.projectId ?? ''}
                        data-message-kind={item.kind}
                        data-message-role="system"
                      >
                        <HandbackNoteLine
                          reason={handbackNote?.reason}
                          fallbackText={text}
                          t={t}
                          onOpenMainBot={() => openMainBot(false, handoffCid)}
                        />
                      </article>
                    );
                  }

                  if (forwardedFrom?.actor_id) {
                    const senderActor = actorsById.get(forwardedFrom.actor_id);
                    const senderName = senderActor?.name || forwardedFrom.actor_name || forwardedFrom.actor_id;
                    return (
                      <article
                        key={item.key}
                        className="thread-message hob-forwarded-article"
                        data-thread-message-id={messageId(item)}
                        data-thread-item-key={item.key}
                        data-source-id={origin.sourceId}
                        data-conversation-id={origin.conversationId}
                        data-space-id={origin.spaceId ?? ''}
                        data-space-scope={origin.spaceScope}
                        data-project-id={origin.projectId ?? ''}
                        data-message-kind={item.kind}
                        data-message-role="user"
                      >
                        <ForwardedBriefCard
                          senderId={forwardedFrom.actor_id}
                          senderName={senderName}
                          senderActor={senderActor}
                          text={body}
                          files={forwardedFrom.files}
                          catalogLoaded={catalogLoaded}
                          t={t}
                          onJump={forwardedFrom.conversation_id
                            ? () => openMainBot(false, forwardedFrom.conversation_id)
                            : undefined}
                        />
                      </article>
                    );
                  }

                  return (
                    <article
                      key={item.key}
                      className={`thread-message${unavailable ? ' is-unavailable' : ''}`}
                      data-thread-message-id={messageId(item)}
                      data-thread-item-key={item.key}
                      data-source-id={origin.sourceId}
                      data-conversation-id={origin.conversationId}
                      data-space-id={origin.spaceId ?? ''}
                      data-space-scope={origin.spaceScope}
                      data-project-id={origin.projectId ?? ''}
                      data-message-kind={item.kind}
                      data-message-role={role}
                      title={date ? `${speaker} · ${source} · ${date.toLocaleString(lang)}` : undefined}
                    >
                      <div className={groupStart && (date || showSource) ? 'message-meta thread-group' : 'message-meta thread-group sr-only'}>
                        {!showSpeaker && <span className="message-role sr-only">{speaker}</span>}
                        {date && <time dateTime={item.timestamp ?? undefined}>{messageTime(date)}</time>}
                        <span className={showSource ? 'message-origin' : 'message-origin sr-only'}>{source}</span>
                      </div>
                      {actor && <Avatar identity={actor} size={30} catalogLoaded={catalogLoaded} />}
                      {showSpeaker && <span className="message-role">{speaker}
                        {actor && <span className="collaboration-kind" data-external={externalIdentity(actor)}>
                          {t(externalIdentity(actor) ? 'rendererNext.collab.external' : 'rendererNext.collab.internal')}
                        </span>}
                      </span>}
                      {unavailable
                        ? <p className="message-body">{t('rendererNext.originalUnavailable', '原始消息不可用。来源：')}<code>{origin.sourceId}</code></p>
                        : role === 'assistant'
                          ? study ? <StudyCard t={t} data={study} spaceId={origin.spaceId} accountKey={String(accountKey)}
                            files={studyFiles}
                            regenerate={inputs && canCompose && inputs.botId === selectedId && inputs.space === targetSpaceId
                              && inputs.account === accountGeneration.current && inputs.action === 'quiz'
                              ? () => setDelivery({...inputs}) : undefined}
                            identity={JSON.stringify([origin.conversationId,messageId(item)])}/> : <FoldHandoff text={body} enabled={origin.conversationId.startsWith('pbot-dg-') && message.from === selectedBot.agent_id}>
                            <BotMessageCognition readOnly={!canCompose} message={message} conversationId={origin.conversationId}
                            text={isProjectionSidecar(message) ? '' : body}
                            summaryRequest={runId && reply === messageId(item) && !message.form && !message.error
                              && (!phase || phase === 'completed') ? executionAnchors.requests.get(runKey) : undefined}
                            outputs={outputRows?.length ? { rows: outputRows, origin, account: accountGeneration,
                              request: executionAnchors.outputRequests.get(item.key) } : undefined}
                            t={t} account={accountGeneration} onOpen={destination => {
                              openModule('recall');
                              setCognitionDestination(destination);
                            }} /></FoldHandoff>
                          : body && <p className="message-body">{body}</p>}
                      {canCompose && role === 'assistant' && actor && !unavailable && !formMessage && origin.conversationId === primaryCid &&
                        <ReviewCreation draft={message.creation_draft} t={t} onReview={draft => reviewCreation(draft, selectedBot)} />}
                      {canCompose && role === 'assistant' && !formMessage && !unavailable && text && actor && origin.conversationId === primaryCid &&
                        <SharedButton label={t('groups.reply')} role="ghost" size="sm" attrs={{ 'data-quote-message': messageId(item) }}
                          onClick={() => {
                            setQuote({ source_cid: origin.conversationId, source_msg_id: messageId(item), text: text.slice(0, 36) });
                            document.querySelector<HTMLTextAreaElement>('[data-composer-input]')?.focus();
                          }} />}
                      {attachments.length > 0 && <div className="message-meta" data-thread-attachments>
                        {t('composer.attachments')} <bdi>{attachments.join(' · ')}</bdi>
                      </div>}
                      {outputs.length > 0 && <div className="message-meta" data-thread-outputs>
                        {t('rendererNext.detail.artifacts')} <bdi>{outputs.join(' · ')}</bdi>
                      </div>}
                      {canCompose && form && <TaskForm key={form.id} task={form} assistantId={selectedBot.agent_id} t={t} inline onLayoutChange={followTimelineContent}
                        accountGeneration={accountGeneration} onAccepted={() => refreshAfterComposer(origin.conversationId)}
                        onCancel={async () => {
                          const account = accountGeneration.current;
                          await actOnRunCenterTask(form.id, 'abort');
                          if (accountGeneration.current === account) refreshAfterComposer(origin.conversationId);
                        }} />}
                      {displayPhase && displayPhase !== 'completed' && runId && showExecution &&
                        <ThreadExecution readOnly={!canCompose} key={runKey} cid={origin.conversationId} runId={runId} phase={displayPhase} live={live} task={task} hasReply={Boolean(reply)}
                          participantIds={[selectedBot.agent_id, ...actorIds(snapshot?.mention_agent_ids)]}
                          externalIds={actorIds(snapshot?.external_agent_ids)} settledTurns={executionAnchors.settledTurns.get(runKey)}
                          actors={actorsById} catalogLoaded={catalogLoaded} t={t} accountGeneration={accountGeneration}
                          onReadTask={id => openModule('run-center', id)} onRefresh={refreshAfterComposer}
                          onRetry={phase === 'failed' && canCompose && !uncertain
                            && ((role === 'assistant' && Boolean(message.failure_kind || message.failure_code) && Boolean(messageId(item))) || Boolean(task?.id))
                            ? async () => {
                                const account = accountGeneration.current;
                                const failedMsgId = role === 'assistant' && Boolean(message.failure_kind || message.failure_code)
                                  ? messageId(item) : '';
                                if (failedMsgId) {
                                  const activity = beginExecution(origin.conversationId);
                                  let streamError = '';
                                  let disconnected = false;
                                  let refreshedOnStart = false;
                                  let handle: { promise: Promise<void>; cancel(): void } | undefined;
                                  handle = streamChannel<Record<string, unknown>>('conversations.sendStream', {
                                    cid: origin.conversationId,
                                    content: t('rendererNext.retry', '重试'),
                                    retry_message_id: failedMsgId,
                                    retry_request_id: `req-chat-retry-${crypto.randomUUID()}`,
                                  }, event => {
                                    if (accountGeneration.current !== account) {
                                      handle?.cancel();
                                      return;
                                    }
                                    if (event?.type === 'error') {
                                      disconnected = true;
                                      streamError = typeof event.text === 'string' && event.text ? event.text : 'retry failed';
                                      return;
                                    }
                                    activity.event(event);
                                    const wrapped = event?.type === 'event' && event.event && typeof event.event === 'object'
                                      ? event.event as Record<string, unknown> : null;
                                    const groupFrame = wrapped?.stream === 'group' && wrapped.data && typeof wrapped.data === 'object'
                                      ? wrapped.data as Record<string, unknown>
                                      : (event?.stream === 'group' ? event : null);
                                    if (!refreshedOnStart && (event?.type === 'accepted'
                                      || groupFrame?.type === 'message' || groupFrame?.type === 'process')) {
                                      refreshedOnStart = true;
                                      refreshAfterComposer(origin.conversationId);
                                    }
                                  });
                                  try {
                                    await handle.promise;
                                  } catch (err) {
                                    disconnected = true;
                                    if (!streamError) streamError = err instanceof Error ? err.message : String(err);
                                  } finally {
                                    activity.end(disconnected);
                                  }
                                  if (accountGeneration.current !== account) return;
                                  if (streamError) throw new Error(streamError);
                                  if (!refreshedOnStart) refreshAfterComposer(origin.conversationId);
                                  return;
                                }
                                if (task?.id) {
                                  await actOnRunCenterTask(task.id, 'retry');
                                  if (accountGeneration.current === account) refreshAfterComposer(origin.conversationId);
                                }
                              }
                            : undefined} />}
                    </article>
                  );
                })}

                {selectedBot && timeline.status === 'ready' && canCompose && !narrowDirectory &&
                  <TranscriptGlossaryConfirmations key={JSON.stringify([selectedId, filter, sourceId])}
                    cids={confirmationCids} t={t} accountGeneration={accountGeneration} onAccepted={refreshAfterComposer} />}
                {selectedBot && timeline.status === 'ready' && canCompose && !narrowDirectory &&
                  <ConnectorInstallConfirmation key={JSON.stringify(['install', selectedId, filter, sourceId])}
                    cids={confirmationCids} t={t} accountGeneration={accountGeneration} />}
                {selectedBot && timeline.status === 'ready' && canCompose && !narrowDirectory &&
                  <DeleteConfirmations key={JSON.stringify(['delete', selectedId, filter, sourceId])}
                    cids={confirmationCids} t={t} accountGeneration={accountGeneration} onAccepted={refreshAfterComposer} />}
              </div>
              <div className="thread-footer">
                {historyDraft && <details className="bot-history-draft" key={historyRecord?.conversation_id}>
                  <summary>{t('rendererNext.session.unsentDraft')}</summary>
                  <p>{historyDraft}</p>
                </details>}
                {(newMessages || timeline.refresh !== 'idle') && <div className="thread-latest">
                  {timeline.refresh === 'error'
                    ? <BotDetailAction label={t('rendererNext.timelineRetryRefresh', '消息更新失败，重试')} onClick={() => refreshTimeline()} />
                    : <BotDetailAction label={timeline.refresh === 'disconnected' ? t('rendererNext.timelineReloadLatest', '重新读取最新消息')
                      : t('rendererNext.timelineJumpLatest', '回到最新消息')} attrs={{ 'data-thread-jump-latest': '' }}
                      onClick={() => { jumpToLatest(); history.current?.focus({ preventScroll: true }); }} />}
                </div>}
                {selectedBot && !canCompose && !historyRecord && <div className="composer" aria-live="polite">
                  {selectedDirectory?.state === 'error' ? <SharedButton label={t('rendererNext.retry', '重试')}
                    onClick={() => void loadAssistantSpaces(selectedBot.agent_id).catch(() => {})} />
                    : canReadScope ? <>
                      <p className="plugin-install-error" role="alert" data-composer-unavailable>
                        {selectedDirectory.taskUnavailable ? t('rendererNext.workspaces.taskUnavailable', undefined, {
                          space: selectedSpace?.name ?? t('personal_bot.default_space'),
                        }) : t('personal_bot.binding_space_unavailable')}
                      </p>
                      <Field kind="select" id="react-composer-target-space" attrs={{ 'data-composer-target-space': '' }}
                        ariaLabel={t('sidebar.workspace')} value="" onChange={selectWorkspace}
                        options={[{ value: '', label: t('personal_bot.thread_welcome_pick_space') },
                          { value: 'default', label: t('personal_bot.default_space') },
                          ...assistantSpaces.map(space => ({ value: space.space_id, label: space.name }))]} />
                    </> : <span role="status">{t('rendererNext.spacesLoading', '正在读取空间列表…')}</span>}
                </div>}
                {selectedBot && hasWorkspace && <Composer onStudyAccepted={rememberStudy} delivery={delivery} consumed={() => setDelivery(undefined)} libraryTarget={libraryTarget} key={JSON.stringify([selectedBot.agent_id, targetSpaceId, branchCid])}
                  assistant={selectedBot} spaces={assistantSpaces} spaceId={targetSpaceId}
                  primaryCid={primaryCid} activeTurn={liveTurns.length === 1 ? liveTurns[0] : undefined}
                  branchCid={branchCid} quote={quote?.source_cid === primaryCid ? quote : undefined} clearQuote={() => setQuote(undefined)}
                  onConfigureModel={() => openModule('settings', undefined, { tab: 'configuration' })}
                  workspaceSelection={spaceValue} workspaceRevision={teamRevision} onSpaceChange={selectWorkspace} available={canCompose}
                  onAddSpace={selectedBot.enabled && !historyRecord
                    ? () => setWorkspaceAction({ kind: 'space', assistant: selectedBot })
                    : undefined}
                  onManageCollaborators={selectedSpace && canCompose
                    ? () => setWorkspaceAction({ kind: 'team', assistant: selectedBot, space: selectedSpace })
                    : undefined}
                  visible={view === 'task' && !narrowDirectory && canCompose}
                  collaborators={activeCollaborators} agents={actorsById} t={t}
                  availability={collaborators?.key !== collaboratorKey ? 'loading' : collaborators.failed ? 'error' : 'ready'}
                  onRetry={() => setTeamRevision(value => value + 1)}
                  onAccepted={cid => {
                    refreshAfterComposer(cid);
                    if (cid) {
                      if (!historyRecord?.checkpoint_branch) latestAnchorId.current = cid;
                      rememberPositionInSpace(cid);
                    }
                  }}
                  onWorkspaceDenied={() => void loadAssistantSpaces(selectedBot.agent_id).catch(() => {})}
                  onExecutionStart={beginExecution} accountGeneration={accountGeneration}
                  hasTimelineMessage={hasTimelineMessage} timelineReadFailed={timeline.refresh !== 'idle' || timeline.status === 'error'} />}
              </div>
            </div>
          </div>
        </section>
      </main>
      {assistantDraft?.account === accountGeneration.current && <BotCreationForm kind="personal" t={t}
        draft={assistantDraft.draft} account={assistantDraft.account} generation={accountGeneration}
        onDismiss={() => setAssistantDraft(undefined)} onCreated={showCreatedBot} />}
      {workspaceAction && <BotWorkspaceDialog agents={actorsById} catalogLoaded={catalogLoaded} action={workspaceAction} t={t} spaces={spaces}
        accountGeneration={accountGeneration} onClose={() => setWorkspaceAction(null)} onChanged={updateWorkspace} />}
      <MessagingConsent t={t} accountGeneration={accountGeneration} />
      <ActionApprovalHost t={t} lang={lang} accountGeneration={accountGeneration} />
      <ChatInteractionHost t={t} accountGeneration={accountGeneration} />
      <InteractiveCliHost t={t} accountGeneration={accountGeneration} />
      <ReceptionNotice t={t} accountGeneration={accountGeneration} activeView={view}
        onOpen={() => openModule('contacts')} />
    </div>
  );
}

function App() {
  const i18n = useI18n();
  useDocumentInteractions(i18n.t);
  const accountGeneration = useRef(0);
  const [accountKey, setAccountKey] = useState('pending');
  const educationLoginPending = useRef(false);
  const [resumeEducationPlugin, setResumeEducationPlugin] = useState(false);
  const [onboarding, setOnboarding] = useState<'checking' | 'welcome' | 'ready' | 'failed'>('checking');
  const [loginAvailable, setLoginAvailable] = useState(false);
  const [loginFailed, setLoginFailed] = useState(false);
  const readOnboarding = useCallback(() => {
    setOnboarding('checking');
    void onboardingSettings.status().then(
      completed => setOnboarding(completed ? 'ready' : 'welcome'),
      () => setOnboarding('failed'),
    );
  }, []);

  useEffect(readOnboarding, [readOnboarding]);
  const signInForEducation = useCallback(async () => {
    educationLoginPending.current = true;
    try { await accountSettings.login(); }
    catch (error) {
      educationLoginPending.current = false;
      throw error;
    }
  }, []);
  useLayoutEffect(() => {
    const subscribe = window.cogseed?.onPushEvent;
    let accountRequest = 0;
    const refreshAccount = () => {
      const request = ++accountRequest;
      void accountSettings.desktopAccess().then(
        state => { if (request === accountRequest) setLoginAvailable(state === 'signed_out'); },
        () => { if (request === accountRequest) setLoginAvailable(false); },
      );
    };
    const refreshAccountKey = () => {
      const request = ++accountRequest;
      void accountSettings.preferenceKey().then(
        key => { if (request === accountRequest) setAccountKey(key); },
        () => { if (request === accountRequest) setAccountKey('unavailable'); },
      );
    };
    const resetAccount = (resumePlugin = false) => {
      accountGeneration.current += 1;
      invalidateBotComposerModelCache();
      clearComposerPending();
      clearTaskContinuations();
      clearTaskFormPending();
      clearPendingContactQuestions();
      setResumeEducationPlugin(resumePlugin);
      setAccountKey('pending');
      setLoginFailed(false);
      refreshAccount();
      refreshAccountKey();
    };
    const stopLogin = subscribe?.('hub-account:login-result', event => {
      if (event.result === 'success') {
        resetAccount(educationLoginPending.current);
        educationLoginPending.current = false;
      } else if (event.result === 'failure') {
        educationLoginPending.current = false;
        setLoginFailed(true);
      }
    });
    const stopAccount = subscribe?.('hub-account:state-changed', event => {
      if (event.reason === 'signed_out' || event.reason === 'account_deleted' || event.reason === 'session_expired') {
        educationLoginPending.current = false;
        resetAccount();
      }
    });
    refreshAccount();
    refreshAccountKey();
    return () => {
      accountRequest += 1;
      stopLogin?.();
      stopAccount?.();
    };
  }, []);

  if (onboarding !== 'ready') return <BotLogin t={i18n.t} screen={onboarding} loginAvailable={loginAvailable}
    loginFailed={loginFailed} onRetry={readOnboarding} onContinue={async () => {
      await onboardingSettings.complete();
      setOnboarding('ready');
    }} />;
  return <Workbench key={accountKey} {...i18n} accountGeneration={accountGeneration} accountKey={String(accountKey)}
    resumeEducationPlugin={resumeEducationPlugin} onEducationSignIn={signInForEducation} />;
}

export { App };
