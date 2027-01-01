import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button, Checkbox, Field } from './SharedFormControls';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import type { useI18n } from '../i18n';
import { createAutoTaskFromTemplate, type AutoTask, type AutoTaskSchedule } from '../api/auto';
import {
  installPackagedTaskTemplateRefs, listTaskTemplateSummaries, readTaskTemplate, resolveTaskTemplateRefs,
  type TaskTemplateSummary, type HubTaskTemplate,
} from '../api/taskTemplates';
import { installHubWorkspaceRef } from '../api/workspaceTemplates';
import { templateDependencyInstallKind } from '../api/templateDependencies';
import {
  deleteTaskUseToken, jumpTaskUseToken, stripTaskUseTokens, taskBodyMessageParts, taskBodyRefs,
  taskTemplateBody,
} from '../taskTemplateBody';
import './hub-task-templates.css';

type T = ReturnType<typeof useI18n>['t'];
type ScheduleKind = 'daily' | 'weekly' | 'monthly' | 'one_time';
type LoadState = 'loading' | 'ready' | 'error' | 'signed-out' | 'hidden';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function catalogErrorText(code: string | undefined, t: T): string {
  if (code === 'offline') return t('auto.hub_offline', '网络不可用，暂时无法获取平台任务模板。');
  if (code === 'forbidden') return t('auto.hub_forbidden', '没有权限获取平台任务模板。');
  return t('auto.hub_error', '暂时无法获取平台任务模板，内置示例照常可用。');
}

function detailErrorText(code: string | undefined, t: T): string {
  if (code === 'not_found' || code === 'disabled') return t('auto.hub_tpl_gone', '该模板已下架。');
  if (code === 'invalid_template') return t('auto.hub_tpl_invalid', '当前客户端无法使用这个模板，请更新客户端。');
  if (code === 'offline') return t('auto.hub_offline', '网络不可用，暂时无法获取平台任务模板。');
  return t('auto.hub_template_failed', '这个模板暂时打不开，请稍后再试。');
}

function displayText(tpl: Pick<HubTaskTemplate, 'fill_ins'>, value: string): string {
  const labels = new Map(tpl.fill_ins.map(item => [item.id, item.label_zh]));
  return value.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (_, id: string) => `【${labels.get(id) || id}】`);
}

function firstRemainingFill(tpl: HubTaskTemplate, content: string): { index: number; label: string } | null {
  const declared = new Set(tpl.fill_ins.map(item => item.label_zh));
  const pattern = /【([^】]+)】/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content))) {
    if (declared.has(match[1])) return { index: match.index, label: match[1] };
  }
  return null;
}

function padTime(value: number): string {
  return String(value).padStart(2, '0');
}

function scheduleDefaults(template: HubTaskTemplate) {
  const s = template.schedule;
  if (s.type === 'daily' || s.type === 'weekly' || s.type === 'monthly') {
    return { kind: s.type, time: `${padTime(s.hour)}:${padTime(s.minute)}` };
  }
  return { kind: 'one_time', time: '09:00' };
}

export function HubTaskTemplates({ t, accountGeneration, onCreated }: {
  t: T;
  accountGeneration: { current: number };
  onCreated: (task: AutoTask) => void;
}) {
  const [state, setState] = useState<LoadState>('loading');
  const [items, setItems] = useState<TaskTemplateSummary[]>([]);
  const [fromCache, setFromCache] = useState(false);
  const [error, setError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [active, setActive] = useState<TaskTemplateSummary | null>(null);

  useEffect(() => {
    let cancelled = false;
    const generation = accountGeneration.current;
    setState('loading');
    setError('');
    void listTaskTemplateSummaries().then((response) => {
      if (cancelled || generation !== accountGeneration.current) return;
      if (response.hidden) {
        setState('hidden');
        return;
      }
      setFromCache(Boolean(response.from_cache));
      if (response.signed_out) {
        setItems([]);
        setState('signed-out');
        return;
      }
      setItems(response.items);
      if (!response.ok) {
        setError(catalogErrorText(response.error, t));
        setState('error');
        return;
      }
      setState('ready');
    }).catch((cause) => {
      if (cancelled || generation !== accountGeneration.current) return;
      setError(errorText(cause));
      setState('error');
    });
    return () => { cancelled = true; };
  }, [accountGeneration, reloadToken, t]);

  if (state === 'hidden') return null;
  if (state === 'loading') {
    return <p className="hub-task-template-note" role="status" data-hub-task-status="loading">
      {t('auto.hub_loading', '正在读取平台任务模板…')}
    </p>;
  }
  if (state === 'signed-out') {
    return <p className="hub-task-template-note" data-hub-task-status="signed-out">
      {t('auto.hub_login_hint', '登录后查看更多平台任务模板；内置示例照常可用。')}
    </p>;
  }
  if (state === 'error') {
    return <div className="hub-task-template-note" role="alert" data-hub-task-status="error">
      <p>{error}</p>
      {fromCache && <p>{t('auto.hub_cached_with_reason', '{reason} 下面是上次获取到的平台任务模板。', { reason: error })}</p>}
      <Button size="sm" label={t('rendererNext.retry', '重试')} attrs={{ 'data-hub-task-retry': '' }}
        onClick={() => setReloadToken(value => value + 1)} />
    </div>;
  }
  if (!items.length) {
    return <p className="hub-task-template-note" data-hub-task-status="empty">
      {t('auto.hub_empty', '暂时没有平台任务模板。')}
    </p>;
  }
  return (
    <div className="hub-task-templates" data-hub-task-templates>
      {fromCache && <p className="hub-task-template-note" data-hub-task-cached>{t('auto.hub_cached', '当前显示的是上次获取的平台任务模板。')}</p>}
      <ul className="hub-task-template-list">
        {items.map(item => (
          <li key={item.template_id}>
            <button type="button" className="auto-template-action" data-hub-task-template={item.template_id}
              disabled={!item.creatable} onClick={() => setActive(item)}>
              <span className="auto-template-icon"><Icon name="list-ordered" /></span>
              <span className="auto-template-copy">
                <strong>{item.name}</strong>
                {item.summary && <span>{item.summary}</span>}
                {item.blocked_reason && <small>
                  {item.blocked_reason === 'client_too_old'
                    ? t('auto.tpl_client_too_old', '这个模板需要更新客户端后才能使用。')
                    : t('auto.hub_unusable', '暂不可用')}
                </small>}
              </span>
              <Icon name="chevron-right" />
            </button>
          </li>
        ))}
      </ul>
      {active && <HubTaskTemplateDialog t={t} summary={active} onClose={() => setActive(null)}
        onCreated={(task) => { setActive(null); onCreated(task); }} />}
    </div>
  );
}

function HubTaskTemplateDialog({ t, summary, onClose, onCreated }: {
  t: T;
  summary: TaskTemplateSummary;
  onClose: () => void;
  onCreated: (task: AutoTask) => void;
}) {
  const formId = useId();
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [detail, setDetail] = useState<Extract<Awaited<ReturnType<typeof readTaskTemplate>>, { ok: true }> | null>(null);
  const [loadError, setLoadError] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [kind, setKind] = useState<ScheduleKind>('daily');
  const [time, setTime] = useState('09:00');
  const [weekday, setWeekday] = useState('1');
  const [monthDay, setMonthDay] = useState('1');
  const [date, setDate] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [unavailableRefs, setUnavailableRefs] = useState<Array<{ label: string; state: string; installable: boolean }>>([]);
  const [skipUnavailable, setSkipUnavailable] = useState(false);
  const [installMissing, setInstallMissing] = useState(false);
  const writing = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setUnavailableRefs([]);
    setSkipUnavailable(false);
    setInstallMissing(false);
    setError('');
    void readTaskTemplate(summary.template_id).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setLoadError(detailErrorText(result.error, t));
        setState('error');
        return;
      }
      if (!result.creatable || result.blocked_reason) {
        setLoadError(result.blocked_reason === 'client_too_old'
          ? t('auto.tpl_client_too_old', '这个模板需要更新客户端后才能使用。')
          : result.blocked_reason === 'content_too_long'
            ? t('auto.tpl_too_long', '模板内容超过可保存的长度，暂时无法创建。')
            : detailErrorText(result.blocked_reason, t));
        setState('error');
        return;
      }
      const template = result.template;
      const defaults = scheduleDefaults(template);
      setDetail(result);
      setTitle(displayText(template, template.title));
      setContent(taskTemplateBody(displayText(template, template.content), template.skills, (kind, id) =>
        kind === 'agent'
          ? t('agents.use_label', '智能体：{agent}', { agent: id })
          : t('skills.use_label', '技能：{skill}', { skill: id })));
      setKind(defaults.kind as ScheduleKind);
      setTime(defaults.time);
      if (template.schedule.type === 'weekly') setWeekday(String(template.schedule.weekday));
      if (template.schedule.type === 'monthly') setMonthDay(String(template.schedule.day));
      setState('ready');
    }).catch((cause) => {
      if (cancelled) return;
      setLoadError(errorText(cause));
      setState('error');
    });
    return () => { cancelled = true; };
  }, [summary.template_id, t]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writing.current || !detail || !detail.creatable) return;
    const template = detail.template;
    // FR-038: the tags are part of the content text. Whatever is still in the
    // textarea at save time — not the template's original list — decides both
    // the persisted message parts and the pre-execution requirements.
    const bodyText = stripTaskUseTokens(content);
    const selectedSkills = taskBodyRefs(content, template.skills);
    // Use the raw editor value for the index so the range includes any leading inline tag.
    const left = firstRemainingFill(template, content);
    if (left) {
      setError(t('auto.fill_required', '请先补全「{label}」再创建。', { label: left.label }));
      const field = document.querySelector<HTMLTextAreaElement>('[data-hub-task-content]');
      field?.focus();
      field?.setSelectionRange(left.index, left.index + left.label.length + 2);
      return;
    }
    const [hour, minute] = time.split(':').map(Number);
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      setError(t('auto.pick_date', '请选择任务日期。'));
      return;
    }
    let schedule: AutoTaskSchedule;
    if (kind === 'daily') schedule = { type: 'daily', hour, minute };
    else if (kind === 'weekly') schedule = { type: 'weekly', weekday: Number(weekday), hour, minute };
    else if (kind === 'monthly') schedule = { type: 'monthly', day: Number(monthDay), hour, minute };
    else {
      if (!date) {
        setError(t('auto.pick_date', '请选择任务日期。'));
        document.querySelector<HTMLInputElement>('[data-hub-task-date]')?.focus();
        return;
      }
      const [year, month, day] = date.split('-').map(Number);
      const at = new Date(year, month - 1, day, hour, minute, 0, 0);
      if (!Number.isFinite(at.getTime()) || at.getTime() <= Date.now()) {
        setError(t('auto.pick_future_date', '请选择一个将来的时间。'));
        document.querySelector<HTMLInputElement>('[data-hub-task-date]')?.focus();
        return;
      }
      schedule = { type: 'one_time', at: at.toISOString() };
    }
    writing.current = true;
    setSaving(true);
    setError('');
    try {
      const refs = [
        ...(template.execution_agent ? [template.execution_agent] : []),
        ...selectedSkills,
      ];
      let resolved = refs.length ? await resolveTaskTemplateRefs(refs) : [];
      let unresolved = resolved.filter(item => item.state !== 'ready');
      const installable = unresolved.filter(item => templateDependencyInstallKind(item) !== null);
      if (installMissing && installable.length > 0) {
        try {
          const packaged = installable.filter(item => templateDependencyInstallKind(item) === 'packaged');
          if (packaged.length > 0) await installPackagedTaskTemplateRefs(packaged.map(item => item.ref));
          for (const item of installable.filter(row => templateDependencyInstallKind(row) === 'hub')) {
            await installHubWorkspaceRef(item.ref, () => {});
          }
          resolved = await resolveTaskTemplateRefs(refs);
          unresolved = resolved.filter(item => item.state !== 'ready');
        } catch (cause) {
          setError(t('auto.install_missing_failed', '安装缺失项失败：{reason}', { reason: errorText(cause) }));
          return;
        }
      }
      if (unresolved.length > 0 && !skipUnavailable) {
        setUnavailableRefs(unresolved.map(item => ({
          label: `${item.ref.kind} · ${item.ref.id}`,
          state: item.state,
          installable: templateDependencyInstallKind(item) !== null,
        })));
        setError(unresolved.some(item => item.state === 'unknown')
          ? t('auto.req_unknown_client', '这个模板用到当前客户端不认识的能力，请更新客户端后再试。')
          : t('auto.req_unavailable', '这个模板需要的智能体或技能现在不可用。'));
        return;
      }
      if (unresolved.length === 0) setUnavailableRefs([]);
      const isReady = (ref: { source: string; kind: string; id: string }) => resolved.some(item =>
        item.state === 'ready' && item.ref.source === ref.source
        && item.ref.kind === ref.kind && item.ref.id === ref.id);
      const usableAgent = template.execution_agent && isReady(template.execution_agent)
        ? template.execution_agent : null;
      const usableSkills = selectedSkills.filter(isReady);
      const task = await createAutoTaskFromTemplate({
        title: title.trim(),
        content: bodyText.trim(),
        messageParts: taskBodyMessageParts(content),
        schedule,
        recipient: usableAgent
          ? { kind: 'agent', id: usableAgent.id, name: usableAgent.id }
          : { kind: 'commander' },
        templateOrigin: {
          template_id: template.template_id,
          version: template.version,
          request_id: globalThis.crypto.randomUUID(),
        },
        requirements: {
          ...(usableAgent ? { agent: usableAgent } : {}),
          skills: usableSkills,
        },
      });
      if (mounted.current) onCreated(task);
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      writing.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <ContactsDialog title={t('auto.create_section_title', '新建自动化任务')}
      description={summary.name}
      onClose={() => { if (!writing.current) onClose(); }}
      initialFocus="[data-hub-task-title]"
      footer={<>
        <Button disabled={saving} onClick={onClose} label={t('common.cancel', '取消')} />
        <Button submitForm={formId} role="primary" attrs={{ 'data-hub-task-submit': '' }}
          disabled={saving || state !== 'ready' || !detail?.creatable}
          label={saving ? t('rendererNext.auto.toggleBusy', '正在提交…') : t('auto.save_btn', '保存')} />
      </>}>
      {state === 'loading' && <p role="status" data-hub-task-loading>{t('common.loading', '加载中…')}</p>}
      {state === 'error' && <p className="plugin-install-error" role="alert" data-hub-task-error>{loadError}</p>}
      {state === 'ready' && detail && (
        <form id={formId} className="bot-workspace-form auto-template-form" data-hub-task-form
          onSubmit={event => { void save(event); }}>
          {detail.risk.length > 0 && (
            <p className="hub-task-risk" data-hub-task-risk>
              {t('auto.hub_risk', '模板里有 {count} 处内容需要留意：', { count: detail.risk.length })}
              {detail.risk.slice(0, 3).map(item => `「${item.text}」`).join('')}
            </p>
          )}
          <label>{t('auto.title_label', '标题（可选）')}
            <Field id={formId + '-title'} value={title} onChange={setTitle} disabled={saving}
              attrs={{ 'data-hub-task-title': '' }} />
          </label>
          <label>{t('auto.content_label', '任务内容')}
            <span
              onKeyDown={(event) => {
                const field = event.target as HTMLTextAreaElement;
                if (field?.tagName !== 'TEXTAREA' || field.disabled || field.value !== content) return;
                if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
                  && (event.key === 'Backspace' || event.key === 'Delete')) {
                  const next = deleteTaskUseToken(
                    content, field.selectionStart, field.selectionEnd,
                    event.key === 'Delete' ? 'forward' : 'backward',
                  );
                  if (next) {
                    event.preventDefault();
                    setContent(next.value);
                    setError('');
                    requestAnimationFrame(() => field.setSelectionRange(next.caret, next.caret));
                  }
                  return;
                }
                if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
                  && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
                  && field.selectionStart === field.selectionEnd) {
                  const caret = jumpTaskUseToken(content, field.selectionStart, event.key === 'ArrowRight' ? 'forward' : 'backward');
                  if (caret !== null) {
                    event.preventDefault();
                    field.setSelectionRange(caret, caret);
                  }
                }
              }}>
              <Field id={formId + '-content'} kind="textarea" value={content} onChange={setContent} disabled={saving} required
                attrs={{ 'data-hub-task-content': '', rows: 5, 'aria-describedby': formId + '-content-hint' }} />
            </span>
          </label>
          {detail.template.skills.length > 0 && (
            <p id={formId + '-content-hint'} className="hub-task-template-note" data-hub-task-inline-tags>
              {t('auto.hub_inline_tags_hint', '任务内容里的智能体 / 技能标签可像文字一样删除；保存时以仍留在正文里的标签为准。')}
            </p>
          )}
          <label>{t('auto.freq_label', '频率')}
            <Field id={formId + '-kind'} kind="select" value={kind} disabled={saving}
              ariaLabel={t('auto.freq_label', '频率')}
              attrs={{ 'data-hub-task-kind': '' }}
              options={[
                { value: 'daily', label: t('auto.freq_daily', '每天') },
                { value: 'weekly', label: t('auto.freq_weekly', '每周') },
                { value: 'monthly', label: t('auto.freq_monthly', '每月') },
                { value: 'one_time', label: t('auto.freq_one_time', '不重复') },
              ]}
              onChange={next => setKind(next as ScheduleKind)} />
          </label>
          {kind === 'weekly' && (
            <label>{t('auto.weekday_label', '星期')}
              <Field id={formId + '-weekday'} kind="select" value={weekday} disabled={saving}
                ariaLabel={t('auto.weekday_label', '星期')}
                attrs={{ 'data-hub-task-weekday': '' }}
                options={[0, 1, 2, 3, 4, 5, 6].map(value => ({
                  value: String(value), label: t(`auto.weekday.${value}`, String(value)),
                }))}
                onChange={setWeekday} />
            </label>
          )}
          {kind === 'monthly' && (
            <label>{t('auto.day_label', '日期')}
              <Field id={formId + '-day'} value={monthDay} onChange={setMonthDay} disabled={saving}
                attrs={{ 'data-hub-task-day': '', inputMode: 'numeric' }} />
            </label>
          )}
          {kind === 'one_time' && (
            <label>{t('auto.date_label', '日期')}
              <Field id={formId + '-date'} value={date} onChange={setDate} disabled={saving}
                placeholder="YYYY-MM-DD" attrs={{ 'data-hub-task-date': '' }} />
            </label>
          )}
          <label>{t('auto.time_label', '时间')}
            <Field id={formId + '-time'} type="time" value={time} onChange={setTime} disabled={saving} required
              attrs={{ 'data-hub-task-time': '' }} />
          </label>
          {error && <p className="plugin-install-error" role="alert" data-hub-task-form-error>{error}</p>}
          {unavailableRefs.length > 0 && (
            <div className="hub-task-unavailable" data-hub-task-unavailable>
              <ul>{unavailableRefs.map((item, index) => (
                <li key={`${item.label}-${index}`}>{item.label} — {item.state}</li>
              ))}</ul>
              {unavailableRefs.some(item => item.installable) && (
                <label className="hub-task-unavailable-consent">
                  <Checkbox id={formId + '-install-missing'}
                    label={t('auto.install_missing_confirm', '安装缺失的 {count} 项并创建', {
                      count: unavailableRefs.filter(item => item.installable).length,
                    })}
                    value={installMissing}
                    onChange={next => { setInstallMissing(next); if (next) setError(''); }}
                    attrs={{ 'data-hub-task-install-missing': '' }} />
                  <span>{t('auto.install_missing_confirm', '安装缺失的 {count} 项并创建', {
                    count: unavailableRefs.filter(item => item.installable).length,
                  })}</span>
                </label>
              )}
              <label className="hub-task-unavailable-consent">
                <Checkbox id={formId + '-skip-unavailable'}
                  label={t('auto.skip_unavailable_confirm', '不带这些不可用项，仍要创建')}
                  value={skipUnavailable}
                  onChange={next => { setSkipUnavailable(next); if (next) setError(''); }}
                  attrs={{ 'data-hub-task-skip-unavailable': '' }} />
                <span>{t('auto.skip_unavailable_confirm', '不带这些不可用项，仍要创建')}</span>
              </label>
            </div>
          )}
        </form>
      )}
    </ContactsDialog>
  );
}
