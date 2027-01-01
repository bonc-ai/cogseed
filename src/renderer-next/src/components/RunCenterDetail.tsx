import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { optionalRunCenterRead } from '../api/runCenterLog';
import { readThreadPage } from '../api/directory';
import {
  acknowledgeRunCenterReview,
  actOnRunCenterCollaboration,
  actOnRunCenterTask,
  archiveRunCenterTasksBatch,
  readRunCenterCollaboration,
  readRunCenterTask,
  readTaskArtifacts,
  readTaskEvidence,
  reassignRunCenterTask,
  runCenterTaskKindLabel,
  runCenterTaskTitle,
  type BoardTask,
  type RunCenterAgentRegistry,
  type RunCenterCollaboration,
  type RunCenterCollaborationAction,
  type RunCenterTask,
  type RunCenterTaskAction,
  type TaskArtifactItem,
  type TaskEvidence,
  type TaskProgressSnapshot,
  type TimelineEvent,
} from '../api/runCenter';
import type { SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { useArtifactActions } from './BotDetailArtifacts';
import { BrowserTaskActions } from './BrowserTaskActions';
import { Glyph } from './Icon';
import { TaskActorAvatar, type AgentIdentity } from './RunCenterAvatar';
import { isTaskArchivable } from './runCenterCleanup';
import { LiveClock } from './RunCenterClock';
import { RunCenterSteer } from './RunCenterSteer';
import { threadMessageText } from './useBotTimeline';
import { useLatestRequest } from './useLatestRequest';

type T = ReturnType<typeof useI18n>['t'];
export type TaskTone = 'running' | 'attention' | 'failed' | 'completed' | 'pending';

const ACTIVE_STATUSES = new Set(['running', 'queued', 'background', 'waiting_user']);
const PLUMBING_EVENT_TYPES = new Set(['task.created', 'task.queued', 'task.planned']);

export function isTaskActive(status: string): boolean {
  return ACTIVE_STATUSES.has(status);
}

export function taskTone(task: Pick<RunCenterTask, 'status' | 'reviewStatus' | 'browser'>): TaskTone {
  if (task.browser?.phase === 'waiting' || task.browser?.phase === 'manual' || task.browser?.phase === 'expired') return 'attention';
  if (task.reviewStatus === 'waiting_confirmation' && task.status === 'completed') return 'attention';
  if (task.status === 'running' || task.status === 'queued' || task.status === 'background') return 'running';
  if (task.status === 'failed') return 'failed';
  if (task.status === 'waiting_user' || task.status === 'recoverable' || task.status === 'awaiting_reconciliation') return 'attention';
  if (task.status === 'completed') return 'completed';
  return 'pending';
}

export function taskStatusLabel(t: T, task: Pick<RunCenterTask, 'status' | 'reviewStatus' | 'browser'>): string {
  if (task.browser?.phase === 'waiting') return t('rendererNext.runCenter.statusBrowserWait');
  if (task.browser?.phase === 'manual') return t('rendererNext.runCenter.statusBrowserManual');
  if (task.reviewStatus === 'waiting_confirmation' && task.status === 'completed') {
    return t('rendererNext.runCenter.statusReview');
  }
  const map: Record<string, string> = {
    planned: 'run_center.status_planned',
    created: 'run_center.status_created',
    queued: 'run_center.status_queued',
    running: 'run_center.status_running',
    background: 'run_center.status_background',
    waiting_user: 'run_center.status_waiting_user',
    recoverable: 'run_center.status_recoverable',
    awaiting_reconciliation: 'run_center.status_awaiting_reconciliation',
    completed: 'run_center.status_completed',
    failed: 'run_center.status_failed',
    cancelled: 'run_center.status_cancelled',
  };
  const entry = map[task.status];
  return entry ? t(entry) : task.status;
}

export function humanizeToolName(t: T, toolName?: string): string {
  if (!toolName) return t('rendererNext.runCenter.toolGeneric');
  const key = toolName.toLowerCase();
  if (/web_search|search_web|fetch|browse|browser/.test(key)) return t('rendererNext.runCenter.toolWeb');
  if (/read_workspace|read_file|list_dir|glob|grep|find_file|inspect/.test(key)) return t('rendererNext.runCenter.toolRead');
  if (/write_file|edit_file|publish_output|create_file|save/.test(key)) return t('rendererNext.runCenter.toolWrite');
  if (/bash|shell|exec|terminal|command|run_/.test(key)) return t('rendererNext.runCenter.toolCommand');
  if (/kb|knowledge|recall|memory/.test(key)) return t('rendererNext.runCenter.toolMemory');
  if (/delegate|subagent|spawn|agent/.test(key)) return t('rendererNext.runCenter.toolDelegate');
  return toolName.replace(/[_-]+/g, ' ');
}

export function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 1000) return '';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return `${min}m ${String(sec).padStart(2, '0')}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

export function formatTaskTime(t: T, iso?: string): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const diff = Date.now() - ms;
  if (diff >= 0 && diff < 60_000) return t('common.just_now');
  if (diff >= 0 && diff < 3_600_000) return t('rendererNext.runCenter.minutesAgo', undefined, { count: Math.floor(diff / 60_000) });
  if (diff >= 0 && diff < 86_400_000) return t('rendererNext.runCenter.hoursAgo', undefined, { count: Math.floor(diff / 3_600_000) });
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

export function formatProgressLine(t: T, progress?: TaskProgressSnapshot): string {
  if (!progress) return '';
  if (progress.toolName) {
    const label = humanizeToolName(t, progress.toolName);
    if (progress.labelKey === 'run_center.progress_tool_started') return t('rendererNext.runCenter.toolWorking', undefined, { label });
    if (progress.labelKey === 'run_center.progress_tool_finished') return t('rendererNext.runCenter.toolComplete', undefined, { label });
  }
  const map: Record<string, string> = {
    'run_center.progress_tool_started': 'rendererNext.runCenter.progressToolStart',
    'run_center.progress_tool_finished': 'rendererNext.runCenter.progressToolEnd',
    'run_center.progress_model_delta': 'rendererNext.runCenter.progressWriting',
    'run_center.progress_update': 'rendererNext.runCenter.progressUpdate',
    'run_center.progress_task_started': 'rendererNext.runCenter.progressStart',
    'run_center.progress_task_queued': 'rendererNext.runCenter.progressQueued',
  };
  const key = map[progress.labelKey];
  return key ? t(key) : t(progress.labelKey, t('rendererNext.runCenter.progressBusy'));
}

function reviewReasonText(t: T, reason?: string): string {
  const map: Record<string, string> = {
    incomplete_output: 'rendererNext.runCenter.reviewReasonIncomplete',
    missing_evidence: 'rendererNext.runCenter.reviewReasonEvidence',
    unverified_tool: 'rendererNext.runCenter.reviewReasonTool',
    delivery_uncertain: 'rendererNext.runCenter.reviewReasonDelivery',
  };
  if (reason && map[reason]) return t(map[reason]);
  return t('rendererNext.runCenter.reviewReasonDefault');
}

function humanTimelineLabel(t: T, event: TimelineEvent): string {
  if (event.type === 'tool.started') return t('rendererNext.runCenter.timelineToolStart', undefined, { label: humanizeToolName(t, event.toolName) });
  if (event.type === 'tool.finished') {
    const label = humanizeToolName(t, event.toolName);
    return event.isError ? t('rendererNext.runCenter.timelineToolError', undefined, { label }) : t('rendererNext.runCenter.timelineToolDone', undefined, { label });
  }
  const map: Record<string, string> = {
    'task.planned': 'rendererNext.runCenter.eventPlan',
    'task.created': 'rendererNext.runCenter.eventCreate',
    'task.queued': 'rendererNext.runCenter.eventQueue',
    'task.started': 'rendererNext.runCenter.eventStart',
    'task.background': 'rendererNext.runCenter.eventBackground',
    'task.waiting_user': 'rendererNext.runCenter.eventWait',
    'task.completed': 'rendererNext.runCenter.eventComplete',
    'task.failed': 'rendererNext.runCenter.eventFail',
    'task.cancelled': 'rendererNext.runCenter.eventCancel',
    'task.recoverable': 'rendererNext.runCenter.eventRecover',
    'task.archived': 'rendererNext.runCenter.archivedOne',
    progress: 'rendererNext.runCenter.eventProgress',
    artifact: 'rendererNext.runCenter.eventArtifact',
    'model.delta': 'rendererNext.runCenter.eventOutput',
  };
  const key = map[event.type];
  return key ? t(key) : t(event.summaryKey, event.summary || event.type);
}

function fileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1) || filePath;
}

type HumanStep = { id: string; label: string; state: 'done' | 'active' | 'error'; time?: string };

function buildHumanSteps(t: T, task: RunCenterTask, timeline: TimelineEvent[]): HumanStep[] {
  const steps: HumanStep[] = [];
  const toolIndex = new Map<string, number>();

  for (const ev of timeline) {
    if (PLUMBING_EVENT_TYPES.has(ev.type)) continue;
    if (ev.type === 'task.started') {
      if (!steps.some(s => s.id === 'started')) {
        steps.push({ id: 'started', label: t('rendererNext.runCenter.stepStarted'), state: 'done', time: ev.createdAt });
      }
      continue;
    }
    if ((ev.type === 'tool.started' || ev.type === 'tool.finished') && ev.toolName) {
      const label = humanizeToolName(t, ev.toolName);
      const state: HumanStep['state'] = ev.type === 'tool.started' ? 'active' : (ev.isError ? 'error' : 'done');
      const existing = toolIndex.get(ev.toolName);
      if (existing !== undefined) {
        steps[existing] = { id: ev.eventId, label, state, time: ev.createdAt };
      } else {
        toolIndex.set(ev.toolName, steps.length);
        steps.push({ id: ev.eventId, label, state, time: ev.createdAt });
      }
      continue;
    }
    if (ev.type === 'task.completed') {
      steps.push({ id: ev.eventId, label: t('rendererNext.runCenter.stepFinished'), state: 'done', time: ev.createdAt });
    } else if (ev.type === 'task.failed') {
      steps.push({ id: ev.eventId, label: ev.failureReason || t('rendererNext.runCenter.stepFailed'), state: 'error', time: ev.createdAt });
    }
  }

  if (steps.length === 0 && (task.status === 'running' || task.status === 'queued' || task.status === 'background')) {
    steps.push({ id: 'live-init', label: t('rendererNext.runCenter.stepPlanning'), state: 'active' });
  }
  return steps;
}

type ReplyExcerpt = { id: string; text: string; timestamp?: string | null };

export function RunCenterDetail({
  t,
  taskId,
  boardTask,
  childTasks,
  revision,
  accountGeneration,
  agentMap,
  registry,
  spaces,
  onClose,
  onSelectTask,
  onMutated,
  onOpenConversation,
  onReuseInLaunchpad,
}: {
  t: T;
  taskId: string;
  boardTask: BoardTask | null;
  childTasks: BoardTask[];
  revision: number;
  accountGeneration: { current: number };
  agentMap: ReadonlyMap<string, AgentIdentity>;
  registry: RunCenterAgentRegistry | null;
  spaces: SpaceItem[];
  onClose: () => void;
  onSelectTask: (taskId: string) => void;
  onMutated: (notice?: string) => void;
  onOpenConversation?: (target: { conversationId: string; agentId?: string; spaceId?: string }) => void;
  onReuseInLaunchpad: (task: RunCenterTask) => void;
}) {
  const [detail, setDetail] = useState<RunCenterTask | null>(boardTask);
  const [collab, setCollab] = useState<RunCenterCollaboration | null>(null);
  const [evidence, setEvidence] = useState<TaskEvidence | null>(null);
  const [artifacts, setArtifacts] = useState<TaskArtifactItem[]>([]);
  const [replies, setReplies] = useState<ReplyExcerpt[]>([]);
  const [loading, setLoading] = useState(!boardTask);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState('');
  const [reviewConflict, setReviewConflict] = useState(false);
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [showReassign, setShowReassign] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'overview' | 'trace'>('overview');
  const [expanded, setExpanded] = useState(false);
  const [showPlumbing, setShowPlumbing] = useState(false);

  const req = useLatestRequest(accountGeneration);
  const translate = useRef(t);
  useEffect(() => { translate.current = t; }, [t]);
  const moreRef = useRef<HTMLDivElement>(null);
  // A board update can arrive while the previous detail request is still
  // in flight. Never re-enable actions from another task or an older read.
  const task = detail?.taskId === taskId && (!boardTask || Date.parse(detail.updatedAt) > Date.parse(boardTask.updatedAt))
    ? detail : boardTask;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key !== 'Escape') return;
      if (showMoreMenu) setShowMoreMenu(false);
      else onClose();
    };
    const onDown = (event: PointerEvent) => {
      if (showMoreMenu && !moreRef.current?.contains(event.target as Node)) setShowMoreMenu(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [onClose, showMoreMenu]);

  const loadAll = useCallback(async (preserveTask = true) => {
    const isCurrent = req.begin();
    if (!preserveTask) setLoading(true);
    setError('');
    try {
      const [freshTask, freshCollab, freshEvidence] = await Promise.all([
        readRunCenterTask(taskId),
        optionalRunCenterRead('collaboration', readRunCenterCollaboration(taskId)),
        optionalRunCenterRead('evidence', readTaskEvidence(taskId)),
      ]);
      // The drawer is keyed by taskId. Do not fan out reads for an old
      // selection or accept a response with a different task's authority.
      if (!isCurrent()) return;
      if (freshTask.taskId !== taskId) throw new Error(translate.current('rendererNext.runCenter.detailLoadFailed'));
      const [freshArtifacts, threadPage] = await Promise.all([
        freshTask.agentId
          ? optionalRunCenterRead('artifacts', readTaskArtifacts(freshTask.agentId, taskId, freshTask.spaceId ?? null))
          : Promise.resolve([]),
        freshTask.agentId && freshTask.conversationId
          ? optionalRunCenterRead('replies', readThreadPage(freshTask.agentId, { kind: 'all-readable-spaces' }, undefined, freshTask.conversationId))
          : Promise.resolve(null),
      ]);
      if (!isCurrent()) return;

      const assistantReplies: ReplyExcerpt[] = [];
      for (const item of threadPage?.items ?? []) {
        if (item.kind !== 'message') continue;
        const msg = item.message;
        const role = msg.role ?? msg.from;
        if (role === 'user' || role === 'system') continue;
        const text = threadMessageText(msg).trim();
        if (!text) continue;
        assistantReplies.push({ id: item.key, text, timestamp: item.timestamp });
      }

      setDetail(freshTask);
      setCollab(freshCollab?.task?.taskId === taskId ? freshCollab : null);
      setEvidence(freshEvidence?.taskId === taskId ? freshEvidence : null);
      setArtifacts(freshArtifacts ?? []);
      setReplies(assistantReplies.slice(-3));
      setReviewConflict(false);
      setLoading(false);
    } catch (cause) {
      if (!isCurrent()) return;
      setError(cause instanceof Error ? cause.message : translate.current('rendererNext.runCenter.detailLoadFailed'));
      setLoading(false);
    }
  }, [req, taskId]);

  useEffect(() => {
    void loadAll(Boolean(boardTask));
  }, [loadAll, revision, boardTask?.updatedAt, boardTask?.status]);

  const artifactScope = useMemo(() => ({
    assistantId: task?.agentId || 'commander',
    spaceId: task?.spaceId ?? null,
  }), [task?.agentId, task?.spaceId]);

  const {
    act: actOnArtifact,
    busy: artifactBusy,
    receipt: artifactReceipt,
    previewDialog,
  } = useArtifactActions({
    assistantId: artifactScope.assistantId,
    spaceId: artifactScope.spaceId,
    taskId,
    t,
    accountGeneration,
  });

  const dispatchableAgents = useMemo(
    () => (registry?.agents ?? []).filter(a => a.dispatchable && a.agentId !== task?.agentId),
    [registry, task?.agentId],
  );

  async function runTaskAction(action: RunCenterTaskAction) {
    if (!task || busy) return;
    const account = accountGeneration.current;
    setBusy(action);
    setActionErr('');
    try {
      if (action === 'archive') {
        if (!isTaskArchivable(task)) return;
        const result = await archiveRunCenterTasksBatch([task.taskId]);
        if (!req.isAlive(account)) return;
        if (!result.archivedIds.includes(task.taskId)) {
          setActionErr(t('rendererNext.runCenter.archiveUnconfirmed'));
          onMutated();
          return;
        }
        onMutated(t('rendererNext.runCenter.archivedOne'));
        onClose();
        return;
      }
      const next = await actOnRunCenterTask(
        task.taskId,
        action,
        action === 'retry-archive' ? task.libraryArchive?.revision : undefined,
      );
      if (!req.isAlive(account)) return;
      setDetail(next);
      onMutated();
      void loadAll(true);
    } catch (cause) {
      if (req.isAlive(account)) {
        setActionErr(cause instanceof Error ? cause.message : t('rendererNext.runCenter.actionFailed'));
      }
    } finally {
      if (req.isAlive(account)) setBusy(null);
    }
  }

  async function handleAcknowledgeReview() {
    if (!task?.reviewVersion || busy) return;
    const account = accountGeneration.current;
    setBusy('acknowledge-review');
    setActionErr('');
    try {
      const updated = await acknowledgeRunCenterReview(task.taskId, task.reviewVersion);
      if (!req.isAlive(account)) return;
      if (!updated) {
        setReviewConflict(true);
        return;
      }
      setDetail(updated);
      setReviewConflict(false);
      onMutated(t('rendererNext.runCenter.reviewAcknowledgedNotice'));
    } catch (cause) {
      if (req.isAlive(account)) {
        setActionErr(cause instanceof Error ? cause.message : t('rendererNext.runCenter.actionFailed'));
      }
    } finally {
      if (req.isAlive(account)) setBusy(null);
    }
  }

  async function runCollabAction(action: RunCenterCollaborationAction, targetId: string) {
    if (!task || busy || collab?.task?.taskId !== taskId) return;
    const account = accountGeneration.current;
    setBusy(`${action}:${targetId}`);
    setActionErr('');
    try {
      const updated = await actOnRunCenterCollaboration(task.taskId, action, targetId);
      if (!req.isAlive(account)) return;
      if (updated.task?.taskId !== taskId) throw new Error(t('rendererNext.runCenter.actionFailed'));
      setCollab(updated);
      setDetail(updated.task);
      onMutated();
    } catch (cause) {
      if (req.isAlive(account)) {
        setActionErr(cause instanceof Error ? cause.message : t('rendererNext.runCenter.actionFailed'));
      }
    } finally {
      if (req.isAlive(account)) setBusy(null);
    }
  }

  async function handleReassign(agentId: string) {
    if (!task || busy) return;
    const account = accountGeneration.current;
    setBusy(`reassign:${agentId}`);
    setActionErr('');
    try {
      const next = await reassignRunCenterTask(task.taskId, agentId);
      if (!req.isAlive(account)) return;
      setShowReassign(false);
      onMutated(t('rendererNext.runCenter.reassignedNotice'));
      onSelectTask(next.taskId);
    } catch (cause) {
      if (req.isAlive(account)) {
        setActionErr(cause instanceof Error ? cause.message : t('rendererNext.runCenter.reassignFailed'));
      }
    } finally {
      if (req.isAlive(account)) setBusy(null);
    }
  }

  if (loading && !task) {
    return (
      <div className="rc-drawer-layer" role="presentation" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
        <aside className="rc-detail-drawer" data-run-center-detail>
          <div className="rc-detail-loading">
            <Glyph name="loader" className="ui-icon rc-spin" />
            <span>{t('common.loading')}</span>
          </div>
        </aside>
      </div>
    );
  }

  if (!task) {
    return (
      <div className="rc-drawer-layer" role="presentation" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
        <aside className="rc-detail-drawer" data-run-center-detail>
          <div className="rc-detail-error" role="alert">
            <Glyph name="warning" className="ui-icon" />
            <span>{error || t('rendererNext.runCenter.taskNotFound')}</span>
            <button type="button" className="rc-btn rc-btn--secondary" data-run-center-close onClick={onClose}>
              {t('common.collapse')}
            </button>
          </div>
        </aside>
      </div>
    );
  }

  const title = runCenterTaskTitle(task, t);
  const tone = taskTone(task);
  const active = isTaskActive(task.status);
  const isRunning = task.status === 'running' || task.status === 'queued' || task.status === 'background';
  const agentName = (task.agentId && (agentMap.get(task.agentId)?.name
    || registry?.agents.find(a => a.agentId === task.agentId)?.displayName))
    || runCenterTaskKindLabel(task, t);
  const spaceName = task.spaceId ? spaces.find(s => s.space_id === task.spaceId)?.name : undefined;
  const durationLabel = isRunning
    ? <LiveClock startIso={task.executionStartedAt || task.createdAt} />
    : formatDuration(task.durationMs);

  const primaryAction: { action: RunCenterTaskAction; label: string; icon: string; danger?: boolean } | null =
    task.actions?.abort && isRunning
      ? { action: 'abort', label: t('common.stop'), icon: 'stop', danger: true }
      : task.actions?.start
        ? { action: 'start', label: t('rendererNext.runCenter.startNow'), icon: 'play' }
        : task.actions?.resume
          ? { action: 'resume', label: t('rendererNext.runCenter.resume'), icon: 'play' }
          : task.actions?.recoverResult
            ? { action: 'recover-result', label: t('rendererNext.runCenter.recoverResult'), icon: 'refresh' }
            : task.actions?.retry
              ? { action: 'retry', label: t('common.retry'), icon: 'refresh' }
              : null;

  const pendingGates = (collab?.reviews ?? []).filter(r => r.status === 'pending' || r.status === 'waiting');
  const openConflicts = (collab?.conflicts ?? []).filter(c => c.status !== 'dismissed' && c.status !== 'resolved');
  const workflowSteps = collab?.workflow.steps ?? [];
  const rawTimeline = collab?.timeline ?? [];
  const dedupedTimeline = rawTimeline.filter((event, idx) => (
    event.type !== 'model.delta' || idx === rawTimeline.length - 1 || rawTimeline[idx - 1]?.type !== 'model.delta'
  ));
  const meaningfulEvents = dedupedTimeline.filter(ev => !PLUMBING_EVENT_TYPES.has(ev.type));
  const visibleTimeline = showPlumbing || meaningfulEvents.length === 0 ? dedupedTimeline : meaningfulEvents;
  const humanSteps = buildHumanSteps(t, task, dedupedTimeline);
  const latestFailure = [...dedupedTimeline].reverse().find(ev => ev.failureReason || ev.errorCode);

  const hasArtifacts = artifacts.length > 0;
  const hasEvidence = Boolean(
    evidence && (
      evidence.publishes.length > 0
      || evidence.pages.length > 0
      || evidence.snapshots.length > 0
      || evidence.assets.length > 0
      || evidence.delegation
    ),
  );
  const showReviewBanner = task.reviewStatus === 'waiting_confirmation' || task.reviewStatus === 'acknowledged' || reviewConflict;
  const canArchive = boardTask?.column !== 'archived' && isTaskArchivable(task);
  const traceCount = meaningfulEvents.length + childTasks.length;

  return (
    <div
      className="rc-drawer-layer"
      role="presentation"
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    >
      <aside
        className={`rc-detail-drawer${expanded ? ' is-full' : ''}`}
        role="dialog"
        aria-modal="false"
        aria-label={title}
        data-run-center-detail
        data-detail-task-id={task.taskId}
      >
        {/* Sticky Drawer Header */}
        <header className="rc-drawer-head">
          <div className="rc-drawer-head-left">
            <span className="rc-status-pill" data-tone={tone}>{taskStatusLabel(t, task)}</span>
            {durationLabel && <span className="rc-mono-clock">{durationLabel}</span>}
          </div>

          <div className="rc-drawer-head-right">
            {task.conversationId && onOpenConversation && (
              <button
                type="button"
                className="rc-btn rc-btn--secondary"
                data-run-center-open-chat={task.taskId}
                onClick={() => onOpenConversation({
                  conversationId: task.conversationId!,
                  agentId: task.agentId,
                  spaceId: task.spaceId,
                })}
              >
                <Glyph name="message-square" className="ui-icon" />
                <span>{t('rendererNext.runCenter.backToChat')}</span>
              </button>
            )}

            {primaryAction && (
              <button
                type="button"
                className={`rc-btn ${primaryAction.danger ? 'rc-btn--danger' : 'rc-btn--primary'}`}
                disabled={Boolean(busy)}
                data-run-center-task-action={primaryAction.action}
                onClick={() => void runTaskAction(primaryAction.action)}
              >
                <Glyph name={primaryAction.icon} className="ui-icon" />
                <span>{busy === primaryAction.action ? t('run_center.action_working') : primaryAction.label}</span>
              </button>
            )}

            <button
              type="button"
              className="rc-icon-btn"
              title={expanded ? t('rendererNext.runCenter.restoreDrawer') : t('rendererNext.runCenter.expandDrawer')}
              aria-label={expanded ? t('rendererNext.runCenter.restoreDrawer') : t('rendererNext.runCenter.expandDrawer')}
              onClick={() => setExpanded(v => !v)}
            >
              <Glyph name="maximize" className="ui-icon" />
            </button>

            <div className="rc-menu-anchor" ref={moreRef}>
              <button
                type="button"
                className="rc-icon-btn"
                aria-label={t('rendererNext.runCenter.moreActions')}
                aria-expanded={showMoreMenu}
                data-rc-detail-more
                onClick={() => setShowMoreMenu(v => !v)}
              >
                <Glyph name="more-horizontal" className="ui-icon" />
              </button>
              {showMoreMenu && (
                <div className="rc-popover rc-popover--right" role="menu">
                  {dispatchableAgents.length > 0 && (
                    <button
                      type="button"
                      role="menuitem"
                      className="rc-menu-item"
                      onClick={() => { setShowMoreMenu(false); setShowReassign(v => !v); }}
                    >
                      <span className="rc-menu-icon"><Glyph name="users" className="ui-icon" /></span>
                      <span className="rc-menu-copy"><strong>{t('rendererNext.runCenter.switchAssistant')}</strong></span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="rc-menu-item"
                    onClick={() => { setShowMoreMenu(false); onReuseInLaunchpad(task); onClose(); }}
                  >
                    <span className="rc-menu-icon"><Glyph name="edit-pencil" className="ui-icon" /></span>
                    <span className="rc-menu-copy"><strong>{t('rendererNext.runCenter.repeatGoal')}</strong></span>
                  </button>
                  {canArchive && (
                    <button
                      type="button"
                      role="menuitem"
                      className="rc-menu-item"
                      data-run-center-task-action="archive"
                      onClick={() => { setShowMoreMenu(false); void runTaskAction('archive'); }}
                    >
                      <span className="rc-menu-icon"><Glyph name="archive" className="ui-icon" /></span>
                      <span className="rc-menu-copy"><strong>{t('rendererNext.runCenter.archiveTask')}</strong></span>
                    </button>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              className="rc-icon-btn"
              title={t('rendererNext.runCenter.closeDrawerHint')}
              aria-label={t('rendererNext.runCenter.closeDrawer')}
              data-run-center-close
              onClick={onClose}
            >
              <Glyph name="x" className="ui-icon" />
            </button>
          </div>
        </header>

        {showReassign && dispatchableAgents.length > 0 && (
          <div className="rc-reassign-bar" data-rc-reassign-bar>
            <span>{t('rendererNext.runCenter.chooseReplacement')}</span>
            <div className="rc-reassign-pills">
              {dispatchableAgents.slice(0, 6).map(agent => (
                <button
                  key={agent.agentId}
                  type="button"
                  className="rc-pick-btn"
                  disabled={Boolean(busy)}
                  onClick={() => void handleReassign(agent.agentId)}
                >
                  <TaskActorAvatar agentId={agent.agentId} runtimeKind={agent.runtimeKind} agentMap={agentMap} size={16} />
                  <span>{agent.displayName}</span>
                </button>
              ))}
            </div>
            <button type="button" className="rc-icon-x" aria-label={t('common.close')} onClick={() => setShowReassign(false)}>
              <Glyph name="x" className="ui-icon" />
            </button>
          </div>
        )}

        {/* Drawer Scroll Body */}
        <div className="rc-drawer-scroll">
          <div className="rc-task-hero">
            <TaskActorAvatar
              agentId={task.agentId}
              runtimeKind={task.runtimeKind}
              agentMap={agentMap}
              size={34}
              tone={tone}
            />
            <div className="rc-task-hero-copy">
              <h2 className="rc-task-title">{title}</h2>
              <div className="rc-task-sub">
                <span>{agentName}</span>
                {spaceName && <><span className="rc-sep">·</span><span>{spaceName}</span></>}
                {task.worktreeName && <><span className="rc-sep">·</span><span>{t('rendererNext.runCenter.branchName', undefined, { name: task.worktreeName.replace(/^cogseed-worktree-/, '') })}</span></>}
                <span className="rc-sep">·</span>
                <span>{t('rendererNext.runCenter.updatedTime', undefined, { time: formatTaskTime(t, task.updatedAt) })}</span>
              </div>
            </div>
          </div>

          {(actionErr || error) && (
            <div className="rc-callout rc-callout--danger" role="alert">
              <Glyph name="warning" className="ui-icon" />
              <span>{actionErr || error}</span>
            </div>
          )}

          {task.browser && (
            <div className={`rc-callout ${task.browser.phase === 'waiting' || task.browser.phase === 'manual' ? 'rc-callout--warn' : 'rc-callout--info'}`} data-rc-browser-banner>
              <Glyph name="globe" className="ui-icon" />
              <div className="rc-callout-browser">
                <BrowserTaskActions taskId={task.taskId} browser={task.browser} t={t} refresh={() => { onMutated(); void loadAll(true); }} />
              </div>
            </div>
          )}

          {showReviewBanner && (
            <div
              className={`rc-callout ${reviewConflict ? 'rc-callout--danger' : task.reviewStatus === 'acknowledged' ? 'rc-callout--ok' : 'rc-callout--warn'}`}
              data-review-reason={task.reviewReason}
            >
              <Glyph name={task.reviewStatus === 'acknowledged' ? 'check-circle' : 'shield-check'} className="ui-icon" />
              <div className="rc-callout-copy">
                {reviewConflict ? (
                  <strong data-review-conflict>{t('rendererNext.runCenter.reviewChanged')}</strong>
                ) : task.reviewStatus === 'acknowledged' ? (
                  <strong data-review-acknowledged>{t('rendererNext.runCenter.reviewAcknowledgedNotice')}</strong>
                ) : (
                  <>
                    <strong>{t('rendererNext.runCenter.reviewResult')}</strong>
                    <p>{reviewReasonText(t, task.reviewReason)}</p>
                  </>
                )}
              </div>
              <div className="rc-callout-actions">
                {reviewConflict ? (
                  <button type="button" className="rc-btn rc-btn--secondary" data-review-reload onClick={() => void loadAll(true)}>
                    <Glyph name="refresh" className="ui-icon" />
                    <span>{t('rendererNext.runCenter.refreshReview')}</span>
                  </button>
                ) : task.reviewStatus === 'waiting_confirmation' && task.canAcknowledgeReview !== false ? (
                  <button
                    type="button"
                    className="rc-btn rc-btn--primary"
                    disabled={busy === 'acknowledge-review'}
                    data-run-center-task-action="acknowledge-review"
                    onClick={() => void handleAcknowledgeReview()}
                  >
                    <Glyph name="check" className="ui-icon" />
                    <span>{busy === 'acknowledge-review' ? t('rendererNext.runCenter.confirming') : t('rendererNext.runCenter.confirmResult')}</span>
                  </button>
                ) : null}
              </div>
            </div>
          )}

          {task.libraryArchive && (
            <div className={`rc-archive-strip is-${task.libraryArchive.state}`} data-task-archive={task.libraryArchive.state}>
              <Glyph name={task.libraryArchive.state === 'archived' ? 'check-circle' : 'archive'} className="ui-icon" />
              <span>
                {task.libraryArchive.state === 'archived'
                  ? t('rendererNext.runCenter.kbSaved')
                  : task.libraryArchive.state === 'failed'
                    ? t('rendererNext.runCenter.kbFailed')
                    : t('rendererNext.runCenter.kbUnconfirmed')}
              </span>
              {task.libraryArchive.state === 'failed' && (
                <button
                  type="button"
                  className="rc-btn rc-btn--secondary"
                  disabled={busy === 'retry-archive'}
                  data-run-center-task-action="retry-archive"
                  onClick={() => void runTaskAction('retry-archive')}
                >
                  {busy === 'retry-archive' ? t('rendererNext.runCenter.retrying') : t('rendererNext.runCenter.retryArchive')}
                </button>
              )}
            </div>
          )}

          {(pendingGates.length > 0 || openConflicts.length > 0) && (
            <div className="rc-gate-stack">
              {pendingGates.map(gate => (
                <div key={gate.gateId} className="rc-callout rc-callout--warn">
                  <Glyph name="shield" className="ui-icon" />
                  <div className="rc-callout-copy">
                    <strong>{t('rendererNext.runCenter.gatePending', undefined, { name: gate.name })}</strong>
                    <p>{t('rendererNext.runCenter.gateHint')}</p>
                  </div>
                  <div className="rc-callout-actions">
                    <button type="button" className="rc-btn rc-btn--secondary" disabled={Boolean(busy)} onClick={() => void runCollabAction('reject-gate', gate.gateId)}>{t('rendererNext.runCenter.rejectGate')}</button>
                    <button type="button" className="rc-btn rc-btn--primary" disabled={Boolean(busy)} onClick={() => void runCollabAction('approve-gate', gate.gateId)}>{t('rendererNext.runCenter.approveGate')}</button>
                  </div>
                </div>
              ))}
              {openConflicts.map(conflict => (
                <div key={conflict.conflictId} className="rc-callout rc-callout--danger">
                  <Glyph name="warning" className="ui-icon" />
                  <div className="rc-callout-copy">
                    <strong>{t('rendererNext.runCenter.conflictType', undefined, { type: conflict.type })}</strong>
                  </div>
                  <button type="button" className="rc-btn rc-btn--secondary" disabled={Boolean(busy)} onClick={() => void runCollabAction('dismiss-conflict', conflict.conflictId)}>
                    {t('rendererNext.runCenter.resolveConflict')}
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Clean 2-Tab Switcher inside Drawer */}
          <div className="rc-drawer-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === 'overview'}
              className={`rc-drawer-tab${drawerTab === 'overview' ? ' is-active' : ''}`}
              onClick={() => setDrawerTab('overview')}
            >
              {t('rendererNext.runCenter.overviewOutputs')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === 'trace'}
              className={`rc-drawer-tab${drawerTab === 'trace' ? ' is-active' : ''}`}
              data-rc-toggle-trace
              onClick={() => setDrawerTab(v => v === 'trace' ? 'overview' : 'trace')}
            >
              <span>{t('rendererNext.runCenter.executionDetails')}</span>
              {traceCount > 0 && <em className="rc-tnum">{traceCount}</em>}
            </button>
          </div>

          {drawerTab === 'overview' ? (
            <div className="rc-drawer-sections">
              {isRunning && (
                <section className="rc-ed-sec" data-rc-live-progress>
                  <div className="rc-ed-head">
                    <span className="rc-ed-title">
                      <span className="rc-live-dot" aria-hidden="true" />
                      <span>{collab?.lastProgress ? formatProgressLine(t, collab.lastProgress) : t('rendererNext.runCenter.workingBackground')}</span>
                    </span>
                    {durationLabel && <span className="rc-mono-clock">{durationLabel}</span>}
                  </div>
                  <ol className="rc-step-checklist">
                    {humanSteps.map(step => (
                      <li key={step.id} className={`rc-check-item is-${step.state}`}>
                        <span className="rc-check-mark" aria-hidden="true">
                          {step.state === 'done' && <Glyph name="check" className="ui-icon" />}
                          {step.state === 'error' && <Glyph name="x" className="ui-icon" />}
                        </span>
                        <span className="rc-check-label">{step.label}</span>
                        {step.time && <span className="rc-check-time">{formatTaskTime(t, step.time)}</span>}
                      </li>
                    ))}
                  </ol>
                  <dl className="rc-ctx-grid">
                    <div>
                      <dt>{t('rendererNext.runCenter.channel')}</dt>
                      <dd>{task.sourceKind === 'assistant' ? t('rendererNext.runCenter.sourceAssistant') : task.sourceKind === 'group-chat' ? t('run_center.source_agent-conversation') : task.sourceKind === 'cli' ? t('rendererNext.runCenter.sourceCli') : t('rendererNext.runCenter.sourceBackground')}</dd>
                    </div>
                    <div>
                      <dt>{t('rendererNext.runCenter.startedAt')}</dt>
                      <dd className="rc-tnum">{formatTaskTime(t, task.executionStartedAt || task.createdAt)}</dd>
                    </div>
                    <div>
                      <dt>{t('rendererNext.runCenter.environment')}</dt>
                      <dd>{task.worktreeName || spaceName || t('rendererNext.runCenter.defaultWorkspace')}</dd>
                    </div>
                    <div>
                      <dt>{t('rendererNext.runCenter.recordedSteps')}</dt>
                      <dd className="rc-tnum">{t('rendererNext.runCenter.stepsTotal', undefined, { count: dedupedTimeline.length })}</dd>
                    </div>
                  </dl>
                </section>
              )}

              {(hasArtifacts || hasEvidence) && (
                <section className="rc-ed-sec" data-rc-deliverables>
                  <div className="rc-ed-head">
                    <span className="rc-ed-title">{t('rendererNext.runCenter.deliverables')}</span>
                    <span className="rc-muted-note rc-tnum">
                      {t('rendererNext.runCenter.itemsTotal', undefined, { count: artifacts.length + (evidence?.publishes.length ?? 0) + (evidence?.pages.length ?? 0) })}
                    </span>
                  </div>

                  {hasArtifacts && (
                    <div className="rc-artifact-grid">
                      {artifacts.map(item => {
                        const itemBusy = artifactBusy?.id === item.id;
                        return (
                          <article key={item.id} className="rc-artifact-card" data-rc-artifact-id={item.id}>
                            <div className="rc-artifact-main">
                              <span className="rc-artifact-icon">
                                <Glyph name={item.kind === 'web' ? 'globe' : 'file-text'} className="ui-icon" />
                              </span>
                              <div className="rc-artifact-copy">
                                <strong title={item.name}>{item.name}</strong>
                                <small>{item.executor || (item.kind === 'web' ? t('rendererNext.runCenter.webOutput') : t('rendererNext.runCenter.documentOutput'))}</small>
                              </div>
                            </div>
                            <div className="rc-artifact-actions">
                              {item.previewable && (
                                <button type="button" className="rc-btn rc-btn--secondary" disabled={itemBusy} onClick={() => void actOnArtifact(item, 'preview')}>
                                  {t('rendererNext.runCenter.preview')}
                                </button>
                              )}
                              <button type="button" className="rc-btn rc-btn--ghost" disabled={itemBusy} onClick={() => void actOnArtifact(item, 'open')}>
                                {t('common.open')}
                              </button>
                              <button type="button" className="rc-icon-btn" title={t('rendererNext.runCenter.download')} aria-label={t('rendererNext.runCenter.download')} disabled={itemBusy} onClick={() => void actOnArtifact(item, 'download')}>
                                <Glyph name="download" className="ui-icon" />
                              </button>
                              <button type="button" className="rc-icon-btn" title={t('rendererNext.runCenter.copyPath')} aria-label={t('rendererNext.runCenter.copyPath')} disabled={itemBusy} onClick={() => void actOnArtifact(item, 'copyPath')}>
                                <Glyph name="copy" className="ui-icon" />
                              </button>
                            </div>
                            {artifactReceipt?.id === item.id && (
                              <small className={`rc-artifact-receipt is-${artifactReceipt.type}`} role="status">{artifactReceipt.message}</small>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  )}

                  {hasEvidence && evidence && (
                    <div className="rc-evidence-list">
                      {evidence.publishes.map((pub, idx) => (
                        <div key={`${pub.path}-${idx}`} className="rc-evidence-row">
                          <Glyph name="file-text" className="ui-icon" />
                          <span className="rc-evidence-name" title={pub.path}>{fileBasename(pub.path)}</span>
                          <span className="rc-muted-note">{pub.status === 'added' ? t('rendererNext.runCenter.generated') : pub.status}</span>
                        </div>
                      ))}
                      {evidence.pages.map((page, idx) => (
                        <div key={`${page.url}-${idx}`} className="rc-evidence-row">
                          <Glyph name="link" className="ui-icon" />
                          <span className="rc-evidence-name" title={page.url}>{page.url}</span>
                          <span className="rc-muted-note">{formatTaskTime(t, page.at)}</span>
                        </div>
                      ))}
                      {evidence.snapshots.length > 0 && (
                        <div className="rc-evidence-row">
                          <Glyph name="image" className="ui-icon" />
                          <span className="rc-evidence-name">{t('rendererNext.runCenter.screenshotsSaved', undefined, { count: evidence.snapshots.length })}</span>
                        </div>
                      )}
                      {evidence.delegation && (
                        <div className="rc-evidence-row">
                          <Glyph name="share-2" className="ui-icon" />
                          <span className="rc-evidence-name">{t('rendererNext.runCenter.peerName', undefined, { peer: evidence.delegation.peerId })}</span>
                          <span className="rc-muted-note">{evidence.delegation.state}</span>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}

              {replies.length > 0 && (
                <section className="rc-ed-sec" data-rc-output-preview>
                  <div className="rc-ed-head">
                    <span className="rc-ed-title">{t('rendererNext.runCenter.result')}</span>
                    {task.conversationId && onOpenConversation && (
                      <button
                        type="button"
                        className="rc-link-btn"
                        onClick={() => onOpenConversation({
                          conversationId: task.conversationId!,
                          agentId: task.agentId,
                          spaceId: task.spaceId,
                        })}
                      >
                        {t('rendererNext.runCenter.fullConversation')}
                      </button>
                    )}
                  </div>
                  <div className="rc-output-cards">
                    {replies.map(reply => (
                      <p key={reply.id} className="rc-output-text">
                        {reply.text.length > 900 ? `${reply.text.slice(0, 900)}…` : reply.text}
                      </p>
                    ))}
                  </div>
                </section>
              )}

              {workflowSteps.length > 0 && (
                <section className="rc-ed-sec">
                  <div className="rc-ed-head">
                    <span className="rc-ed-title">{t('rendererNext.runCenter.workflowSteps')}</span>
                    <span className="rc-muted-note rc-tnum">{workflowSteps.length}</span>
                  </div>
                  <div className="rc-step-list">
                    {workflowSteps.map(step => (
                      <div key={step.stepId} className="rc-step-row">
                        <span className="rc-status-dot" data-tone={step.status === 'failed' ? 'failed' : step.status === 'completed' ? 'completed' : 'running'} aria-hidden="true" />
                        <div className="rc-step-copy">
                          <strong>{step.titleKey ? t(step.titleKey, step.title) : step.title}</strong>
                          <small>{step.status} · {t('rendererNext.runCenter.attempt', undefined, { count: Math.max(1, step.attemptCount) })}</small>
                        </div>
                        {step.actionable && (
                          <div className="rc-inline-acts">
                            <button type="button" className="rc-btn rc-btn--ghost" disabled={Boolean(busy)} onClick={() => void runCollabAction('retry-step', step.stepId)}>{t('common.retry')}</button>
                            <button type="button" className="rc-btn rc-btn--ghost" disabled={Boolean(busy)} onClick={() => void runCollabAction('skip-step', step.stepId)}>{t('rendererNext.runCenter.skipStep')}</button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {childTasks.length > 0 && (
                <section className="rc-ed-sec">
                  <div className="rc-ed-head">
                    <span className="rc-ed-title">{t('rendererNext.runCenter.childSteps')}</span>
                    <span className="rc-muted-note rc-tnum">{childTasks.length}</span>
                  </div>
                  <div className="rc-subtask-list">
                    {childTasks.map(sub => (
                      <button key={sub.taskId} type="button" className="rc-subtask-row" onClick={() => onSelectTask(sub.taskId)}>
                        <span className="rc-status-dot" data-tone={taskTone(sub)} aria-hidden="true" />
                        <span className="rc-subtask-title">{runCenterTaskTitle(sub, t)}</span>
                        <span className="rc-muted-note">{taskStatusLabel(t, sub)}</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {!isRunning && !hasArtifacts && !hasEvidence && replies.length === 0 && workflowSteps.length === 0 && (
                <div className="rc-quiet-note">
                  <Glyph name={task.status === 'failed' ? 'warning' : 'message-square'} className="ui-icon" />
                  <div>
                    <strong>
                      {task.status === 'planned' ? t('rendererNext.runCenter.notStarted') : task.status === 'failed' ? t('rendererNext.runCenter.executionFailed') : t('rendererNext.runCenter.noFiles')}
                    </strong>
                    <p>
                      {task.status === 'planned'
                        ? t('rendererNext.runCenter.startHint')
                        : task.status === 'failed'
                          ? (latestFailure?.failureReason || t('rendererNext.runCenter.failureHint'))
                          : t('rendererNext.runCenter.conversationHint')}
                    </p>
                  </div>
                </div>
              )}
            </div>
          ) : (
            /* Execution Trace Tab */
            <div className="rc-drawer-sections" data-rc-timeline>
              <div className="rc-ed-head">
                <span className="rc-ed-title">{t('rendererNext.runCenter.trace')}</span>
                {dedupedTimeline.length > meaningfulEvents.length && meaningfulEvents.length > 0 && (
                  <button type="button" className="rc-link-btn" onClick={() => setShowPlumbing(v => !v)}>
                    {showPlumbing ? t('rendererNext.runCenter.compactView') : t('rendererNext.runCenter.allEvents', undefined, { count: dedupedTimeline.length })}
                  </button>
                )}
              </div>

              {visibleTimeline.length === 0 ? (
                <p className="rc-muted-note">{t('rendererNext.runCenter.noEvents')}</p>
              ) : (
                <ol className="rc-timeline">
                  {visibleTimeline.slice(-40).map(event => {
                    const isErr = event.isError || event.type === 'task.failed';
                    const isDone = event.type === 'task.completed' || (event.type === 'tool.finished' && !event.isError);
                    const isTool = event.type === 'tool.started' || event.type === 'tool.finished';
                    return (
                      <li key={event.eventId} className={`rc-tl-item${isErr ? ' is-err' : isDone ? ' is-ok' : ''}`}>
                        <span className="rc-tl-dot" aria-hidden="true" />
                        <div className="rc-tl-content">
                          <div className="rc-tl-head">
                            <span className="rc-tl-label">{humanTimelineLabel(t, event)}</span>
                            {isTool && event.toolName && <code className="rc-tl-code">{event.toolName}</code>}
                            {event.taskId !== task.taskId && <span className="rc-tl-sub">{t('rendererNext.runCenter.childStep')}</span>}
                          </div>
                          <span className="rc-tl-time">{formatTaskTime(t, event.createdAt)}</span>
                          {(event.failureReason || event.errorCode) && (
                            <p className="rc-tl-error">{event.failureReason || event.errorCode}</p>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}

              <details className="rc-tech-details">
                <summary>
                  <span>{t('rendererNext.runCenter.identifiers')}</span>
                  <span className="rc-mono-dim">{task.taskId.slice(-8)}</span>
                </summary>
                <dl className="rc-tech-grid">
                  <div><dt>{t('rendererNext.runCenter.taskIdLabel')}</dt><dd>{task.taskId}</dd></div>
                  {task.sessionId && <div><dt>{t('rendererNext.runCenter.sessionId')}</dt><dd>{task.sessionId}</dd></div>}
                  <div><dt>{t('rendererNext.runCenter.engine')}</dt><dd>{task.runtimeKind || task.sourceKind}</dd></div>
                  <div><dt>{t('rendererNext.runCenter.state')}</dt><dd>{task.status}</dd></div>
                  {task.errorCode && <div><dt>{t('run_center.diagnostic_error_codes')}</dt><dd>{task.errorCode}</dd></div>}
                </dl>
              </details>
            </div>
          )}
        </div>

        {/* Floating Bottom Steer / Action Capsule */}
        <footer className="rc-drawer-dock">
          {active && task.runtimeKind === 'cogseed-native' ? (
            <RunCenterSteer t={t} task={task} active={active} accountGeneration={accountGeneration} />
          ) : (
            <div className="rc-dock-capsule">
              <div className="rc-dock-row">
                {task.actions?.retry && (
                  <button type="button" className="rc-btn rc-btn--primary" disabled={Boolean(busy)} onClick={() => void runTaskAction('retry')}>
                    <Glyph name="refresh" className="ui-icon" />
                    <span>{t('rendererNext.runCenter.runAgain')}</span>
                  </button>
                )}
                {task.actions?.resume && (
                  <button type="button" className="rc-btn rc-btn--primary" disabled={Boolean(busy)} onClick={() => void runTaskAction('resume')}>
                    <Glyph name="play" className="ui-icon" />
                    <span>{t('rendererNext.runCenter.resume')}</span>
                  </button>
                )}
                {dispatchableAgents.length > 0 && (
                  <button type="button" className="rc-btn rc-btn--secondary" onClick={() => setShowReassign(v => !v)}>
                    <span>{t('rendererNext.runCenter.changeAssistant')}</span>
                  </button>
                )}
                <button type="button" className="rc-btn rc-btn--ghost" onClick={() => { onReuseInLaunchpad(task); onClose(); }}>
                  {t('rendererNext.runCenter.reuseGoal')}
                </button>
              </div>
              <button type="button" className="rc-btn rc-btn--ghost" onClick={onClose}>
                {t('common.collapse')}
              </button>
            </div>
          )}
        </footer>

        {previewDialog}
      </aside>
    </div>
  );
}
