import { useMemo, useState } from 'react';
import type { BoardTask, RunCenterAgentRegistry, RunCenterDiagnostics } from '../api/runCenter';
import type { ExternalAgentsSnapshot } from '../api/externalAgents';
import type { SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { Glyph } from './Icon';
import { formatDuration, isTaskActive, taskStatusLabel } from './RunCenterDetail';

export interface OverviewMetrics {
  runningCount: number;
  busyAgentCount: number;
  attentionCount: number;
  wakeCount: number;
  reviewCount: number;
  browserCount: number;
  waitingUserCount: number;
  failedCount: number;
  completedCount: number;
  successRate: number | null;
  avgDurationMs: number | null;
  weekTotal: number;
  weekDeliverables: number;
  daily: Array<{
    key: string;
    label: string;
    total: number;
    completed: number;
    failed: number;
  }>;
}

export function taskEffectiveDurationMs(item: BoardTask): number | null {
  if (typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 1000) {
    return item.durationMs;
  }
  if (item.status === 'completed' || item.status === 'failed') {
    const start = Date.parse(item.executionStartedAt || item.createdAt || '');
    const end = Date.parse(item.updatedAt || '');
    if (Number.isFinite(start) && Number.isFinite(end)) {
      const diff = end - start;
      if (diff >= 1000 && diff <= 86_400_000) return diff;
    }
  }
  return null;
}

export function taskDeliverableCount(item: BoardTask): number {
  if (typeof item.deliverableCount === 'number' && item.deliverableCount > 0) return item.deliverableCount;
  if (item.libraryArchive?.state === 'archived') return 1;
  return 0;
}

export function computeOverviewMetrics(
  rootTasks: BoardTask[],
  pendingWakeCount: number,
  today: string,
  days = 7,
): OverviewMetrics {
  const nonArchived = rootTasks.filter(item => item.column !== 'archived');
  let runningCount = 0;
  let reviewCount = 0;
  let browserCount = 0;
  let waitingUserCount = 0;
  let failedCount = 0;
  let completedCount = 0;
  let attentionTaskCount = 0;
  let durSum = 0;
  let durCount = 0;
  const busyAgents = new Set<string>();

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 86_400_000;
  const windowStart = startOfToday - (days - 1) * dayMs;
  const buckets = Array.from({ length: days }, (_, i) => {
    const ts = windowStart + i * dayMs;
    const d = new Date(ts);
    const label = i === days - 1
      ? today
      : `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
    return { key: `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`, label, total: 0, completed: 0, failed: 0 };
  });

  let weekTotal = 0;
  let weekDeliverables = 0;

  for (const item of nonArchived) {
    const live = item.column === 'running' || item.status === 'running' || item.status === 'queued' || item.status === 'background';
    if (live) {
      runningCount += 1;
      if (item.agentId) busyAgents.add(item.agentId);
    }
    const hasBrowser = item.browser?.phase === 'waiting' || item.browser?.phase === 'manual' || item.browser?.phase === 'expired';
    const hasReview = item.reviewStatus === 'waiting_confirmation' && item.status === 'completed';
    if (hasBrowser) browserCount += 1;
    else if (item.status === 'waiting_user') waitingUserCount += 1;
    if (hasReview) reviewCount += 1;
    if (item.status === 'failed') failedCount += 1;
    if (item.status === 'completed') completedCount += 1;
    if (item.column === 'attention' || hasBrowser || hasReview) attentionTaskCount += 1;

    const dur = taskEffectiveDurationMs(item);
    if (dur !== null) {
      durSum += dur;
      durCount += 1;
    }

    const ts = Date.parse(item.createdAt || item.updatedAt);
    if (Number.isFinite(ts) && ts >= windowStart) {
      const idx = Math.min(days - 1, Math.max(0, Math.floor((ts - windowStart) / dayMs)));
      const slot = buckets[idx];
      if (slot) {
        slot.total += 1;
        if (item.status === 'completed') slot.completed += 1;
        else if (item.status === 'failed') slot.failed += 1;
      }
      weekTotal += 1;
      weekDeliverables += taskDeliverableCount(item);
    }
  }

  const settled = completedCount + failedCount;
  return {
    runningCount,
    busyAgentCount: busyAgents.size,
    attentionCount: attentionTaskCount + pendingWakeCount,
    wakeCount: pendingWakeCount,
    reviewCount,
    browserCount,
    waitingUserCount,
    failedCount,
    completedCount,
    successRate: settled > 0 ? Math.round((completedCount / settled) * 1000) / 10 : null,
    avgDurationMs: durCount > 0 ? Math.round(durSum / durCount) : null,
    weekTotal,
    weekDeliverables,
    daily: buckets,
  };
}

function buildSmoothPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0]!.x} ${points[0]!.y}`;
  let d = `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const mx = ((p0.x + p1.x) / 2).toFixed(1);
    d += ` C ${mx} ${p0.y.toFixed(1)}, ${mx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

export function RunCenterOverviewBand({
  t,
  taskById,
  metrics,
  registry,
  external,
  spaces,
  diagnostics,
  activeFilter,
  onFilterBucket,
  onOpenFleet,
  onOpenStats,
  onInspectTask,
  onQuickDispatchAgent,
}: {
  t: ReturnType<typeof useI18n>['t'];
  taskById: ReadonlyMap<string, BoardTask>;
  metrics: OverviewMetrics;
  registry: RunCenterAgentRegistry;
  external: ExternalAgentsSnapshot | null;
  spaces: SpaceItem[];
  diagnostics: RunCenterDiagnostics | null;
  activeFilter: string;
  onFilterBucket: (bucket: 'running' | 'attention') => void;
  onOpenFleet: () => void;
  onOpenStats: () => void;
  onInspectTask: (taskId: string) => void;
  onQuickDispatchAgent: (agentId: string) => void;
}) {
  const [hoverDay, setHoverDay] = useState<number | null>(null);

  const fleetUnits = useMemo(() => {
    const list: Array<{
      id: string;
      name: string;
      state: 'busy' | 'ready' | 'idle';
      currentTaskId?: string;
      task?: BoardTask;
    }> = [];
    for (const agent of registry.agents) {
      if (!agent.dispatchable) continue;
      const busy = Boolean(agent.currentTaskId) || agent.health === 'busy' || agent.stats.active > 0;
      list.push({
        id: agent.agentId,
        name: agent.displayName,
        state: busy ? 'busy' : agent.health === 'ready' ? 'ready' : 'idle',
        currentTaskId: agent.currentTaskId,
        task: agent.currentTaskId ? taskById.get(agent.currentTaskId) : undefined,
      });
    }
    list.sort((a, b) => {
      const rank = { busy: 0, ready: 1, idle: 2 };
      return rank[a.state] - rank[b.state];
    });
    return list;
  }, [registry.agents, taskById]);

  const runningGateways = useMemo(
    () => (external?.gateways ?? []).filter(g => g.running).length,
    [external],
  );
  const onlineUnits = fleetUnits.filter(u => u.state === 'busy' || u.state === 'ready').length;
  const attentionParts: string[] = [];
  if (metrics.wakeCount > 0) attentionParts.push(t('rendererNext.runCenter.pendingApprovals', undefined, { count: metrics.wakeCount }));
  if (metrics.browserCount > 0) attentionParts.push(t('rendererNext.runCenter.pendingTakeovers', undefined, { count: metrics.browserCount }));
  if (metrics.reviewCount > 0) attentionParts.push(t('rendererNext.runCenter.pendingReviews', undefined, { count: metrics.reviewCount }));
  if (metrics.waitingUserCount > 0) attentionParts.push(t('rendererNext.runCenter.pendingReplies', undefined, { count: metrics.waitingUserCount }));
  if (metrics.failedCount > 0) attentionParts.push(t('rendererNext.runCenter.failuresCount', undefined, { count: metrics.failedCount }));
  const attentionSub = attentionParts.length > 0 ? attentionParts.join(' · ') : t('rendererNext.runCenter.nothingPending');

  const spark = useMemo(() => {
    const width = 520;
    const height = 34;
    const padX = 6;
    const padY = 5;
    const maxVal = Math.max(1, ...metrics.daily.map(d => d.total));
    const stepX = metrics.daily.length > 1 ? (width - padX * 2) / (metrics.daily.length - 1) : 0;
    const pts = metrics.daily.map((d, idx) => ({
      x: padX + idx * stepX,
      y: height - padY - (d.total / maxVal) * (height - padY * 2),
      day: d,
    }));
    const line = buildSmoothPath(pts);
    const area = pts.length > 1
      ? `${line} L ${pts[pts.length - 1]!.x.toFixed(1)} ${height} L ${pts[0]!.x.toFixed(1)} ${height} Z`
      : '';
    return { width, height, pts, line, area };
  }, [metrics.daily]);

  const hovered = hoverDay !== null ? metrics.daily[hoverDay] : null;
  const syncOk = diagnostics ? diagnostics.runtime.stateMatchesProjection : true;

  return (
    <section className="rc-exec-band" aria-label={t('rendererNext.runCenter.overviewLabel')}>
      {/* Left 62% — Single-Source KPIs + 7-Day Interactive Spark Curve */}
      <div className="rc-sheet rc-exec-trend">
        <div className="rc-kpi-grid">
          <button
            type="button"
            className={`rc-kpi-cell${activeFilter === 'running' ? ' is-active' : ''}`}
            onClick={() => onFilterBucket('running')}
          >
            <span className="rc-kpi-lbl">
              {metrics.runningCount > 0 && <span className="rc-live-dot" aria-hidden="true" />}
              <span>{t('rendererNext.runCenter.runningNow')}</span>
            </span>
            <strong className={`rc-kpi-num${metrics.runningCount > 0 ? ' is-brand' : ''}`}>
              {metrics.runningCount}
            </strong>
            <span className="rc-kpi-sub">
              {metrics.runningCount > 0
                ? t('rendererNext.runCenter.agentsBusy', undefined, { count: Math.max(1, metrics.busyAgentCount) })
                : t('rendererNext.runCenter.standby')}
            </span>
          </button>

          <button
            type="button"
            className={`rc-kpi-cell${activeFilter === 'attention' ? ' is-active' : ''}`}
            onClick={() => onFilterBucket('attention')}
          >
            <span className="rc-kpi-lbl">{t('rendererNext.runCenter.needsAttention')}</span>
            <strong className={`rc-kpi-num${metrics.attentionCount > 0 ? ' is-warn' : ''}`}>
              {metrics.attentionCount}
            </strong>
            <span className="rc-kpi-sub">{attentionSub}</span>
          </button>

          <button type="button" className="rc-kpi-cell" onClick={onOpenStats}>
            <span className="rc-kpi-lbl">{t('rendererNext.runCenter.deliveryRate')}</span>
            <strong className="rc-kpi-num">
              {metrics.successRate !== null ? `${metrics.successRate}%` : '—'}
            </strong>
            <span className="rc-kpi-sub">
              {metrics.avgDurationMs ? t('rendererNext.runCenter.avgTimeValue', undefined, { time: formatDuration(metrics.avgDurationMs) }) : t('rendererNext.runCenter.doneCount', undefined, { count: metrics.completedCount })}
            </span>
          </button>

          <button type="button" className="rc-kpi-cell" onClick={onOpenStats}>
            <span className="rc-kpi-lbl">{t('rendererNext.runCenter.weeklyRuns')}</span>
            <strong className="rc-kpi-num">{metrics.weekTotal}</strong>
            <span className="rc-kpi-sub">
              {hovered
                ? t('rendererNext.runCenter.dayOutcomes', undefined, { day: hovered.label, completed: hovered.completed, failed: hovered.failed })
                : metrics.weekDeliverables > 0
                  ? t('rendererNext.runCenter.deliveryCount', undefined, { count: metrics.weekDeliverables })
                  : t('rendererNext.runCenter.viewTrends')}
            </span>
          </button>
        </div>

        <div
          className="rc-spark-strip"
          onMouseLeave={() => setHoverDay(null)}
          aria-hidden="true"
        >
          <svg viewBox={`0 0 ${spark.width} ${spark.height}`} preserveAspectRatio="none" className="rc-spark-svg">
            <defs>
              <linearGradient id="rc-ov-grad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--color-brand)" stopOpacity="0.22" />
                <stop offset="100%" stopColor="var(--color-brand)" stopOpacity="0" />
              </linearGradient>
            </defs>
            {spark.area && <path d={spark.area} fill="url(#rc-ov-grad)" />}
            {spark.line && <path d={spark.line} fill="none" stroke="var(--color-brand)" strokeWidth="1.8" strokeLinecap="round" />}
            {spark.pts.map((pt, idx) => (
              <g key={pt.day.key}>
                {pt.day.failed > 0 && (
                  <circle cx={pt.x} cy={pt.y} r={hoverDay === idx ? 4 : 2.8} fill="var(--color-danger)" />
                )}
                {pt.day.failed === 0 && (idx === spark.pts.length - 1 || hoverDay === idx) && (
                  <circle cx={pt.x} cy={pt.y} r={hoverDay === idx ? 3.8 : 2.6} fill="var(--color-brand)" />
                )}
                <rect
                  x={pt.x - 28}
                  y={0}
                  width={56}
                  height={spark.height}
                  fill="transparent"
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => setHoverDay(idx)}
                  onClick={onOpenStats}
                />
              </g>
            ))}
          </svg>
        </div>
      </div>

      {/* Right 38% — Online Fleet Capacity & Engine Health (NO duplicate attention alert!) */}
      <div className="rc-sheet rc-exec-fleet">
        <div className="rc-exec-fleet-head">
          <div className="rc-exec-fleet-title">
            <span>{t('rendererNext.runCenter.fleet')}</span>
            <strong className="rc-tnum">{onlineUnits}/{Math.max(fleetUnits.length, onlineUnits)}</strong>
          </div>
          <button type="button" className="rc-link-btn" onClick={onOpenFleet}>
            <span>{t('rendererNext.runCenter.manageFleet')}</span>
            <Glyph name="arrow-right" className="ui-icon" />
          </button>
        </div>

        <div className="rc-fleet-pills">
          {fleetUnits.length === 0 ? (
            <span className="rc-muted-note">{t('rendererNext.runCenter.enableEngines')}</span>
          ) : (
            fleetUnits.slice(0, 5).map(unit => (
              <button
                key={unit.id}
                type="button"
                className={`rc-fleet-pill is-${unit.state}`}
                title={unit.currentTaskId ? t('rendererNext.runCenter.seeTask') : t('rendererNext.runCenter.assignAgent')}
                onClick={() => {
                  if (unit.currentTaskId) onInspectTask(unit.currentTaskId);
                  else onQuickDispatchAgent(unit.id);
                }}
              >
                <span className="rc-fleet-pill-dot" aria-hidden="true" />
                <span className="rc-fleet-pill-name">{unit.name}</span>
                {unit.state === 'busy' && <span className="rc-fleet-pill-tag">
                  {unit.task ? taskStatusLabel(t, unit.task) : t('run_center.agent_health_busy')}
                </span>}
              </button>
            ))
          )}
          {fleetUnits.length > 5 && (
            <button type="button" className="rc-fleet-pill is-more" onClick={onOpenFleet}>
              +{fleetUnits.length - 5}
            </button>
          )}
        </div>

        <div className="rc-exec-fleet-foot">
          <span className={`rc-sync-indicator${syncOk ? '' : ' is-warn'}`}>
            <span className="rc-sync-dot" aria-hidden="true" />
            <span>{syncOk ? t('rendererNext.runCenter.engineSynced') : t('rendererNext.runCenter.projectionStale')}</span>
          </span>
          <span className="rc-exec-fleet-meta">
            {runningGateways > 0 ? t('rendererNext.runCenter.cliOnline', undefined, { count: runningGateways }) : t('rendererNext.runCenter.cliIdle')}
            {spaces.length > 0 ? ' · ' + t('rendererNext.runCenter.spaceCount', undefined, { count: spaces.length }) : ''}
          </span>
        </div>
      </div>
    </section>
  );
}

export function isLiveTask(task: BoardTask): boolean {
  return task.column !== 'archived'
    && (task.column === 'running' || isTaskActive(task.status) && task.status !== 'waiting_user');
}
