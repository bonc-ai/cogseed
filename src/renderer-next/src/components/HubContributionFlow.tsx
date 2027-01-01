import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Checkbox, Field } from './SharedFormControls';
import { ContactsDialog } from './ContactsDialog';
import { ContributionPreviewFiles } from './ContributionPreviewFiles';
import type { useI18n } from '../i18n';
import {
  cancelContribution, completeContribution, confirmAgentContribution, confirmContribution, declareContribution,
  readContributionPreflight, recheckContribution, startAgentContribution, startSkillContribution,
  submitAgentContribution, submitContribution,
  type ContributionAdmission, type ContributionBlockingIssue, type ContributionCompletion, type ContributionPreview,
} from '../api/contribution';
import {
  EMPTY_SECURITY_DECLARATION, isDeclarationFixableReason, securityDeclarationPayload,
  securityDeclarationProblem, type SecurityDeclaration, type SecurityDeclarationDraft,
} from '../contributionSecurity';
import './skill-contribution.css';

type T = ReturnType<typeof useI18n>['t'];
type Kind = 'skill' | 'agent';
type Phase = 'checking' | 'blocked' | 'complete' | 'preview' | 'submitted';
type OriginType = 'original' | 'derived_from_hub' | 'third_party';
type AgentHint = { kind: string; file: string; line: number; excerpt: string };

export type HubContributionTarget =
  | { kind: 'skill'; skill: { id: string; name: string }; targetContentId?: string }
  | { kind: 'agent'; agent: { agent_id: string; name: string }; targetContentId?: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One contribution flow for Skill and Agent: one phase machine, one step body,
 * one declaration form and one footer. Type-specific pieces (Skill metadata
 * completion, Agent version + sensitive hints + bundled-skill notice) render as
 * sections rather than as a second dialog.
 */
export function HubContributionFlow({ t, target, onClose, onSubmit }: {
  t: T;
  target: HubContributionTarget;
  onClose: () => void;
  onSubmit?: () => void;
}) {
  const kind: Kind = target.kind;
  const prefix = kind === 'skill' ? 'skill-contribution' : 'agent-contribution';
  const primaryId = target.kind === 'skill' ? target.skill.id : target.agent.agent_id;
  const targetContentId = target.targetContentId;
  const formId = `${prefix}-form`;
  const completeFormId = `${prefix}-complete-form`;
  const dat = (name: string) => ({ [`data-${prefix}-${name}`]: '' });

  const [phase, setPhase] = useState<Phase>('checking');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState('');
  const [preview, setPreview] = useState<ContributionPreview | null>(null);
  const [completion, setCompletion] = useState<ContributionCompletion | null>(null);
  const [draftName, setDraftName] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [draftVersion, setDraftVersion] = useState('');
  const [hints, setHints] = useState<AgentHint[]>([]);
  const [bundledSkills, setBundledSkills] = useState<string[]>([]);
  const [version, setVersion] = useState('');
  const [originType, setOriginType] = useState<OriginType>('original');
  const [originNote, setOriginNote] = useState('');
  const [forkedId, setForkedId] = useState('');
  const [forkedVersion, setForkedVersion] = useState('');
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [maintenance, setMaintenance] = useState(false);
  const [replaceRequired, setReplaceRequired] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [acknowledgeHints, setAcknowledgeHints] = useState(false);
  const [securityNeeded, setSecurityNeeded] = useState(false);
  const [securityDraft, setSecurityDraft] = useState<SecurityDeclarationDraft>(EMPTY_SECURITY_DECLARATION);
  const [blocking, setBlocking] = useState<ContributionBlockingIssue[]>([]);
  const alive = useRef(true);
  const tokenRef = useRef('');

  function reasonText(reason: string | undefined): string {
    if (kind === 'skill') {
      if (!reason) return t('skills.contribute_unavailable', '当前无法使用贡献功能。');
      return t(`skills.contribute_reason.${reason}`, t('skills.contribute_blocked', '本地检查发现阻断项。'));
    }
    if (!reason) return t('agents.contribute_start_failed', '无法开始贡献。');
    return t(`agents.contribute_rule.${reason}`, t('agents.contribute_rule.generic', '本地检查发现阻断项。'));
  }

  function admissionMessage(reason: string | undefined): string {
    if (kind === 'skill') return reasonText(reason);
    return reason ? t(`agents.contribute_rule.${reason}`, t('agents.contribute_start_failed', '无法开始贡献。'))
      : t('agents.contribute_start_failed', '无法开始贡献。');
  }

  /**
   * Apply a start/complete/recheck evaluation. All three phases return the same
   * shape for their type, so the Skill metadata-completion and admission rules
   * live here once instead of in three copies.
   */
  function settle(evaluation: {
    admission?: ContributionAdmission | null;
    completion?: ContributionCompletion | null;
    preview?: ContributionPreview | null;
    hints?: AgentHint[];
    bundledSkills?: string[];
  }): boolean {
    if (evaluation.completion !== undefined) setCompletion(evaluation.completion ?? null);
    if (evaluation.preview !== undefined) setPreview(evaluation.preview ?? null);
    if (evaluation.hints !== undefined) setHints(evaluation.hints);
    if (evaluation.bundledSkills !== undefined) setBundledSkills(evaluation.bundledSkills);

    const blockingIssues = evaluation.admission?.blocking ?? [];
    setBlocking(blockingIssues);

    const missing = evaluation.completion?.missing ?? [];
    if (kind === 'skill') {
      const completable = ['name', 'description', 'version', 'security_manifest'];
      if (missing.some(field => !completable.includes(field))) {
        setMessage(t('skills.contribute_metadata_issues', '提交资料问题'));
        setPhase('blocked');
        return false;
      }
      // C-FR-004b: missing security declaration is a fillable gap, not a dead end.
      const needsSecurity = missing.includes('security_manifest')
        || isDeclarationFixableReason(evaluation.admission?.reason);
      if (missing.length > 0 || needsSecurity) {
        const present = evaluation.completion?.present;
        setDraftName(present?.name ?? '');
        setDraftDescription(present?.description ?? '');
        setDraftVersion(present?.version ?? '');
        setSecurityNeeded(needsSecurity);
        setPhase('complete');
        return false;
      }
    }
    if (evaluation.admission?.outcome !== 'pass' || !evaluation.preview) {
      setMessage(kind === 'agent' && blockingIssues.length > 0
        ? t('agents.contribute_check_hint', '没有任何文件离开本机。请修复下面的问题后重新检查。')
        : admissionMessage(evaluation.admission?.reason));
      setPhase('blocked');
      return false;
    }
    setPhase('preview');
    return true;
  }

  async function runCheck() {
    setPhase('checking');
    setMessage('');
    setError('');
    try {
      const preflight = await readContributionPreflight();
      if (!alive.current) return;
      if (preflight.identity.outcome !== 'ready') {
        setMessage(reasonText(preflight.identity.reason));
        setPhase('blocked');
        return;
      }
      if (!preflight.components.ready) {
        setMessage(t('skills.contribute_reason.components_not_ready', '必需的安全检查当前不可用。'));
        setPhase('blocked');
        return;
      }
      const started = kind === 'skill'
        ? await startSkillContribution((target as Extract<HubContributionTarget, { kind: 'skill' }>).skill.id)
        : await startAgentContribution((target as Extract<HubContributionTarget, { kind: 'agent' }>).agent.agent_id);
      if (!alive.current) return;
      if (!started.token) {
        setMessage(reasonText(started.identity.reason));
        setPhase('blocked');
        return;
      }
      tokenRef.current = started.token;
      setToken(started.token);
      if (kind === 'skill') {
        const skillStarted = started as typeof started & { completion?: ContributionCompletion };
        settle({
          admission: started.admission,
          completion: skillStarted.completion ?? null,
          preview: started.preview ?? null,
        });
      } else {
        const agentStarted = started as typeof started & { hints?: AgentHint[]; bundledSkills?: string[] };
        settle({
          admission: started.admission,
          preview: started.preview ?? null,
          hints: agentStarted.hints ?? [],
          bundledSkills: agentStarted.bundledSkills ?? [],
        });
      }
    } catch (cause) {
      if (!alive.current) return;
      setMessage(errorText(cause));
      setPhase('blocked');
    }
  }

  useEffect(() => {
    alive.current = true;
    void runCheck();
    return () => {
      alive.current = false;
      if (tokenRef.current) void cancelContribution(tokenRef.current).catch(() => {});
    };
    // The target is fixed for the lifetime of one dialog; reopening constructs a fresh one.
  }, []);

  function close() {
    if (busy) return;
    if (tokenRef.current) {
      void cancelContribution(tokenRef.current).catch(() => {});
      tokenRef.current = '';
    }
    onClose();
  }

  async function retry() {
    if (busy) return;
    if (!tokenRef.current) {
      void runCheck();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await recheckContribution(tokenRef.current);
      if (!alive.current) return;
      settle(result as Parameters<typeof settle>[0]);
    } catch (cause) {
      if (alive.current) setMessage(errorText(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !token || !preview) return;
    if (kind === 'agent' && !version.trim()) {
      setError(t('skills.contribute_metadata_issues', '提交资料问题'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await declareContribution(token, {
        kind: 'origin', origin_type: originType, note: originNote,
        forked_from: originType === 'derived_from_hub'
          ? { content_id: forkedId.trim(), version: forkedVersion.trim() } : null,
      });
      await declareContribution(token, { kind: 'terms' });
      await declareContribution(token, { kind: 'maintenance' });
      const confirmed = kind === 'skill'
        ? await confirmContribution(token, preview.digest)
        : await confirmAgentContribution(token, preview.digest, acknowledgeHints);
      if (!confirmed.confirmed) {
        if (confirmed.preview) setPreview(confirmed.preview);
        if (confirmed.reason === 'digest_mismatch') {
          // The staged copy changed under the confirmed digest: refresh the preview
          // with the same session token, require a fresh confirmation, and say why.
          const rechecked = await recheckContribution(token);
          if (!alive.current) return;
          settle(rechecked as Parameters<typeof settle>[0]);
          setError(t('skills.contribute_snapshot_changed', '提交内容与预览不一致，请重新检查并预览。'));
          return;
        }
        setError(confirmed.reason === 'terms_stale'
          ? t('skills.contribute_terms_unavailable', '无法获取当前条款。')
          : confirmed.reason === 'hints_unacknowledged'
            ? t('agents.contribute_hints_ack', '我已查看并确认这些包含本机信息的内容会随本次贡献发送。')
            : t('skills.contribute_declarations_required', '请先接受条款并确认维护责任。'));
        return;
      }
      const submitted = kind === 'skill'
        ? await submitContribution(token, targetContentId
          ? { target_content_id: targetContentId, ...(confirmReplace ? { replace_confirmed: true } : {}) } : {})
        : await submitAgentContribution(token, version.trim(), {
          ...(targetContentId ? { targetContentId } : {}),
          ...(confirmReplace ? { replaceConfirmed: true } : {}),
        });
      if (!alive.current) return;
      if (submitted.ok === true) {
        tokenRef.current = '';
        setToken('');
        setPhase('submitted');
        onSubmit?.();
        return;
      }
      const reason = typeof submitted.reason === 'string' ? submitted.reason : '';
      if (reason === 'replacement_confirmation_required') {
        setReplaceRequired(true);
        setConfirmReplace(false);
        setError(t('skills.contribute_replace_confirm', '这将替换同一内容当前待审核的提交，是否继续？'));
        return;
      }
      setError(reason
        ? `${t('skills.contribute_submit_failed', '未能确认提交到达，请从预览重试。')} (${reason})`
        : t('skills.contribute_submit_failed', '未能确认提交到达，请从预览重试。'));
    } catch (cause) {
      if (alive.current) setError(errorText(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function completeMissing(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !token) return;
    if (!draftName.trim() || !draftDescription.trim() || !draftVersion.trim()) {
      setError(t('skills.contribute_metadata_issues', '提交资料问题'));
      return;
    }
    if (securityNeeded) {
      const problem = securityDeclarationProblem(securityDraft);
      if (problem) {
        setError(problem === 'required'
          ? t('skills.contribute_security_required', '请逐项选择安全说明，客户端会据此生成技术声明。')
          : problem === 'network_allowlist_required'
            ? t('skills.contribute_security_network_required', '请至少填写一个允许访问的域名。')
            : t('skills.contribute_security_tools_required', '请至少填写一个命令或外部工具名称。'));
        return;
      }
    }
    setBusy(true);
    setError('');
    try {
      const declaration = securityNeeded
        ? securityDeclarationPayload(securityDraft as SecurityDeclaration)
        : undefined;
      const result = await completeContribution(token, {
        name: draftName.trim(), description: draftDescription.trim(), version: draftVersion.trim(),
        ...(declaration ? { security_declaration: declaration } : {}),
      });
      if (!alive.current) return;
      settle(result as Parameters<typeof settle>[0]);
    } catch (cause) {
      if (alive.current) setError(errorText(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  const title = target.kind === 'skill' ? t('skills.contribute_page_title', '贡献技能') : t('agents.contribute_title', '贡献智能体');
  const name = target.kind === 'skill' ? target.skill.name : target.agent.name;
  const description = targetContentId
    ? (kind === 'skill'
      ? t('skills.contribute_page_subtitle_version', '为已发布内容 {id} 提交新版本（来自「{name}」）。', { id: targetContentId, name })
      : t('agents.contribute_subtitle_version', '为已发布内容 {id} 提交新版本（来自「{name}」）。', { id: targetContentId, name }))
    : (kind === 'skill'
      ? t('skills.contribute_page_subtitle', '将「{name}」贡献到 Hub；提交后先进入待审核，审核接受后仍需发布。', { name })
      : t('agents.contribute_subtitle', '把「{name}」贡献到 Hub。提交后先进入审核；审核通过后还需要发布才会出现在目录里。', { name }));
  const canSubmit = phase === 'preview' && Boolean(preview) && !busy;

  return (
    <ContactsDialog title={title} description={description}
      onClose={() => { if (!busy) close(); }}
      initialFocus={`[data-${prefix}-close]`}
      footer={<>
        {kind === 'skill' && phase === 'complete' && (
          <Button label={t('skills.contribute_complete_save', '保存并重新检查')} role="primary"
            submitForm={completeFormId} disabled={busy} loading={busy}
            attrs={dat('complete-submit')} />
        )}
        {phase === 'preview' && (
          <Button label={t('skills.contribute_submit', '提交审核')} role="primary" submitForm={formId}
            disabled={!canSubmit} loading={busy} attrs={dat('submit')} />
        )}
        <Button label={kind === 'skill' && phase === 'submitted'
          ? t('skills.contribute_back', '返回技能') : t('common.cancel', '取消')}
          role="secondary" disabled={busy} attrs={dat('close')} onClick={close} />
      </>}>
      <div data-hub-contribution-flow {...{ [`data-${prefix}`]: primaryId }}>
        {phase === 'checking' && (
          <div role="status" {...dat('checking')}>
            <h4>{t('skills.contribute_checking', '正在执行本地检查')}</h4>
            {kind === 'skill' && (
              <p>{t('skills.contribute_checking_hint', '本地检查期间不会发送任何投稿包字节。')}</p>
            )}
          </div>
        )}
        {phase === 'blocked' && (
          <div role="alert" {...dat('blocked')}>
            <h4>{t('skills.contribute_check_blocked_title', '本地检查发现阻断项')}</h4>
            <p>{message}</p>
            {kind === 'skill' && completion?.missing?.length ? <p>{completion.missing.join(', ')}</p> : null}
            {kind === 'agent' && blocking.length > 0 && (
              <ul className="skill-contribution-blocking" {...dat('blocking')}>
                {blocking.map((issue, index) => (
                  <li key={`${issue.code}:${issue.path ?? ''}:${index}`}>
                    {issue.skill ? `${issue.skill} · ` : ''}
                    <span>{t(`agents.contribute_rule.${issue.rule}`, issue.rule)}</span>
                    {` · ${issue.code}`}
                    {issue.path ? ` · ${issue.path}` : ''}
                    {issue.message ? ` — ${issue.message}` : ''}
                  </li>
                ))}
              </ul>
            )}
            <Button label={t('skills.contribute_check_recheck', '重新检查')} size="sm"
              loading={busy} disabled={busy}
              attrs={dat('retry')} onClick={() => { void retry(); }} />
          </div>
        )}
        {kind === 'skill' && phase === 'complete' && (
          <form id={completeFormId} className="connections-create-form"
            onSubmit={event => { void completeMissing(event); }} {...dat('complete')}>
            <h4>{t('skills.contribute_complete_title', '补齐本次提交资料')}</h4>
            <p>{t('skills.contribute_complete_note', '已有信息会预填；包内版本与填写值冲突时需先修正。补齐后将对最终副本重新执行全部检查。')}</p>
            {completion?.missing?.length ? <p>{t('skills.contribute_metadata_issues', '提交资料问题')}: {completion.missing.join(', ')}</p> : null}
            <label htmlFor={`${completeFormId}-name`}>{t('skills.contribute_meta_name', '名称')}</label>
            <Field id={`${completeFormId}-name`} value={draftName} onChange={setDraftName} disabled={busy}
              attrs={dat('complete-name')} />
            <label htmlFor={`${completeFormId}-description`}>{t('skills.contribute_meta_desc', '说明')}</label>
            <Field id={`${completeFormId}-description`} kind="textarea" value={draftDescription}
              onChange={setDraftDescription} disabled={busy}
              attrs={{ rows: 2, ...dat('complete-description') }} />
            <label htmlFor={`${completeFormId}-version`}>{t('skills.contribute_meta_version', '版本')}</label>
            <Field id={`${completeFormId}-version`} value={draftVersion} onChange={setDraftVersion}
              disabled={busy} placeholder="1.0.0"
              attrs={dat('complete-version')} />
            {securityNeeded && (
              <section className="skill-contribution-security" {...dat('complete-security')}>
                <h4>{t('skills.contribute_security_title', '安全声明')}</h4>
                <p>{t('skills.contribute_security_hint', '请按 Skill 的真实行为逐项选择；未选择的事实不会被当作“无”。')}</p>
                <label htmlFor={`${completeFormId}-network-access`}>{t('skills.contribute_security_network', '外部网络访问')}</label>
                <Field id={`${completeFormId}-network-access`} kind="select"
                  value={securityDraft.network_access} disabled={busy}
                  ariaLabel={t('skills.contribute_security_network', '外部网络访问')}
                  options={[
                    { value: '', label: t('skills.contribute_security_choose', '请选择') },
                    { value: 'none', label: t('skills.contribute_security_network_none', '不访问外部网络') },
                    { value: 'restricted', label: t('skills.contribute_security_network_restricted', '仅访问指定域名') },
                  ]}
                  onChange={value => setSecurityDraft(draft => ({ ...draft, network_access: value as SecurityDeclarationDraft['network_access'] }))}
                  attrs={dat('complete-network-access')} />
                <p>{t('skills.contribute_security_network_hint', '仅当 Skill 会连接特定服务时选择受限访问。')}</p>
                <label htmlFor={`${completeFormId}-network-allowlist`}>{t('skills.contribute_security_network_allowlist', '允许访问的域名')}</label>
                <Field id={`${completeFormId}-network-allowlist`} kind="textarea"
                  value={securityDraft.network_allowlist} disabled={busy}
                  onChange={value => setSecurityDraft(draft => ({ ...draft, network_allowlist: value }))}
                  attrs={{ rows: 2, ...dat('complete-network-allowlist') }} />
                <p>{t('skills.contribute_security_network_allowlist_hint', '仅在选择访问网络时必填，每行填写一个域名或 HTTPS 地址。')}</p>
                <label htmlFor={`${completeFormId}-file-access`}>{t('skills.contribute_security_files', '本机文件访问')}</label>
                <Field id={`${completeFormId}-file-access`} kind="select"
                  value={securityDraft.file_access} disabled={busy}
                  ariaLabel={t('skills.contribute_security_files', '本机文件访问')}
                  options={[
                    { value: '', label: t('skills.contribute_security_choose', '请选择') },
                    { value: 'none', label: t('skills.contribute_security_files_none', '不直接读写本机文件') },
                    { value: 'read_selected', label: t('skills.contribute_security_files_read', '只读取用户主动选择的文件') },
                    { value: 'read_write_selected', label: t('skills.contribute_security_files_write', '读写用户主动选择的文件') },
                  ]}
                  onChange={value => setSecurityDraft(draft => ({ ...draft, file_access: value as SecurityDeclarationDraft['file_access'] }))}
                  attrs={dat('complete-file-access')} />
                <label htmlFor={`${completeFormId}-command-access`}>{t('skills.contribute_security_commands', '命令与外部工具')}</label>
                <Field id={`${completeFormId}-command-access`} kind="select"
                  value={securityDraft.command_access} disabled={busy}
                  ariaLabel={t('skills.contribute_security_commands', '命令与外部工具')}
                  options={[
                    { value: '', label: t('skills.contribute_security_choose', '请选择') },
                    { value: 'none', label: t('skills.contribute_security_commands_none', '不执行命令或外部工具') },
                    { value: 'declared_tools', label: t('skills.contribute_security_commands_declared', '使用下方列出的工具') },
                  ]}
                  onChange={value => setSecurityDraft(draft => ({ ...draft, command_access: value as SecurityDeclarationDraft['command_access'] }))}
                  attrs={dat('complete-command-access')} />
                <label htmlFor={`${completeFormId}-external-tools`}>{t('skills.contribute_security_tool_names', '工具名称')}</label>
                <Field id={`${completeFormId}-external-tools`} kind="textarea"
                  value={securityDraft.external_tools} disabled={busy}
                  onChange={value => setSecurityDraft(draft => ({ ...draft, external_tools: value }))}
                  attrs={{ rows: 2, ...dat('complete-external-tools') }} />
                <p>{t('skills.contribute_security_tool_names_hint', '仅在使用工具时必填，每行填写一个可执行程序或包名，例如 git。')}</p>
                <label htmlFor={`${completeFormId}-sensitive-data`}>{t('skills.contribute_security_data', '敏感数据')}</label>
                <Field id={`${completeFormId}-sensitive-data`} kind="select"
                  value={securityDraft.sensitive_data} disabled={busy}
                  ariaLabel={t('skills.contribute_security_data', '敏感数据')}
                  options={[
                    { value: '', label: t('skills.contribute_security_choose', '请选择') },
                    { value: 'none', label: t('skills.contribute_security_data_none', '不以处理个人信息或凭据为目的') },
                    { value: 'personal', label: t('skills.contribute_security_data_personal', '可能处理个人信息') },
                    { value: 'credentials', label: t('skills.contribute_security_data_credentials', '可能处理凭据或密钥') },
                  ]}
                  onChange={value => setSecurityDraft(draft => ({ ...draft, sensitive_data: value as SecurityDeclarationDraft['sensitive_data'] }))}
                  attrs={dat('complete-sensitive-data')} />
              </section>
            )}
            {error && <p className="plugin-install-error" role="alert" {...dat('error')}>{error}</p>}
          </form>
        )}
        {phase === 'preview' && preview && (
          <>
            <div {...dat('preview')}>
              <h4>{t('skills.contribute_preview_heading', '提交预览')}</h4>
              <p>{kind === 'skill'
                ? t('skills.contribute_preview_hint', '下列文件和信息会随这次贡献发给 Hub。你可以逐个查看文件内容。')
                : t('agents.contribute_preview_hint', '下列文件会随这次贡献发给 Hub。点开每个文件可以查看内容。')}</p>
              <ContributionPreviewFiles t={t} token={token} files={preview.files} />
              {kind === 'skill' && <p className="skill-contribution-digest">digest: <code>{preview.digest}</code></p>}
              {kind === 'skill' && completion?.present && (
                <dl className="skill-contribution-meta">
                  {completion.present.name && <><dt>{t('skills.contribute_meta_name', '名称')}</dt><dd>{completion.present.name}</dd></>}
                  {completion.present.description && <><dt>{t('skills.contribute_meta_desc', '说明')}</dt><dd>{completion.present.description}</dd></>}
                  {completion.present.version && <><dt>{t('skills.contribute_meta_version', '版本')}</dt><dd>{completion.present.version}</dd></>}
                </dl>
              )}
              {kind === 'agent' && bundledSkills.length > 0 && (
                <p {...dat('bundled')}>
                  {t('agents.contribute_skills_notice', '这些技能会随这个智能体一起贡献，且只能被它使用：{names}', { names: bundledSkills.join('、') })}
                </p>
              )}
              {kind === 'agent' && hints.length > 0 && (
                <div {...dat('hints')}>
                  {hints.map((hint, index) => (
                    <p key={`${hint.file}:${hint.line}:${index}`}>{hint.kind} · {hint.file}:{hint.line} — {hint.excerpt}</p>
                  ))}
                  <label className="skill-contribution-check">
                    <Checkbox id={`${prefix}-ack-hints`}
                      label={t('agents.contribute_hints_ack', '我已查看并确认这些包含本机信息的内容会随本次贡献发送。')}
                      value={acknowledgeHints} onChange={setAcknowledgeHints}
                      attrs={dat('ack-hints')} />
                    <span>{t('agents.contribute_hints_ack', '我已查看并确认这些包含本机信息的内容会随本次贡献发送。')}</span>
                  </label>
                </div>
              )}
            </div>
            <form id={formId} className="connections-create-form" onSubmit={event => { void submit(event); }}>
              {kind === 'agent' && (
                <>
                  <label htmlFor={`${formId}-version`}>{t('skills.contribute_meta_version', '版本')}</label>
                  <Field id={`${formId}-version`} value={version} onChange={setVersion}
                    placeholder="1.0.0" attrs={dat('version')} />
                </>
              )}
              <label htmlFor={`${formId}-origin`}>{t('skills.contribute_origin_title', '来源声明')}</label>
              <Field id={`${formId}-origin`} kind="select" value={originType}
                ariaLabel={t('skills.contribute_origin_title', '来源声明')}
                attrs={dat('origin')}
                options={(['original', 'derived_from_hub', 'third_party'] as const).map(value => ({
                  value, label: t(`skills.contribute_origin.${value}`, value),
                }))}
                onChange={next => setOriginType(next as OriginType)} />
              {originType === 'derived_from_hub' && (
                <>
                  <label htmlFor={`${formId}-forked-id`}>{t('skills.contribute_origin_source_id', 'Hub 内容 ID')}</label>
                  <Field id={`${formId}-forked-id`} value={forkedId} onChange={setForkedId}
                    attrs={dat('forked-id')} />
                  <label htmlFor={`${formId}-forked-version`}>{t('skills.contribute_origin_source_version_label', '来源版本')}</label>
                  <Field id={`${formId}-forked-version`} value={forkedVersion} onChange={setForkedVersion}
                    attrs={dat('forked-version')} />
                </>
              )}
              <label htmlFor={`${formId}-origin-note`}>{t('skills.contribute_origin_note', '来源说明')}</label>
              <Field id={`${formId}-origin-note`} kind="textarea" value={originNote} onChange={setOriginNote}
                placeholder={t('skills.contribute_origin_note_ph', '请说明第三方材料来源。')}
                attrs={{ rows: 2, ...dat('origin-note') }} />
              <label className="skill-contribution-check">
                <Checkbox id={`${prefix}-terms`} label={t('skills.contribute_terms_accept', '我已阅读并接受')}
                  value={acceptTerms} onChange={setAcceptTerms}
                  attrs={dat('terms')} />
                <span>{t('skills.contribute_terms_accept', '我已阅读并接受')} {t('skills.contribute_terms_title', '社区贡献条款')}</span>
              </label>
              <label className="skill-contribution-check">
                <Checkbox id={`${prefix}-maintenance`}
                  label={t('skills.contribute_maint_note', '我确认承担该内容的维护责任；该承诺不构成 Hub 对贡献者的强制义务。')}
                  value={maintenance} onChange={setMaintenance}
                  attrs={dat('maintenance')} />
                <span>{t('skills.contribute_maint_note', '我确认承担该内容的维护责任；该承诺不构成 Hub 对贡献者的强制义务。')}</span>
              </label>
              {error && <p className="plugin-install-error" role="alert" {...dat('error')}>{error}</p>}
              {replaceRequired && (
                <label className="skill-contribution-check">
                  <Checkbox id={`${prefix}-replace-confirm`}
                    label={t('skills.contribute_replace_confirm', '这将替换同一内容当前待审核的提交，是否继续？')}
                    value={confirmReplace} onChange={setConfirmReplace}
                    attrs={dat('replace-confirm')} />
                  <span>{t('skills.contribute_replace_confirm', '这将替换同一内容当前待审核的提交，是否继续？')}</span>
                </label>
              )}
            </form>
          </>
        )}
        {phase === 'submitted' && (
          <div role="status" {...dat('submitted')}>
            <h4>{kind === 'skill'
              ? t('skills.contribute_submitted', '已提交，等待审核。')
              : t('agents.contribute_submitted_toast', '已提交审核。可在「我的贡献」里查看进度。')}</h4>
            {kind === 'skill' && <p>{t('skills.contribute_submitted_toast', '已提交审核，可在“我的贡献”查看进度。')}</p>}
          </div>
        )}
      </div>
    </ContactsDialog>
  );
}
