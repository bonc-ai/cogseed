import { useCallback, useEffect, useRef, useState } from 'react';
import {
  EDUSEED_PACKAGE, type EduSeedRead, type EduSeedReadResult, type EduSeedStatus,
} from '../../../shared/eduseed-bot-contract';
import { deleteEducationBot, loadEduSeedBot, readEduSeedCourse } from '../api/eduseedBot';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { SharedTabs } from './SharedPageParts';
import { SharedButton } from './SharedFormControls';
import { Icon } from './Icon';
import './eduseed-bot.css';

type T = ReturnType<typeof useI18n>['t'];
type Tab = 'challenges' | 'submissions' | 'dashboard';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function readForTab(tab: Tab): EduSeedRead {
  if (tab === 'submissions') return { action: 'list-my-submissions' };
  if (tab === 'dashboard') return { action: 'get-dashboard' };
  return { action: 'list-challenges' };
}

function readMatchesTab(input: EduSeedRead, tab: Tab): boolean {
  if (tab === 'submissions') return input.action === 'list-my-submissions' || input.action === 'get-evaluation';
  if (tab === 'dashboard') return input.action === 'get-dashboard';
  return input.action === 'list-challenges' || input.action === 'get-challenge';
}

const STATUS_META: Record<string, { labelKey: string; fallback: string; tone?: 'success' | 'attention' | 'critical' }> = {
  published: { labelKey: 'eduseed.bot.status.published', fallback: '已发布', tone: 'success' },
  accepted: { labelKey: 'eduseed.bot.status.accepted', fallback: '已通过', tone: 'success' },
  checked: { labelKey: 'eduseed.bot.status.checked', fallback: '已检查', tone: 'success' },
  needs_revision: { labelKey: 'eduseed.bot.status.needs_revision', fallback: '需修改', tone: 'attention' },
  submitted: { labelKey: 'eduseed.bot.status.submitted', fallback: '已提交', tone: 'attention' },
  pending: { labelKey: 'eduseed.bot.status.pending', fallback: '待处理', tone: 'attention' },
  rejected: { labelKey: 'eduseed.bot.status.rejected', fallback: '未通过', tone: 'critical' },
  returned: { labelKey: 'eduseed.bot.status.returned', fallback: '已退回', tone: 'attention' },
};

function formatDate(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function StatusChip({ label, tone }: { label: string; tone?: 'brand' | 'muted' }) {
  return <span className={`eduseed-chip${tone === 'brand' ? ' is-brand' : ''}`}>{label}</span>;
}

function StatusPill({ value, t }: { value?: string; t: T }) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const meta = STATUS_META[raw.toLowerCase().replace(/[\s-]+/g, '_')];
  return <span className={`ui-status-pill${meta?.tone ? ` ui-status-pill--${meta.tone}` : ''}`}>
    {meta ? t(meta.labelKey, meta.fallback) : raw}
  </span>;
}

function EduSeedResults({ result, t, onRead }: {
  result: EduSeedReadResult;
  t: T;
  onRead: (input: EduSeedRead) => void;
}) {
  if (result.action === 'list-challenges') {
    return result.challenges.length ? <ul className="eduseed-rows" data-eduseed-list="challenges">
      {result.challenges.map(row => <li key={row.challenge_id} className="eduseed-row">
        <div className="eduseed-row-main">
          <strong>{row.title}</strong>
          <span className="eduseed-row-meta">
            {row.deadline && <span className="eduseed-row-date">
              <Icon name="clock" />{formatDate(row.deadline)}
            </span>}
            {row.status && <StatusPill value={row.status} t={t} />}
          </span>
        </div>
        <SharedButton role="ghost" size="sm" iconEnd="chevron-right" label={t('eduseed.bot.details', '查看挑战')}
          attrs={{ 'data-eduseed-challenge': row.challenge_id }}
          onClick={() => onRead({ action: 'get-challenge', challengeId: row.challenge_id })} />
      </li>)}
    </ul> : <p className="state-row eduseed-empty">{t('eduseed.bot.empty', '平台暂未返回记录。')}</p>;
  }
  if (result.action === 'get-challenge') {
    const { challenge } = result;
    return <article className="eduseed-detail" data-eduseed-list="challenge">
      <div className="eduseed-detail-top">
        <SharedButton role="ghost" size="sm" icon="chevron-left" label={t('eduseed.bot.back', '返回')}
          attrs={{ 'data-eduseed-back': '' }}
          onClick={() => onRead({ action: 'list-challenges' })} />
      </div>
      <header className="eduseed-detail-head">
        <h3>{challenge.title}</h3>
        {challenge.deadline && <StatusChip label={`${t('eduseed.bot.deadline', '截止')} ${formatDate(challenge.deadline)}`} />}
      </header>
      {(['brief', 'objective', 'deliverables', 'rubric'] as const).map(key => challenge[key] && <section key={key} className="eduseed-section">
        <h4>{t(`eduseed.bot.field.${key}`, key)}</h4>
        <p>{challenge[key]}</p>
      </section>)}
    </article>;
  }
  if (result.action === 'list-my-submissions') {
    return result.submissions.length ? <ul className="eduseed-rows" data-eduseed-list="submissions">
      {result.submissions.map(row => <li key={row.submission_id} className="eduseed-row">
        <div className="eduseed-row-main">
          <strong>{row.project_title || row.submission_id}</strong>
          <span className="eduseed-row-meta">
            {(row.status || row.task_state) && <StatusPill value={row.status || row.task_state} t={t} />}
            <code>{row.submission_id}</code>
          </span>
        </div>
        <SharedButton role="ghost" size="sm" iconEnd="chevron-right" label={t('eduseed.bot.evaluation', '查看评阅')}
          onClick={() => onRead({ action: 'get-evaluation', submissionId: row.submission_id })} />
      </li>)}
    </ul> : <p className="state-row eduseed-empty">{t('eduseed.bot.empty', '平台暂未返回记录。')}</p>;
  }
  if (result.action === 'get-dashboard') {
    return <dl className="eduseed-stats" data-eduseed-list="dashboard">
      {Object.entries(result.stats).map(([key, value]) => <div key={key} className="eduseed-stat">
        <dt>{t(`eduseed.bot.stat.${key}`, key)}</dt><dd>{value}</dd>
      </div>)}
    </dl>;
  }
  if (result.action === 'get-task') {
    return <p role="status" className="eduseed-task">{t('eduseed.bot.taskStatus', '平台状态 {status}', { status: result.status })}</p>;
  }
  const evaluation = result.evaluation;
  return evaluation ? <article className="eduseed-detail" data-eduseed-list="evaluation">
    <div className="eduseed-detail-top">
      <SharedButton role="ghost" size="sm" icon="chevron-left" label={t('eduseed.bot.back', '返回')}
        attrs={{ 'data-eduseed-back': '' }}
        onClick={() => onRead({ action: 'list-my-submissions' })} />
    </div>
    <header className="eduseed-detail-head">
      <h3>{t('eduseed.bot.evaluation', '查看评阅')}</h3>
      {(evaluation.score_total ?? evaluation.score) !== undefined && <span className="eduseed-score">
        {evaluation.score_total ?? evaluation.score}
      </span>}
    </header>
    {(evaluation.feedback || evaluation.suggestions || evaluation.summary) && <section className="eduseed-section">
      <p>{evaluation.feedback || evaluation.suggestions || evaluation.summary}</p>
    </section>}
  </article> : <p className="state-row eduseed-empty">{t('eduseed.bot.empty', '平台暂未返回记录。')}</p>;
}

export function EduSeedBot({ t, accountGeneration, targetId, onManagePlugin, onRemoved }: {
  t: T; accountGeneration: { current: number }; targetId?: string;
  onManagePlugin: () => void; onRemoved: (id: string) => void;
}) {
  const [status, setStatus] = useState<EduSeedStatus>();
  const [result, setResult] = useState<EduSeedReadResult>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>();
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string }>();
  const revision = useRef(0);
  const inFlight = useRef(false);
  const tabRef = useRef<Tab | undefined>(undefined);
  const lastRead = useRef<EduSeedRead | undefined>(undefined);
  tabRef.current = tab;

  const refresh = useCallback(async () => {
    const operation = ++revision.current;
    const account = accountGeneration.current;
    try {
      const next = await loadEduSeedBot();
      if (operation === revision.current && account === accountGeneration.current) setStatus(next);
    } catch (cause) {
      if (operation === revision.current && account === accountGeneration.current) setError(message(cause));
    }
  }, [accountGeneration]);

  useEffect(() => {
    void refresh();
    const reset = () => {
      setStatus(undefined);
      setResult(undefined);
      setError('');
      setTab(undefined);
      lastRead.current = undefined;
      void refresh();
    };
    const off = window.cogseed?.onPushEvent?.('packages:auth-changed', (event) => {
      if (event.name && event.name !== EDUSEED_PACKAGE) return;
      reset();
    });
    const offLifecycle = window.cogseed?.onPushEvent?.('packages:eduseed-bot-changed', reset);
    return () => { revision.current++; off?.(); offLifecycle?.(); };
  }, [refresh]);

  const doWork = useCallback(async <TResult,>(work: () => Promise<TResult>, accept: (value: TResult) => void) => {
    if (inFlight.current) return;
    inFlight.current = true;
    const scope = revision.current;
    const account = accountGeneration.current;
    const current = () => scope === revision.current && account === accountGeneration.current;
    setBusy(true);
    setError('');
    try {
      const value = await work();
      if (current()) accept(value);
    } catch (cause) {
      if (current()) {
        // A failed read must not leave the previous successful result on screen:
        // the empty state below would then present stale data as the latest answer.
        setResult(undefined);
        lastRead.current = undefined;
        setError(message(cause));
      }
    } finally {
      inFlight.current = false;
      if (account === accountGeneration.current) setBusy(false);
    }
  }, [accountGeneration]);

  const refreshWorkbench = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const operation = ++revision.current;
    const account = accountGeneration.current;
    const current = () => operation === revision.current && account === accountGeneration.current;
    setBusy(true);
    setError('');
    try {
      const next = await loadEduSeedBot();
      if (!current()) return;
      setStatus(next);
      const nextBot = next.bot;
      const nextReady = nextBot?.state === 'ready' && (!targetId || targetId === nextBot.id);
      if (!nextReady) {
        setResult(undefined);
        lastRead.current = undefined;
        return;
      }
      const allowed: Tab[] = next.role === 'teacher'
        ? ['dashboard']
        : next.role === 'admin'
          ? ['challenges']
          : ['challenges', 'submissions'];
      const visibleTab = tabRef.current;
      const nextTab: Tab = visibleTab && allowed.includes(visibleTab)
        ? visibleTab
        : next.role === 'teacher' ? 'dashboard' : 'challenges';
      if (nextTab !== visibleTab) setTab(nextTab);
      const previous = lastRead.current;
      const input = previous && readMatchesTab(previous, nextTab) ? previous : readForTab(nextTab);
      const value = await readEduSeedCourse(nextBot.id, input);
      if (!current()) return;
      if (tabRef.current === nextTab || tabRef.current === undefined) setResult(value);
    } catch (cause) {
      if (current()) {
        setResult(undefined);
        lastRead.current = undefined;
        setError(message(cause));
      }
    } finally {
      inFlight.current = false;
      if (account === accountGeneration.current) setBusy(false);
    }
  }, [accountGeneration, targetId]);

  const bot = status?.bot;
  const ready = bot?.state === 'ready' && (!targetId || targetId === bot.id);
  const readTab: Tab = status?.role === 'teacher' ? 'dashboard' : 'challenges';
  const run = useCallback((input: EduSeedRead) => {
    if (!ready) return;
    void doWork(() => readEduSeedCourse(bot.id, input), (value) => {
      lastRead.current = input;
      setResult(value);
    });
  }, [bot, ready, doWork]);
  const loadTab = useCallback((next: Tab) => {
    run(readForTab(next));
  }, [run]);
  const selectTab = (next: Tab) => {
    setError('');
    setTab(next);
    setResult(undefined);
    loadTab(next);
  };

  // 打开面板时自动加载第一个只读页签，避免空白。
  useEffect(() => {
    if (!ready || tab) return;
    setTab(readTab);
    loadTab(readTab);
  }, [ready, tab, readTab, loadTab]);

  async function removeBot() {
    if (!deleteTarget || inFlight.current) return;
    const account = accountGeneration.current;
    const id = deleteTarget.id;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await deleteEducationBot(id);
      if (account !== accountGeneration.current) return;
      setStatus(next);
      setDeleteTarget(undefined);
      onRemoved(id);
    } catch (cause) {
      if (account === accountGeneration.current) setError(message(cause));
    } finally {
      inFlight.current = false;
      if (account === accountGeneration.current) setBusy(false);
    }
  }

  const title = bot && bot.state !== 'recycled' ? bot.name : t('eduseed.bot.title', '教育 BOT');
  const boardSubtitle = status?.role === 'teacher'
    ? t('eduseed.bot.boardSubtitleTeacher', '班级与课程进度看板。')
    : status?.role === 'admin'
      ? t('eduseed.bot.boardSubtitleAdmin', '课程挑战看板。')
      : t('eduseed.bot.boardSubtitle', '课程挑战与提交记录看板。');
  const tabs: Array<{ value: Tab; label: string; attrs?: Record<string, string> }> = status?.role === 'teacher'
    ? [
      { value: 'dashboard', label: t('eduseed.bot.dashboard', '班级进度'), attrs: { 'data-eduseed-read': 'dashboard' } },
    ]
    : status?.role === 'admin'
      ? [
        { value: 'challenges', label: t('eduseed.bot.challenges', '课程挑战'), attrs: { 'data-eduseed-read': 'challenges' } },
      ]
      : [
        { value: 'challenges', label: t('eduseed.bot.challenges', '课程挑战'), attrs: { 'data-eduseed-read': 'challenges' } },
        { value: 'submissions', label: t('eduseed.bot.submissions', '我的提交'), attrs: { 'data-eduseed-read': 'submissions' } },
      ];
  const activeTab = tab ?? readTab;
  const detailOpen = Boolean(result && (result.action === 'get-challenge' || result.action === 'get-evaluation'));
  const boardIcon = activeTab === 'dashboard' ? 'activity' : activeTab === 'submissions' ? 'clipboard-list' : 'book-open';
  const boardTitle = activeTab === 'dashboard'
    ? t('eduseed.bot.dashboard', '班级进度')
    : activeTab === 'submissions'
      ? t('eduseed.bot.submissions', '我的提交')
      : t('eduseed.bot.challenges', '课程挑战');
  const boardNote = activeTab === 'dashboard'
    ? t('eduseed.bot.dashboardHint', '课程挑战、提交与待评阅进度概览。')
    : activeTab === 'submissions'
      ? t('eduseed.bot.submissionsHint', '查看提交记录、评阅状态与结果。')
      : status?.role === 'student'
        ? t('eduseed.bot.challengesHintStudent', '查看挑战详情；提交项目请直接与教育 BOT 对话。')
        : t('eduseed.bot.challengesHint', '查看平台当前开放的课程挑战。');
  const boardCount = result?.action === 'list-challenges'
    ? result.challenges.length
    : result?.action === 'list-my-submissions'
      ? result.submissions.length
      : undefined;
  const boardHeader = detailOpen ? null : (
    <header className="eduseed-board-head" data-eduseed-board={activeTab}>
      <span className="eduseed-board-icon"><Icon name={boardIcon} /></span>
      <div className="eduseed-board-copy">
        <div className="eduseed-board-title-row">
          <h3>{boardTitle}</h3>
          {boardCount !== undefined && <StatusChip label={t('eduseed.bot.count', '{count} 项', { count: boardCount })} />}
        </div>
        <p>{boardNote}</p>
      </div>
    </header>
  );

  return <section className="module-layout eduseed-bot" data-eduseed-bot aria-labelledby="eduseed-bot-title">
    <div className="eduseed-shell">
      <header className="eduseed-header">
        <div className="eduseed-heading">
          <p className="eyebrow">{t('eduseed.bot.workbench', '教育工作台')}</p>
          <h2 id="eduseed-bot-title">{title}</h2>
          <div className="eduseed-meta">
            {status?.identity && status.role
              ? <>
                <StatusChip tone="brand" label={t(`eduseed.bot.role.${status.role}`, status.role)} />
                <span className="eduseed-meta-id">{status.identity}</span>
                {status.courseId && <span className="eduseed-meta-id">{status.courseId}</span>}
              </>
              : <span className="eduseed-meta-id">{t('eduseed.bot.connectNote', '连接课程平台后，教育 BOT 会按你的学生或教师身份显示操作。')}</span>}
          </div>
          <p className="thread-subtitle eduseed-subtitle">{boardSubtitle}</p>
        </div>
        <div className="eduseed-header-actions">
          <SharedButton role="ghost" label={t('common.refresh', '刷新')} icon="refresh" disabled={busy}
            attrs={{ 'data-eduseed-refresh': '' }}
            onClick={() => void refreshWorkbench()} />
          {ready && <SharedButton role="secondary" label={t('eduseed.bot.connection', '平台授权')}
            onClick={onManagePlugin} />}
        </div>
      </header>

      {error && <p role="alert" className="plugin-install-error eduseed-alert" data-eduseed-error>{error}</p>}

      {status && !ready && <section className="eduseed-card eduseed-state" data-eduseed-state={status.state}>
        <p>{!status.installed ? t('eduseed.bot.missing', '先安装随桌面端提供的 EduSeed 课程客户端。')
          : !status.enabled ? t('eduseed.bot.disabled', 'EduSeed 课程客户端目前已停用。')
            : !status.hubSignedIn ? t('plugins.auth_need_hub_login', '请先登录 CogSeed 账号，再连接课程平台')
              : status.state === 'B' ? t('plugins.auth_state_pending', '请在浏览器完成确认，再回到教育 BOT。')
                : bot?.state === 'deleting' ? t('eduseed.lifecycle.deletePending', '删除还未完成，请在教育 BOT 设置中继续。')
                  : status.state === 'D' ? t('plugins.auth_state_ineligible', '这门课需要合作账号才能使用')
                    : status.connectionId ? t('eduseed.lifecycle.finishInPlugin', '请在 EduSeed 插件详情中完成创建或重新绑定。')
                      : t('eduseed.bot.connectNote', '连接课程平台后，教育 BOT 会按你的学生或教师身份显示操作。')}</p>
        {bot?.state !== 'deleting' && <SharedButton role="primary"
          label={t('eduseed.lifecycle.managePlugin', '前往 EduSeed 插件')} attrs={{ 'data-eduseed-manage-plugin': '' }}
          disabled={busy} onClick={onManagePlugin} />}
      </section>}

      {ready && <>
        {tabs.length > 1 && <SharedTabs label={title} value={activeTab} items={tabs} className="eduseed-tabs"
          onChange={value => selectTab(value as Tab)} />}

        <section className="eduseed-card eduseed-body">
          {boardHeader}
          {busy && <p role="status" className="state-row eduseed-loading">{t('common.loading', '加载中…')}</p>}
          {!busy && result && <div data-eduseed-result={result.action}>
            <EduSeedResults result={result} t={t} onRead={run} />
          </div>}
          {!busy && !result && !error && <p className="state-row eduseed-empty">
            {t('eduseed.bot.empty', '平台暂未返回记录。')}
          </p>}
        </section>
      </>}

      {bot && bot.state !== 'recycled' && bot.state !== 'creating'
        && (!targetId || targetId === bot.id || bot.state === 'deleting') && (
        <details className="eduseed-card eduseed-settings">
          <summary>{t('eduseed.lifecycle.settings', '教育 BOT 设置')}</summary>
          <div className="eduseed-settings-body">
            <p className="eduseed-hint">{t('eduseed.lifecycle.disconnectConfirm', '退出本机绑定后，教育 BOT 将暂停课程读写。BOT 和本地历史会保留。')}</p>
            <SharedButton role="danger" label={t('eduseed.lifecycle.delete', '删除教育 BOT')}
              attrs={{ 'data-eduseed-delete': '' }} disabled={busy} onClick={() => { setError(''); setDeleteTarget(bot); }} />
          </div>
        </details>
      )}

      {deleteTarget && <ContactsDialog title={t('eduseed.lifecycle.delete', '删除教育 BOT')}
        description={t('eduseed.lifecycle.deleteConfirm', '将「{name}」移入回收站，并退出它的本机 EduSeed 绑定。恢复 BOT 后可以重新连接。',
          { name: deleteTarget.name })}
        alert initialFocus="[data-eduseed-delete-cancel]" onClose={() => { if (!inFlight.current) setDeleteTarget(undefined); }}
        footer={<>
          <SharedButton role="secondary" label={t('common.cancel', '取消')} disabled={busy}
            attrs={{ 'data-eduseed-delete-cancel': '' }} onClick={() => setDeleteTarget(undefined)} />
          <SharedButton role="primary" label={t('eduseed.lifecycle.delete', '删除教育 BOT')} disabled={busy}
            attrs={{ 'data-eduseed-delete-confirm': '' }} onClick={() => void removeBot()} />
        </>}>{error && <p role="alert">{error}</p>}</ContactsDialog>}
    </div>
  </section>;
}
