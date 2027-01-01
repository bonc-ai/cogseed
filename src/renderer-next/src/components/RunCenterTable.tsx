import { useMemo } from 'react';
import {
  runCenterTaskTitle,
  type BoardTask,
} from '../api/runCenter';
import type { SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { LiveClock } from './RunCenterClock';
import { Glyph } from './Icon';
import { TaskActorAvatar, type AgentIdentity } from './RunCenterAvatar';
import {
  formatDuration,
  formatProgressLine,
  formatTaskTime,
  taskStatusLabel,
  taskTone,
} from './RunCenterDetail';
import { Button, Checkbox } from './SharedFormControls';
import { isTaskArchivable } from './runCenterCleanup';
import { WakeApprovals } from './WakeApprovals';

type T = ReturnType<typeof useI18n>['t'];
export type LedgerTab = 'all' | 'running' | 'attention' | 'completed' | 'archived';

function sourceOrEnvLabel(t: T, task: BoardTask, spaceName?: string): { text: string; isBranch?: boolean } {
  if (task.worktreeName) {
    return { text: task.worktreeName.replace(/^cogseed-worktree-/, ''), isBranch: true };
  }
  if (spaceName) return { text: spaceName };
  const map: Record<string, string> = {
    cogseed: 'rendererNext.runCenter.sourceBackground',
    agent: 'rendererNext.runCenter.sourceAssistant',
    'agent-conversation': 'run_center.source_agent-conversation',
    'group-chat': 'rendererNext.runCenter.groupCollaboration',
    'local-cli': 'rendererNext.runCenter.localCli',
    'p3394-gateway': 'run_center.source_p3394-gateway',
  };
  return { text: map[task.sourceKind] ? t(map[task.sourceKind]) : t('rendererNext.runCenter.backgroundTask') };
}

function rowSubtitle(t: T, item: BoardTask, isLive: boolean): { text: string; tone?: 'live' | 'err' | 'warn' } {
  if (isLive) {
    return { text: formatProgressLine(t, item.lastProgress) || t('rendererNext.runCenter.backgroundActive'), tone: 'live' };
  }
  if (item.browser?.phase === 'waiting' || item.browser?.phase === 'manual' || item.browser?.phase === 'expired') {
    return { text: t('rendererNext.runCenter.browserNeeded'), tone: 'warn' };
  }
  if (item.reviewStatus === 'waiting_confirmation' && item.status === 'completed') {
    return { text: t('rendererNext.runCenter.reviewReady'), tone: 'warn' };
  }
  if (item.status === 'failed' && item.errorCode) {
    return { text: t('rendererNext.runCenter.interruptedCode', undefined, { code: item.errorCode }), tone: 'err' };
  }
  const parts: string[] = [];
  if (item.childCount && item.childCount > 0) parts.push(t('rendererNext.runCenter.substepsCount', undefined, { count: item.childCount }));
  if ((item.deliverableCount ?? 0) > 0) parts.push(t('rendererNext.runCenter.outputsCount', undefined, { count: item.deliverableCount ?? 0 }));
  else if (item.libraryArchive?.state === 'archived') parts.push(t('rendererNext.runCenter.kbAutoArchived'));
  else if (item.libraryArchive?.state === 'failed') parts.push(t('rendererNext.runCenter.kbSaveFailed'));
  if (parts.length > 0) return { text: parts.join(' · ') };
  return { text: '' };
}

export function RunCenterTable({
  t,
  allTasks,
  rows,
  counts,
  ledgerTab,
  onTabChange,
  search,
  onSearchChange,
  searchInputRef,
  agentFilter,
  onAgentFilterChange,
  distinctAgents,
  showOrdinaryChats,
  hiddenChatCount,
  onToggleOrdinaryChats,
  clearableAttentionCount,
  confirmClearAttention,
  onRequestClearAttention,
  onCancelClearAttention,
  onConfirmClearAttention,
  archivedCount,
  confirmPurgeArchived,
  onRequestPurgeArchived,
  onCancelPurgeArchived,
  onConfirmPurgeArchived,
  batchBusy,
  selectedTaskId,
  checkedIds,
  onToggleCheck,
  onToggleCheckAll,
  onClearChecks,
  onBatchArchiveSelected,
  onSelectTask,
  onQuickAction,
  rowBusyId,
  agentMap,
  actorNameOf,
  spaces,
  accountGeneration,
  onBoardMutated,
  onPendingWakeCountChange,
  onOpenConversation,
}: {
  t: T;
  allTasks: BoardTask[];
  rows: BoardTask[];
  counts: Record<LedgerTab, number>;
  ledgerTab: LedgerTab;
  onTabChange: (tab: LedgerTab) => void;
  search: string;
  onSearchChange: (val: string) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  agentFilter: string;
  onAgentFilterChange: (val: string) => void;
  distinctAgents: Array<{ id: string; name: string }>;
  showOrdinaryChats: boolean;
  hiddenChatCount: number;
  onToggleOrdinaryChats: () => void;
  clearableAttentionCount: number;
  confirmClearAttention: boolean;
  onRequestClearAttention: () => void;
  onCancelClearAttention: () => void;
  onConfirmClearAttention: () => void;
  archivedCount: number;
  confirmPurgeArchived: boolean;
  onRequestPurgeArchived: () => void;
  onCancelPurgeArchived: () => void;
  onConfirmPurgeArchived: () => void;
  batchBusy: boolean;
  selectedTaskId: string | null;
  checkedIds: ReadonlySet<string>;
  onToggleCheck: (taskId: string) => void;
  onToggleCheckAll: (taskIds: string[], checked: boolean) => void;
  onClearChecks: () => void;
  onBatchArchiveSelected: () => void;
  onSelectTask: (taskId: string) => void;
  onQuickAction: (event: React.MouseEvent, item: BoardTask, action: 'abort' | 'retry' | 'start' | 'archive') => void;
  rowBusyId: string | null;
  agentMap: ReadonlyMap<string, AgentIdentity>;
  actorNameOf: (item: BoardTask) => string;
  spaces: SpaceItem[];
  accountGeneration: { current: number };
  onBoardMutated: () => void;
  onPendingWakeCountChange: (count: number) => void;
  onOpenConversation?: (target: { conversationId: string; agentId?: string; spaceId?: string }) => void;
}) {
  const spaceNameMap = useMemo(() => new Map(spaces.map(s => [s.space_id, s.name])), [spaces]);

  const checkableRowIds = useMemo(
    () => rows.filter(r => r.column !== 'archived' && isTaskArchivable(r)).map(r => r.taskId),
    [rows],
  );
  const allVisibleChecked = checkableRowIds.length > 0 && checkableRowIds.every(id => checkedIds.has(id));

  return (
    <section className="rc-sheet rc-table-sheet" data-rc-ledger>
      {/* Unified Management Toolbar */}
      <div className="rc-tbl-bar">
        <div className="rc-tabs" role="tablist" aria-label={t('rendererNext.runCenter.taskFilter')}>
          {([
            ['all', t('common.all'), counts.all],
            ['running', t('rendererNext.runCenter.inProgress'), counts.running],
            ['attention', t('rendererNext.runCenter.column.pending'), counts.attention],
            ['completed', t('rendererNext.runCenter.column.completed'), counts.completed],
            ['archived', t('rendererNext.runCenter.column.archived'), counts.archived],
          ] as const).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={ledgerTab === key}
              className={`rc-tab${ledgerTab === key ? ' is-active' : ''}${key === 'attention' && count > 0 ? ' is-warn' : ''}`}
              data-run-center-bucket={key}
              onClick={() => onTabChange(key)}
            >
              <span>{label}</span>
              {count > 0 && <em>{count}</em>}
            </button>
          ))}
        </div>

        <div className="rc-tbl-tools">
          {hiddenChatCount > 0 && ledgerTab !== 'archived' && ledgerTab !== 'running' && (
            <button
              type="button"
              className={`rc-filter-chip${showOrdinaryChats ? ' is-on' : ''}`}
              aria-pressed={showOrdinaryChats}
              data-rc-toggle-chats
              onClick={onToggleOrdinaryChats}
            >
              <span>{showOrdinaryChats ? t('rendererNext.runCenter.hideChats') : t('rendererNext.runCenter.includeChats', undefined, { count: hiddenChatCount })}</span>
            </button>
          )}

          {distinctAgents.length > 1 && (
            <select
              className="rc-select"
              aria-label={t('rendererNext.runCenter.agentFilter')}
              value={agentFilter}
              onChange={event => onAgentFilterChange(event.target.value)}
            >
              <option value="">{t('rendererNext.runCenter.allAgents')}</option>
              {distinctAgents.map(agent => (
                <option key={agent.id} value={agent.id}>{agent.name}</option>
              ))}
            </select>
          )}

          {ledgerTab === 'attention' && clearableAttentionCount > 0 && (
            confirmClearAttention ? (
              <div className="rc-inline-confirm">
                <Button role="ghost" size="sm" className="rc-link-btn" disabled={batchBusy}
                  label={t('common.cancel')} onClick={onCancelClearAttention} />
                <Button role="danger" size="sm" className="rc-link-btn is-danger" loading={batchBusy}
                  attrs={{ 'data-run-center-clear-confirm': true }} onClick={onConfirmClearAttention}
                  label={t('rendererNext.runCenter.confirmArchive', undefined, { count: clearableAttentionCount })} />
              </div>
            ) : (
              <button
                type="button"
                className="rc-link-btn"
                data-run-center-clear-attention
                disabled={batchBusy}
                onClick={onRequestClearAttention}
              >
                {t('rendererNext.runCenter.clearOld', undefined, { count: clearableAttentionCount })}
              </button>
            )
          )}

          {ledgerTab === 'archived' && archivedCount > 0 && (
            confirmPurgeArchived ? (
              <div className="rc-inline-confirm">
                <Button role="ghost" size="sm" className="rc-link-btn" disabled={batchBusy}
                  label={t('common.cancel')} onClick={onCancelPurgeArchived} />
                <Button role="danger" size="sm" className="rc-link-btn is-danger" loading={batchBusy}
                  attrs={{ 'data-run-center-purge-confirm': true }} onClick={onConfirmPurgeArchived}
                  label={t('rendererNext.runCenter.confirmPurge', undefined, { count: archivedCount })} />
              </div>
            ) : (
              <button
                type="button"
                className="rc-link-btn is-danger"
                data-run-center-purge-trigger
                disabled={batchBusy}
                onClick={onRequestPurgeArchived}
              >
                {t('rendererNext.runCenter.clearArchive')}
              </button>
            )
          )}

          <label className="rc-search">
            <Glyph name="search" className="ui-icon" />
            <input
              ref={searchInputRef}
              id="run-center-filter-search"
              type="search"
              value={search}
              placeholder={t('rendererNext.runCenter.searchPlaceholder')}
              onChange={event => onSearchChange(event.target.value)}
            />
            {search && (
              <button type="button" className="rc-search-clear" aria-label={t('rendererNext.runCenter.clearSearch')} onClick={() => onSearchChange('')}>
                <Glyph name="x" className="ui-icon" />
              </button>
            )}
          </label>
        </div>
      </div>

      {/* Contextual Batch Action Bar (0px when nothing checked) */}
      {checkedIds.size > 0 && (
        <div className="rc-batch-bar">
          <span>{t('rendererNext.runCenter.selectedTasks', undefined, { count: checkedIds.size })}</span>
          <div className="rc-batch-acts">
            <Button role="ghost" size="sm" className="rc-btn rc-btn--ghost" disabled={batchBusy}
              label={t('rendererNext.runCenter.clearSelection')} onClick={onClearChecks} />
            <button type="button" className="rc-btn rc-btn--primary" disabled={batchBusy} onClick={onBatchArchiveSelected}>
              <Glyph name="archive" className="ui-icon" />
              <span>{t('rendererNext.runCenter.batchArchive')}</span>
            </button>
          </div>
        </div>
      )}

      {/* Single-Source Inline Wake Approvals Strip (0px when empty) */}
      <div className="rc-wake-host" data-rc-urgent-zone>
        <WakeApprovals
          t={t}
          tasks={allTasks}
          accountGeneration={accountGeneration}
          openTask={onSelectTask}
          onDecision={onBoardMutated}
          onCountChange={onPendingWakeCountChange}
        />
      </div>

      {/* Full-Width Structured Management Table */}
      {rows.length === 0 ? (
        <div className="rc-empty">
          <Glyph name={search ? 'search' : 'clipboard-list'} className="ui-icon rc-empty-ico" />
          <p>
            {search
              ? t('rendererNext.runCenter.noSearchMatch', undefined, { query: search })
              : ledgerTab === 'archived'
                ? t('rendererNext.runCenter.noArchived')
                : ledgerTab === 'running'
                  ? t('rendererNext.runCenter.noRunning')
                  : ledgerTab === 'attention'
                    ? t('rendererNext.runCenter.noAttentionRows')
                    : t('rendererNext.runCenter.noLedgerRows')}
          </p>
          {!search && !showOrdinaryChats && hiddenChatCount > 0 && ledgerTab === 'all' && (
            <button type="button" className="rc-link-btn" onClick={onToggleOrdinaryChats}>
              {t('rendererNext.runCenter.showChatHistory', undefined, { count: hiddenChatCount })}
            </button>
          )}
        </div>
      ) : (
        <div className="rc-table-scroll">
          <table className="rc-mgmt-table">
            <thead>
              <tr>
                <th className="rc-col-chk">
                  {checkableRowIds.length > 0 && (
                    <Checkbox
                      id="rc-select-visible"
                      label={t('rendererNext.runCenter.selectVisible')}
                      value={allVisibleChecked}
                      disabled={batchBusy}
                      onChange={checked => onToggleCheckAll(checkableRowIds, checked)}
                    />
                  )}
                </th>
                <th className="rc-col-task">{t('rendererNext.runCenter.goal')}</th>
                <th className="rc-col-actor">{t('rendererNext.runCenter.executor')}</th>
                <th className="rc-col-env">{t('rendererNext.runCenter.sourceEnv')}</th>
                <th className="rc-col-status">{t('rendererNext.runCenter.state')}</th>
                <th className="rc-col-time">{t('rendererNext.runCenter.durationTime')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(item => {
                const tone = taskTone(item);
                const live = item.column !== 'archived' && (item.column === 'running' || item.status === 'running' || item.status === 'queued' || item.status === 'background');
                const duration = live
                  ? <LiveClock startIso={item.executionStartedAt || item.createdAt} />
                  : formatDuration(item.durationMs);
                const actor = actorNameOf(item);
                const envInfo = sourceOrEnvLabel(t, item, item.spaceId ? spaceNameMap.get(item.spaceId) : undefined);
                const sub = rowSubtitle(t, item, live);
                const canArchiveRow = item.column !== 'archived' && isTaskArchivable(item);
                const busy = batchBusy || rowBusyId === item.taskId;
                const isSelected = selectedTaskId === item.taskId;
                const isChecked = checkedIds.has(item.taskId);

                return (
                  <tr
                    key={item.taskId}
                    tabIndex={0}
                    className={`rc-tr${isSelected ? ' is-selected' : ''}${live ? ' is-live' : ''}`}
                    data-run-center-task-id={item.taskId}
                    onClick={() => onSelectTask(item.taskId)}
                    onKeyDown={event => {
                      if (event.target !== event.currentTarget || event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelectTask(item.taskId);
                      }
                    }}
                  >
                    <td className="rc-col-chk" onClick={e => e.stopPropagation()}>
                      {canArchiveRow && (
                        <Checkbox
                          id={`rc-select-${item.taskId}`}
                          label={t('rendererNext.runCenter.selectTask', undefined, { title: runCenterTaskTitle(item, t) })}
                          value={isChecked}
                          disabled={batchBusy || busy}
                          onChange={() => onToggleCheck(item.taskId)}
                        />
                      )}
                    </td>

                    <td className="rc-col-task">
                      <div className="rc-cell-title">
                        <span className={`rc-status-dot${live ? ' is-pulse' : ''}`} data-tone={tone} aria-hidden="true" />
                        <span className="rc-row-title">{runCenterTaskTitle(item, t)}</span>
                        {(item.deliverableCount ?? 0) > 0 && (
                          <span className="rc-file-badge" title={t('rendererNext.runCenter.filesCount', undefined, { count: item.deliverableCount ?? 0 })}>
                            <Glyph name="file-text" className="ui-icon" />
                            <span>{item.deliverableCount}</span>
                          </span>
                        )}
                      </div>
                      <div className={`rc-cell-sub${sub.tone ? ` is-${sub.tone}` : ''}`}>
                        {sub.text && <span>{sub.text}</span>}
                        <span className="rc-cell-sub-compact">
                          {sub.text ? ' · ' : ''}{actor} · {envInfo.text}
                        </span>
                      </div>
                    </td>

                    <td className="rc-col-actor">
                      <div className="rc-actor-cell">
                        <TaskActorAvatar
                          agentId={item.agentId}
                          runtimeKind={item.runtimeKind}
                          agentMap={agentMap}
                          size={22}
                        />
                        <span className="rc-actor-name">{actor}</span>
                      </div>
                    </td>

                    <td className="rc-col-env">
                      <span className={`rc-env-tag${envInfo.isBranch ? ' is-branch' : ''}`} title={envInfo.text}>
                        {envInfo.isBranch && <Glyph name="git-branch" className="ui-icon" />}
                        <span>{envInfo.text}</span>
                      </span>
                    </td>

                    <td className="rc-col-status">
                      <span className="rc-status-pill" data-tone={tone}>
                        {taskStatusLabel(t, item)}
                      </span>
                    </td>

                    <td className="rc-col-time">
                      <div className="rc-time-readout">
                        {duration && <strong className={live ? 'is-live' : ''}>{duration}</strong>}
                        <span>{formatTaskTime(t, item.updatedAt)}</span>
                      </div>
                      <div className="rc-row-hover-acts" onClick={e => e.stopPropagation()}>
                        {live && item.actions?.abort && (
                          <button
                            type="button"
                            className="rc-row-act is-danger"
                            disabled={busy}
                            onClick={e => onQuickAction(e, item, 'abort')}
                          >
                            {t('common.stop')}
                          </button>
                        )}
                        {!live && item.actions?.start && (
                          <button
                            type="button"
                            className="rc-row-act"
                            disabled={busy}
                            onClick={e => onQuickAction(e, item, 'start')}
                          >
                            {t('rendererNext.runCenter.start')}
                          </button>
                        )}
                        {!live && item.actions?.retry && (
                          <button
                            type="button"
                            className="rc-row-act"
                            disabled={busy}
                            onClick={e => onQuickAction(e, item, 'retry')}
                          >
                            {t('common.retry')}
                          </button>
                        )}
                        {item.conversationId && onOpenConversation && (
                          <button
                            type="button"
                            className="rc-row-icon-act"
                            title={t('rendererNext.runCenter.openHistory')}
                            aria-label={t('rendererNext.runCenter.openHistory')}
                            onClick={e => {
                              e.stopPropagation();
                              onOpenConversation({
                                conversationId: item.conversationId!,
                                agentId: item.agentId,
                                spaceId: item.spaceId,
                              });
                            }}
                          >
                            <Glyph name="message-square" className="ui-icon" />
                          </button>
                        )}
                        {canArchiveRow && (
                          <button
                            type="button"
                            className="rc-row-icon-act"
                            title={t('rendererNext.runCenter.archiveShort')}
                            aria-label={t('rendererNext.runCenter.archiveShort')}
                            disabled={busy}
                            onClick={e => onQuickAction(e, item, 'archive')}
                          >
                            <Glyph name="archive" className="ui-icon" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
