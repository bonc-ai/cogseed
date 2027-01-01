import { useMemo, useState } from 'react';
import type { BoardTask, RunCenterAgentRegistry, RunCenterDiagnostics } from '../api/runCenter';
import type { useI18n } from '../i18n';
import { Glyph } from './Icon';
import { TaskActorAvatar, type AgentIdentity } from './RunCenterAvatar';
import { formatDuration } from './RunCenterDetail';
import { taskDeliverableCount, taskEffectiveDurationMs } from './RunCenterOverviewBand';

type RangeDays = 7 | 14 | 30 | 0;

const SOURCE_LABELS: Record<string, string> = {
  cogseed: 'rendererNext.runCenter.sourceBackground',
  agent: 'rendererNext.runCenter.sourceAssistant',
  'agent-conversation': 'run_center.source_agent-conversation',
  'group-chat': 'rendererNext.runCenter.groupCollaboration',
  'local-cli': 'rendererNext.runCenter.cliEngine',
  'p3394-gateway': 'rendererNext.runCenter.externalGateway',
};

function buildCurve(pts: Array<{ x: number; y: number }>): string {
  if (!pts.length) return '';
  if (pts.length === 1) return `M ${pts[0]!.x} ${pts[0]!.y}`;
  let d = `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const cx = ((a.x + b.x) / 2).toFixed(1);
    d += ` C ${cx} ${a.y.toFixed(1)}, ${cx} ${b.y.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
  }
  return d;
}

export function RunCenterAnalyticsView({
  t,
  rootTasks,
  registry,
  diagnostics,
  agentMap,
  actorNameOf,
  onFilterByAgent,
  onSearchErrorCode,
  onRecoverOrphaned,
  onRestartRuntime,
}: {
  t: ReturnType<typeof useI18n>['t'];
  rootTasks: BoardTask[];
  registry: RunCenterAgentRegistry;
  diagnostics: RunCenterDiagnostics | null;
  agentMap: ReadonlyMap<string, AgentIdentity>;
  actorNameOf: (item: BoardTask) => string;
  onFilterByAgent: (agentId: string) => void;
  onSearchErrorCode: (code: string) => void;
  onRecoverOrphaned: () => void;
  onRestartRuntime: () => void;
}) {
  const [range, setRange] = useState<RangeDays>(7);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const stats = useMemo(() => {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const dayMs = 86_400_000;
    const cutoff = range > 0 ? startOfToday - (range - 1) * dayMs : 0;

    const scoped = rootTasks.filter(item => {
      if (item.column === 'archived') return false;
      if (cutoff === 0) return true;
      const ts = Date.parse(item.createdAt || item.updatedAt);
      return Number.isFinite(ts) && ts >= cutoff;
    });

    let completed = 0;
    let failed = 0;
    let deliverables = 0;
    let archiveTotal = 0;
    let archiveOk = 0;
    const durations: number[] = [];
    const sourceMap = new Map<string, number>();
    const agentAgg = new Map<string, {
      id: string;
      name: string;
      runtimeKind?: string;
      total: number;
      completed: number;
      failed: number;
      durSum: number;
      durCnt: number;
      files: number;
    }>();

    const chartDays = range === 0 ? 14 : Math.min(range, 14);
    const chartStart = startOfToday - (chartDays - 1) * dayMs;
    const daily = Array.from({ length: chartDays }, (_, i) => {
      const d = new Date(chartStart + i * dayMs);
      const label = i === chartDays - 1
        ? t('rendererNext.runCenter.today')
        : `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
      return { key: `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`, label, total: 0, completed: 0, failed: 0 };
    });

    for (const item of scoped) {
      if (item.status === 'completed') completed += 1;
      else if (item.status === 'failed') failed += 1;

      const fCount = taskDeliverableCount(item);
      deliverables += fCount;
      if (item.libraryArchive) {
        archiveTotal += 1;
        if (item.libraryArchive.state === 'archived') archiveOk += 1;
      }

      const dur = taskEffectiveDurationMs(item);
      if (dur !== null) {
        durations.push(dur);
      }

      sourceMap.set(item.sourceKind, (sourceMap.get(item.sourceKind) ?? 0) + 1);

      const agKey = item.agentId || `source:${item.sourceKind}`;
      const row = agentAgg.get(agKey) ?? {
        id: item.agentId || '',
        name: actorNameOf(item),
        runtimeKind: item.runtimeKind,
        total: 0,
        completed: 0,
        failed: 0,
        durSum: 0,
        durCnt: 0,
        files: 0,
      };
      row.total += 1;
      if (item.status === 'completed') row.completed += 1;
      else if (item.status === 'failed') row.failed += 1;
      if (dur !== null) {
        row.durSum += dur;
        row.durCnt += 1;
      }
      row.files += fCount;
      agentAgg.set(agKey, row);

      const ts = Date.parse(item.createdAt || item.updatedAt);
      if (Number.isFinite(ts) && ts >= chartStart) {
        const idx = Math.min(chartDays - 1, Math.max(0, Math.floor((ts - chartStart) / dayMs)));
        const slot = daily[idx];
        if (slot) {
          slot.total += 1;
          if (item.status === 'completed') slot.completed += 1;
          else if (item.status === 'failed') slot.failed += 1;
        }
      }
    }

    durations.sort((a, b) => a - b);
    const avgMs = durations.length ? Math.round(durations.reduce((s, n) => s + n, 0) / durations.length) : null;
    const medianMs = durations.length ? durations[Math.floor(durations.length / 2)]! : null;
    const settled = completed + failed;
    const successRate = settled > 0 ? Math.round((completed / settled) * 1000) / 10 : null;
    const archiveRate = archiveTotal > 0 ? Math.round((archiveOk / archiveTotal) * 1000) / 10 : null;

    const sources = Array.from(sourceMap, ([kind, count]) => ({
      kind,
      label: SOURCE_LABELS[kind] ? t(SOURCE_LABELS[kind]) : kind,
      count,
      pct: scoped.length ? Math.round((count / scoped.length) * 100) : 0,
    })).sort((a, b) => b.count - a.count);

    const leaderboard = Array.from(agentAgg.values()).sort((a, b) => b.total - a.total).slice(0, 8);

    const errorCounts = new Map<string, number>();
    for (const item of scoped) {
      if (item.errorCode) errorCounts.set(item.errorCode, (errorCounts.get(item.errorCode) ?? 0) + 1);
    }
    if (errorCounts.size === 0 && diagnostics?.errorCodes.length) {
      for (const e of diagnostics.errorCodes) errorCounts.set(e.code, e.count);
    }
    const errors = Array.from(errorCounts, ([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);

    return {
      total: scoped.length,
      completed,
      failed,
      deliverables,
      archiveOk,
      archiveTotal,
      archiveRate,
      avgMs,
      medianMs,
      successRate,
      daily,
      sources,
      leaderboard,
      errors,
    };
  }, [actorNameOf, diagnostics?.errorCodes, range, rootTasks, t]);

  const chart = useMemo(() => {
    const w = 760;
    const h = 148;
    const padL = 24;
    const padR = 24;
    const padT = 16;
    const padB = 28;
    const plotH = h - padT - padB;
    const maxVal = Math.max(2, ...stats.daily.map(d => d.total));
    const step = stats.daily.length > 1 ? (w - padL - padR) / (stats.daily.length - 1) : 0;
    const pts = stats.daily.map((d, i) => ({
      x: padL + i * step,
      y: padT + plotH - (d.total / maxVal) * plotH,
      failY: padT + plotH - (d.failed / maxVal) * plotH,
      day: d,
    }));
    const line = buildCurve(pts);
    const baseY = padT + plotH;
    const area = pts.length > 1
      ? `${line} L ${pts[pts.length - 1]!.x.toFixed(1)} ${baseY} L ${pts[0]!.x.toFixed(1)} ${baseY} Z`
      : '';
    return { w, h, baseY, padL, padR, padT, plotH, maxVal, pts, line, area };
  }, [stats.daily]);

  const hovered = hoverIdx !== null ? stats.daily[hoverIdx] : null;
  const maxErr = Math.max(1, ...stats.errors.map(e => e.count));
  const syncOk = diagnostics ? diagnostics.runtime.stateMatchesProjection : true;

  return (
    <div className="rc-subview" data-rc-analytics>
      {/* Top Toolbar */}
      <div className="rc-subview-bar">
        <div className="rc-seg">
          {([
            [7, t('rendererNext.runCenter.lastDays', undefined, { count: 7 })],
            [14, t('rendererNext.runCenter.lastDays', undefined, { count: 14 })],
            [30, t('rendererNext.runCenter.lastDays', undefined, { count: 30 })],
            [0, t('rendererNext.runCenter.allTime')],
          ] as const).map(([days, label]) => (
            <button
              key={days}
              type="button"
              className={`rc-seg-btn${range === days ? ' is-active' : ''}`}
              onClick={() => setRange(days)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="rc-subview-ops">
          <span className={`rc-sync-pill${syncOk ? '' : ' is-warn'}`}>
            <span className="rc-sync-dot" aria-hidden="true" />
            <span>{syncOk ? t('rendererNext.runCenter.engineMatch') : t('rendererNext.runCenter.engineMismatch')}</span>
          </span>
          <button type="button" className="rc-btn rc-btn--secondary" onClick={onRecoverOrphaned}>
            <Glyph name="history" className="ui-icon" />
            <span>{t('rendererNext.runCenter.recoverInterrupted')}</span>
          </button>
          <button type="button" className="rc-btn rc-btn--secondary" onClick={onRestartRuntime}>
            <Glyph name="refresh" className="ui-icon" />
            <span>{t('rendererNext.runCenter.restartEngine')}</span>
          </button>
        </div>
      </div>

      {/* 4 Executive Metric Summary */}
      <section className="rc-sheet rc-ana-kpi-sheet">
        <div className="rc-ana-kpi-grid">
          <div className="rc-ana-kpi">
            <span className="rc-kpi-lbl">{t('rendererNext.runCenter.totalRuns')}</span>
            <strong className="rc-kpi-num">{stats.total}</strong>
            <span className="rc-kpi-sub">
              {range > 0 ? t('rendererNext.runCenter.runsPerDay', undefined, { count: (stats.total / range).toFixed(1) }) : t('rendererNext.runCenter.agentsTotal', undefined, { count: registry.agents.length })}
            </span>
          </div>
          <div className="rc-ana-kpi">
            <span className="rc-kpi-lbl">{t('rendererNext.runCenter.overallRate')}</span>
            <strong className="rc-kpi-num is-brand">
              {stats.successRate !== null ? `${stats.successRate}%` : '—'}
            </strong>
            <span className="rc-kpi-sub">{t('rendererNext.runCenter.resultsCount', undefined, { completed: stats.completed, failed: stats.failed })}</span>
          </div>
          <div className="rc-ana-kpi">
            <span className="rc-kpi-lbl">{t('rendererNext.runCenter.medianMean')}</span>
            <strong className="rc-kpi-num">{stats.medianMs ? formatDuration(stats.medianMs) : '—'}</strong>
            <span className="rc-kpi-sub">
              {stats.avgMs ? t('rendererNext.runCenter.averageTime', undefined, { time: formatDuration(stats.avgMs) }) : t('rendererNext.runCenter.noTimeSamples')}
            </span>
          </div>
          <div className="rc-ana-kpi">
            <span className="rc-kpi-lbl">{t('rendererNext.runCenter.deliverAndArchive')}</span>
            <strong className="rc-kpi-num">{stats.deliverables}</strong>
            <span className="rc-kpi-sub">
              {stats.archiveRate !== null
                ? t('rendererNext.runCenter.autoArchiveRate', undefined, { rate: stats.archiveRate })
                : t('rendererNext.runCenter.savedCount', undefined, { count: stats.archiveOk })}
            </span>
          </div>
        </div>
      </section>

      {/* Smooth Interactive SVG Trend Chart */}
      <section className="rc-sheet rc-card-pad">
        <div className="rc-card-head">
          <div>
            <h3>{t('rendererNext.runCenter.dailyTrend')}</h3>
            <p className="rc-card-desc">
              {hovered
                ? t('rendererNext.runCenter.dayTotal', undefined, { day: hovered.label, total: hovered.total, completed: hovered.completed, failed: hovered.failed })
                : t('rendererNext.runCenter.hoverDay')}
            </p>
          </div>
          <div className="rc-chart-legend">
            <span><i className="rc-legend-dot is-brand" />{t('rendererNext.runCenter.runsLegend')}</span>
            <span><i className="rc-legend-dot is-danger" />{t('rendererNext.runCenter.errorsLegend')}</span>
          </div>
        </div>

        <svg
          viewBox={`0 0 ${chart.w} ${chart.h}`}
          className="rc-big-chart"
          onMouseLeave={() => setHoverIdx(null)}
        >
          <defs>
            <linearGradient id="rc-ana-area" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--color-brand)" stopOpacity="0.22" />
              <stop offset="100%" stopColor="var(--color-brand)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <line x1={chart.padL} y1={chart.padT} x2={chart.w - chart.padR} y2={chart.padT} className="rc-chart-grid" />
          <text x={chart.padL} y={chart.padT - 4} className="rc-chart-scale">{t('rendererNext.runCenter.times', undefined, { count: chart.maxVal })}</text>
          <line x1={chart.padL} y1={chart.padT + chart.plotH / 2} x2={chart.w - chart.padR} y2={chart.padT + chart.plotH / 2} className="rc-chart-grid" />
          <line x1={chart.padL} y1={chart.baseY} x2={chart.w - chart.padR} y2={chart.baseY} className="rc-chart-axis" />
          {chart.area && <path d={chart.area} fill="url(#rc-ana-area)" />}
          {chart.line && <path d={chart.line} fill="none" stroke="var(--color-brand)" strokeWidth="2.2" strokeLinecap="round" />}
          {chart.pts.map((pt, idx) => {
            const showLabel = stats.daily.length <= 7 || idx % 2 === 0 || idx === stats.daily.length - 1;
            const active = hoverIdx === idx;
            return (
              <g key={pt.day.key}>
                {active && (
                  <line x1={pt.x} y1={chart.padT} x2={pt.x} y2={chart.baseY} className="rc-chart-guide" />
                )}
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={active ? 4.5 : 3}
                  fill={pt.day.failed > 0 ? 'var(--color-danger)' : 'var(--color-brand)'}
                />
                {showLabel && (
                  <text
                    x={pt.x}
                    y={chart.h - 6}
                    textAnchor="middle"
                    className={`rc-chart-label${idx === stats.daily.length - 1 ? ' is-today' : ''}`}
                  >
                    {pt.day.label}
                  </text>
                )}
                <rect
                  x={pt.x - 24}
                  y={0}
                  width={48}
                  height={chart.h}
                  fill="transparent"
                  onMouseEnter={() => setHoverIdx(idx)}
                />
              </g>
            );
          })}
        </svg>
      </section>

      {/* Bottom 58 / 42 Row: Agent Leaderboard + Error Attribution & Source Mix */}
      <div className="rc-grid-60-40">
        <section className="rc-sheet rc-card-pad">
          <div className="rc-card-head">
            <h3>{t('rendererNext.runCenter.agentRanking')}</h3>
            <span className="rc-muted-note">{t('rendererNext.runCenter.rowTasks')}</span>
          </div>
          {stats.leaderboard.length === 0 ? (
            <p className="rc-muted-note">{t('rendererNext.runCenter.noRunsInRange')}</p>
          ) : (
            <table className="rc-simple-table">
              <thead>
                <tr>
                  <th>{t('rendererNext.runCenter.executor')}</th>
                  <th className="rc-th-right">{t('rendererNext.runCenter.runsHeader')}</th>
                  <th>{t('rendererNext.runCenter.successHeader')}</th>
                  <th className="rc-th-right">{t('rendererNext.runCenter.averageHeader')}</th>
                  <th className="rc-th-right">{t('rendererNext.runCenter.filesHeader')}</th>
                </tr>
              </thead>
              <tbody>
                {stats.leaderboard.map(row => {
                  const settled = row.completed + row.failed;
                  const rate = settled > 0 ? Math.round((row.completed / settled) * 100) : null;
                  return (
                    <tr
                      key={`${row.id}-${row.name}`}
                      className={row.id ? 'is-clickable' : ''}
                      onClick={() => { if (row.id) onFilterByAgent(row.id); }}
                    >
                      <td>
                        <div className="rc-actor-cell">
                          <TaskActorAvatar
                            agentId={row.id || undefined}
                            runtimeKind={row.runtimeKind}
                            agentMap={agentMap}
                            size={22}
                          />
                          <strong className="rc-actor-name">{row.name}</strong>
                        </div>
                      </td>
                      <td className="rc-tnum rc-td-right">{row.total}</td>
                      <td className="rc-tnum">
                        {rate !== null ? (
                          <span className="rc-rate-cell">
                            <span className="rc-rate-track"><i style={{ width: `${rate}%` }} /></span>
                            <span>{rate}%</span>
                          </span>
                        ) : '—'}
                      </td>
                      <td className="rc-tnum rc-td-right">{row.durCnt ? formatDuration(Math.round(row.durSum / row.durCnt)) : '—'}</td>
                      <td className="rc-tnum rc-td-right">{row.files > 0 ? t('rendererNext.runCenter.filesValue', undefined, { count: row.files }) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>

        <div className="rc-col-stack">
          <section className="rc-sheet rc-card-pad">
            <div className="rc-card-head">
              <h3>{t('rendererNext.runCenter.frequentErrors')}</h3>
              <span className="rc-muted-note">{t('rendererNext.runCenter.locateError')}</span>
            </div>
            {stats.errors.length === 0 ? (
              <p className="rc-muted-note">{t('rendererNext.runCenter.noErrorsInRange')}</p>
            ) : (
              <div className="rc-bar-list">
                {stats.errors.map(err => (
                  <button
                    key={err.code}
                    type="button"
                    className="rc-bar-item"
                    onClick={() => onSearchErrorCode(err.code)}
                  >
                    <div className="rc-bar-item-head">
                      <code className="rc-mono-code">{err.code}</code>
                      <strong className="rc-tnum is-danger">{t('rendererNext.runCenter.times', undefined, { count: err.count })}</strong>
                    </div>
                    <div className="rc-bar-track">
                      <i className="is-danger" style={{ width: `${Math.max(10, Math.round((err.count / maxErr) * 100))}%` }} />
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="rc-sheet rc-card-pad">
            <div className="rc-card-head">
              <h3>{t('rendererNext.runCenter.sourcesHeader')}</h3>
              <span className="rc-muted-note">{t('rendererNext.runCenter.sourcesHint')}</span>
            </div>
            {stats.sources.length === 0 ? (
              <p className="rc-muted-note">{t('rendererNext.runCenter.noDistribution')}</p>
            ) : (
              <div className="rc-bar-list">
                {stats.sources.map(src => (
                  <div key={src.kind} className="rc-bar-item is-static">
                    <div className="rc-bar-item-head">
                      <span>{src.label}</span>
                      <span className="rc-tnum">{src.count} ({src.pct}%)</span>
                    </div>
                    <div className="rc-bar-track">
                      <i style={{ width: `${Math.max(6, src.pct)}%` }} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
