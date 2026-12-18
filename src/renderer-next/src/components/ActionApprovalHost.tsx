import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { localExecMode } from '../api/desktopSettings';
import { Button, Field } from './SharedFormControls';
import {
  localPermission, readPromptMode, respondLocalPermission, type LocalPermission, type ModeChoice,
  bridgePermission, respondBridgePermission, type BridgePermission,
  launchPermission, respondLaunchPermission, type LaunchPermission,
  respondActionApproval, type ApprovalDecision,
} from '../api/actionApproval';
import type { useI18n } from '../i18n';

type T = ReturnType<typeof useI18n>['t'];
type Phase = 'open' | 'submitting' | 'invalid' | 'expired' | 'error';

interface ApprovalRequest {
  request_id: string;
  actor?: string;
  action?: string;
  target?: string;
  target_verbatim?: boolean;
  scope?: string;
  risk?: string;
  reasons?: string[];
  expires_at?: string;
}

interface QueueItem {
  info: ApprovalRequest;
  bridge?: BridgePermission;
  launch?: LaunchPermission;
  local?: LocalPermission;
  expiresAt: number;
}

function approvalKey(item: QueueItem) {
  return (item.local ? 'local:' : item.bridge ? 'bridge:' : item.launch ? 'launch:' : 'action:') + item.info.request_id;
}

function text(value: unknown, fallback: string): string {
  const normalized = String(value ?? '').trim();
  return normalized || fallback;
}

function normalize(value: unknown): QueueItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const info = value as ApprovalRequest;
  if (typeof info.request_id !== 'string' || !info.request_id) return null;
  if (typeof info.target !== 'string' || typeof info.scope !== 'string') return null;
  const expiresAt = Date.parse(String(info.expires_at || ''));
  return Number.isFinite(expiresAt) && expiresAt > Date.now() ? { info, expiresAt } : null;
}

export function ActionApprovalHost({ t, lang, accountGeneration }: {
  t: T;
  lang: string;
  accountGeneration: { current: number };
}) {
  const [current, setCurrent] = useState<QueueItem | null>(null);
  const [phase, setPhase] = useState<Phase>('open');
  const currentRef = useRef<QueueItem | null>(null);
  const inFlight = useRef<QueueItem | null>(null);
  const queueRef = useRef<QueueItem[]>([]);
  const completed = useRef(new Set<string>());
  const mounted = useRef(true);
  const originFocus = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const dialogOpen = current !== null;

  const restoreFocus = useCallback(() => {
    const target = originFocus.current;
    originFocus.current = null;
    if (target && document.contains(target)) {
      target.focus();
      return;
    }
    document.querySelector<HTMLElement>('main')?.focus();
  }, []);

  const retire = useCallback((item: QueueItem) => {
    const recent = completed.current;
    recent.add(approvalKey(item));
    if (recent.size > 200) recent.delete(recent.values().next().value!);
  }, []);

  const activateNext = useCallback(() => {
    if (currentRef.current) retire(currentRef.current);
    const next = queueRef.current.shift() ?? null;
    currentRef.current = next;
    if (!next) {
      setCurrent(null);
      setPhase('open');
      restoreFocus();
      return;
    }
    if (!originFocus.current) originFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCurrent(next);
    setPhase(next.expiresAt <= Date.now() ? 'expired' : 'open');
  }, [restoreFocus, retire]);

  useLayoutEffect(() => {
    mounted.current = true;
    const generation = accountGeneration.current;
    const enqueue = (item: QueueItem | null) => {
      if (!mounted.current || accountGeneration.current !== generation || !item) return;
      const key = approvalKey(item);
      if (completed.current.has(key) || (currentRef.current && approvalKey(currentRef.current) === key)
        || queueRef.current.some(pending => approvalKey(pending) === key)) return;
      queueRef.current.push(item);
      if (!currentRef.current) activateNext();
    };
    const unsubscribe = window.cogseed?.onPushEvent?.('action-approval:request', value => enqueue(normalize(value)));
    const unsubscribeLocal = window.cogseed?.onPushEvent?.('bash:permission', value => {
      const parsed = localPermission.safeParse(value);
      if (!parsed.success) return;
      const local = parsed.data;
      enqueue({ info: { request_id: local.request_id }, local, expiresAt: Infinity });
    });
    const unsubscribeClosed = window.cogseed?.onPushEvent?.('bash:permission-closed', value => {
      if (generation !== accountGeneration.current || !mounted.current || typeof value?.request_id !== 'string') return;
      const matches = (item: QueueItem | null) => Boolean(item?.local && item.local.request_id === value.request_id && item.local.cid === value.cid);
      queueRef.current = queueRef.current.filter(item => {
        if (!matches(item)) return true;
        retire(item);
        return false;
      });
      if (matches(currentRef.current)) {
        inFlight.current = null;
        if (!queueRef.current.length) dialogRef.current?.close();
        activateNext();
      }
    });
    const unsubscribeBridge = window.cogseed?.onPushEvent?.('bridge:permission', value => {
      const parsed = bridgePermission.safeParse(value);
      if (!parsed.success) return;
      const bridge = parsed.data;
      const expiresAt = Date.parse(bridge.expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
      enqueue({ info: { request_id: bridge.request_id }, bridge, expiresAt });
    });
    const unsubscribeLaunch = window.cogseed?.onPushEvent?.('local-agents:launch-confirm', value => {
      const parsed = launchPermission.safeParse(value);
      if (!parsed.success) return;
      const launch = parsed.data;
      const expiresAt = Date.parse(launch.expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
      enqueue({ info: { request_id: launch.request_id }, launch, expiresAt });
    });
    return () => {
      mounted.current = false;
      unsubscribeLocal?.();
      unsubscribeClosed?.();
      unsubscribeLaunch?.();
      unsubscribe?.();
      unsubscribeBridge?.();
      queueRef.current = [];
      completed.current.clear();
      currentRef.current = null;
      inFlight.current = null;
    };
  }, [accountGeneration, activateNext, retire]);

  useEffect(() => {
    if (!current || current.local || phase === 'submitting' || phase === 'invalid' || phase === 'expired') return;
    const remaining = current.expiresAt - Date.now();
    if (remaining <= 0) {
      setPhase('expired');
      return;
    }
    const timer = window.setTimeout(() => {
      if (currentRef.current === current && !inFlight.current) {
        setPhase('expired');
      }
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [current, phase]);

  useLayoutEffect(() => {
    if (!dialogOpen) return;
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, [dialogOpen]);

  useLayoutEffect(() => {
    if (!current) return;
    const selector = phase === 'expired' || phase === 'invalid'
      ? '[data-action-approval-close]'
      : '[data-action-approval-deny]';
    if (phase !== 'submitting') dialogRef.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [current, phase]);

  const finish = useCallback(() => {
    if (!queueRef.current.length && dialogRef.current?.open) dialogRef.current.close();
    activateNext();
  }, [activateNext]);

  const close = useCallback(() => {
    if (phase === 'submitting') return;
    finish();
  }, [finish, phase]);

  const respond = useCallback(async (decision: ApprovalDecision | 'always' | 'run', modes?: ModeChoice) => {
    const item = currentRef.current;
    if (!item || inFlight.current || phase === 'expired' || phase === 'invalid') return;
    if (item !== current) return;
    if (decision === 'always' && !item.bridge) return;
    if (decision === 'run' && !item.local) return;
    if (item.local && decision !== 'deny' && !modes) return;
    if (Date.now() >= item.expiresAt) {
      setPhase('expired');
      return;
    }
    const account = accountGeneration.current;
    inFlight.current = item;
    setPhase('submitting');
    try {
      const result = item.local
        ? await respondLocalPermission(item.info.request_id, decision === 'always' ? 'deny' : decision, modes)
        : item.bridge
        ? await respondBridgePermission(item.info.request_id, decision === 'run' ? 'deny' : decision)
        : await (item.launch ? respondLaunchPermission : respondActionApproval)(
          item.info.request_id, decision === 'approve' ? 'approve' : 'deny');
      if (!mounted.current || account !== accountGeneration.current || currentRef.current !== item) return;
      if (result.handled === true) {
        finish();
        return;
      }
      setPhase('invalid');
    } catch {
      if (!mounted.current || account !== accountGeneration.current || currentRef.current !== item) return;
      setPhase('error');
    } finally {
      if (inFlight.current === item) inFlight.current = null;
    }
  }, [accountGeneration, current, finish, phase]);

  if (!current) return null;
  const { info, bridge, launch, local } = current;
  const permission = bridge ?? launch;
  const promptKey = launch ? 'cli_launch_confirm' : 'bridge.permission';
  const actor = text(info.actor, t('action_approval.actor_fallback', 'CogSeed Agent'));
  const target = info.target_verbatim === true && typeof info.target === 'string'
    ? info.target
    : text(info.target, t('action_approval.target_unknown', '未提供执行目标'));
  const scope = text(info.scope, t('action_approval.scope_unknown', '仅限本次明确操作'));
  const risk = info.risk === 'critical' ? 'critical' : 'high';
  const reasons = Array.isArray(info.reasons) && info.reasons.length
    ? info.reasons.map((reason) => t(`action_approval.reason.${reason}`, String(reason))).join(t('action_approval.reason_sep', '、'))
    : t('action_approval.reason.default', '该操作可能影响本机或外部服务');
  const expiry = Number.isFinite(current.expiresAt)
    ? new Intl.DateTimeFormat(lang || 'zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(current.expiresAt))
    : t('action_approval.expiry_unknown', '本次请求会自动失效');
  const terminal = phase === 'expired' || phase === 'invalid';
  const status = {
    open: '',
    expired: t('action_approval.expired', '该审批请求已过期。'),
    invalid: t('action_approval.invalid', '该审批请求已结束或不可用。'),
    error: t('action_approval.submit_failed', '决定未送达。请在请求到期前重试。'),
    submitting: t('action_approval.submitting', '正在提交决定…'),
  }[phase];

  return createPortal(
      <dialog ref={dialogRef} className="approval-dialog" aria-modal="true" aria-labelledby="action-approval-title"
        aria-describedby={local && terminal ? undefined : 'action-approval-description'} data-action-approval-dialog data-action-approval-status={phase}
        data-local-permission={local ? '' : undefined}
        data-cli-launch={launch ? '' : undefined}
        data-bridge-permission={bridge ? '' : undefined}
        onCancel={event => {
          event.preventDefault();
          if (terminal) close();
          else if (permission || local) void respond('deny');
        }}>
        {local && !terminal ? <LocalPrompt key={info.request_id} t={t} request={local} busy={phase === 'submitting'}
          answer={respond} /> : local ? <h2 id="action-approval-title">{t('bash.permission.title')}</h2>
          : permission ? <header className="approval-header">
          <h2 id="action-approval-title">{t(`${promptKey}.title`)}</h2>
          <p id="action-approval-description">{t(`${promptKey}.message`, undefined, {
            agent: permission.agent_name.trim() || permission.agent_id,
            ...('cli' in permission ? { cli: permission.cli } : {
              connector: permission.connector_name.trim() || permission.connector_id,
              tool: permission.tool_name,
            }),
          })}</p>
        </header> : <>
          <header className="approval-header">
            <h2 id="action-approval-title">{t('action_approval.title', '需要你的批准')}</h2>
            <p id="action-approval-description">{t('action_approval.description', '请核对以下执行范围。拒绝或超时后，该操作不会执行。')}</p>
          </header>
          <dl className="approval-details">
            <div><dt>{t('action_approval.field.actor', '执行主体')}</dt><dd>{actor}</dd></div>
            <div><dt>{t('action_approval.field.target', '目标')}</dt><dd className={info.target_verbatim ? 'approval-target is-verbatim' : 'approval-target'}>{target}</dd></div>
            <div><dt>{t('action_approval.field.scope', '权限范围')}</dt><dd>{scope}</dd></div>
            <div className={`approval-risk is-${risk}`}><dt>{t('action_approval.field.risk', '风险')}</dt><dd>{t(`action_approval.risk.${risk}`, risk === 'critical' ? '高危' : '需要确认')}：{reasons}</dd></div>
            <div><dt>{t('action_approval.field.expiry', '授权有效期')}</dt><dd>{t('action_approval.expiry_at', '请在 {time} 前决定；批准仅用于这一次执行。', { time: expiry })}</dd></div>
          </dl>
        </>}
        {status && <p className={`approval-status${terminal ? ' is-terminal' : ''}`} role={phase === 'error' || terminal ? 'alert' : 'status'} data-action-approval-status-text>{status}</p>}
        {(!local || terminal) && <footer className="approval-actions">
          {terminal ? (
            <Button className="secondary-button" attrs={{ 'data-action-approval-close': '' }}
              label={t('action_approval.close', '关闭')} onClick={close} />
          ) : (
            <>
              <Button className="secondary-button danger-button" attrs={{ 'data-action-approval-deny': '' }}
                label={permission ? t(`${promptKey}.deny`) : t('action_approval.deny', '拒绝')}
                disabled={phase === 'submitting'} onClick={() => void respond('deny')} />
              {bridge && <Button className="secondary-button" attrs={{ 'data-bridge-allow-always': '' }}
                label={t('bridge.permission.allow_always')} disabled={phase === 'submitting'} onClick={() => void respond('always')} />}
              <Button className="primary-button" role="primary" attrs={{ 'data-action-approval-approve': '' }}
                label={phase === 'submitting' ? t('action_approval.submitting', '正在提交决定…')
                  : launch ? t('cli_launch_confirm.allow') : bridge ? t('bridge.permission.allow_once') : t('action_approval.approve_once', '仅批准这一次')}
                disabled={phase === 'submitting'} onClick={() => void respond('approve')} />
            </>
          )}
        </footer>}
      </dialog>,
    document.body,
  );
}

function LocalPrompt({ request, t, busy, answer }: {
  request: LocalPermission; t: T; busy: boolean;
  answer: (choice: ApprovalDecision | 'run', modes?: ModeChoice) => Promise<void>;
}) {
  const [choice, setChoice] = useState<ModeChoice>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void readPromptMode().then(mode => {
      if (live) setChoice({ mode, previousMode: mode });
    }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, []);
  const agent = request.agent_id === 'commander' || ['commander', 'cogseed_chat'].includes(request.agent_name.toLowerCase())
    ? t('chat.from_commander') : request.agent_name || request.agent_id || t('bash.permission.agent_fallback');
  const preview = request.subject || request.command;
  const summary = preview.replace(/\s+/g, ' ').trim();
  const file = Boolean(request.operation || request.subject);
  const reasons = request.reasons.map(reason => t(`bash.permission.reason.${reason}`, reason)).join(t('bash.permission.reason_sep'));
  return <>
    <header className="approval-header">
      <h2 id="action-approval-title">{t(file ? 'bash.permission.action_title' : 'bash.permission.title')}</h2>
      <p id="action-approval-description">{t(file ? 'bash.permission.action_message' : 'bash.permission.message', undefined,
        { agent, operation: request.operation || t('bash.permission.action_fallback'), reasons })}</p>
    </header>
    {summary.length > 80 && <div className="local-operation-summary">{agent} · {summary.slice(0, 80)}…</div>}
    <pre className="local-operation-preview">{preview}</pre>
    {choice ? <>
      <label htmlFor="local-operation-mode">{t('bash.permission.mode_title')}</label>
      <Field id="local-operation-mode" ariaLabel={t('bash.permission.mode_title')} kind="select" disabled={busy}
        options={localExecMode.options.map(value => ({ value, label: t(`settings.localexec.mode.${value}`) }))}
        value={choice.mode} onChange={mode => setChoice({ ...choice, mode: localExecMode.parse(mode) })} />
      <p>{t(`settings.localexec.mode.${choice.mode}_desc`)}</p>
      <small>{t('bash.permission.mode_hint')}</small>
    </> : failed ? <p role="alert">{t('action_approval.invalid')}</p> : <p role="status">{t('common.loading')}</p>}
    <footer className="approval-actions">
      <Button label={t('bash.permission.deny')} attrs={{ 'data-action-approval-deny': '' }}
        disabled={busy} onClick={() => void answer('deny')} />
      <Button label={t('bash.permission.allow_once')} role="primary" attrs={{ 'data-local-once': '' }}
        disabled={!choice || busy} onClick={() => void answer('approve', choice)} />
      <Button label={t('bash.permission.allow_run')} attrs={{ 'data-local-run': '' }}
        disabled={!choice || busy} onClick={() => void answer('run', choice)} />
    </footer>
  </>;
}
