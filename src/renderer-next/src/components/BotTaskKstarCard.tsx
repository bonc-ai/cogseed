/**
 * BOT Task KSTAR Two-Ledger Card (`R_hat` vs `A/R`) rendered inside the
 * BOT Task Detail drawer (`RunCenter.tsx`).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  readBotKstarEnvelope,
  triggerBotKstarEnvelopeReview,
  type BotKstarEnvelope,
} from '../api/kstar';
import type { useI18n } from '../i18n';
import { SharedButton } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];

function triggerLabel(t: T, kind: BotKstarEnvelope['triggerKind']): string {
  if (kind === 'routine') return t('cognition.kstar_trigger_routine', 'Routine 定时任务');
  if (kind === 'delegated') return t('cognition.kstar_trigger_delegated', '多 BOT 协作');
  return t('cognition.kstar_trigger_interactive', '交互任务');
}

function verdictLabel(t: T, verdict?: string): string {
  if (verdict === 'met') return t('cognition.kstar_verdict_met', '客观达标');
  if (verdict === 'partial') return t('cognition.kstar_verdict_partial', '部分达成');
  if (verdict === 'not_met') return t('cognition.kstar_verdict_not_met', '未达标');
  return t('cognition.kstar_verdict_unknown', '待确认');
}

function scopeLabel(t: T, scope?: string, botId?: string, botNames?: ReadonlyMap<string, string>): string {
  if (scope === 'bot') {
    const label = botId ? (botNames?.get(botId) || botId) : '';
    return label
      ? t('cognition.kstar_scope_bot_named', '本 Bot（{name}）', { name: label })
      : t('cognition.kstar_scope_bot', '本 Bot 专属');
  }
  if (scope === 'space') return t('cognition.kstar_scope_space', '当前空间');
  if (scope === 'skill') return t('cognition.kstar_scope_skill', '认知技能');
  return t('cognition.kstar_scope_global', '通用本体');
}

function heldReasonText(t: T, reason?: string): string {
  if (!reason) return '';
  if (reason === 'background_learning_disabled') return t('cognition.kstar_held_disabled', '自动学习已关闭，可点击下方按钮手动复盘');
  if (reason === 'background_model_unavailable' || reason === 'background_model_allowance_missing') {
    return t('cognition.kstar_held_no_model', '未检测到可用模型，请先配置对话或后台模型');
  }
  if (reason === 'capture_model_failure_hold') return t('cognition.kstar_held_failure', '后台模型连续失败处于熔断保护中');
  return reason;
}

export function BotTaskKstarCard({ taskId, rootRunId, botNames, t, accountGeneration }: {
  taskId: string;
  rootRunId?: string;
  botNames?: ReadonlyMap<string, string>;
  t: T;
  accountGeneration: { current: number };
}) {
  const [envelope, setEnvelope] = useState<BotKstarEnvelope | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);

  const load = useCallback(async () => {
    const gen = accountGeneration.current;
    setLoading(true);
    setError('');
    try {
      const data = await readBotKstarEnvelope({
        cogseedTaskId: taskId,
        ...(rootRunId ? { rootRunId } : {}),
      });
      if (!mounted.current || gen !== accountGeneration.current) return;
      setEnvelope(data);
    } catch {
      if (mounted.current && gen === accountGeneration.current) setEnvelope(null);
    } finally {
      if (mounted.current && gen === accountGeneration.current) setLoading(false);
    }
  }, [accountGeneration, rootRunId, taskId]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  const rerunReview = async () => {
    if (!envelope || busy) return;
    const gen = accountGeneration.current;
    setBusy(true);
    setError('');
    try {
      await triggerBotKstarEnvelopeReview(envelope.id);
      if (mounted.current && gen === accountGeneration.current) await load();
    } catch (cause) {
      if (mounted.current && gen === accountGeneration.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (mounted.current && gen === accountGeneration.current) setBusy(false);
    }
  };

  if (loading || !envelope) return null;

  const failedTools = envelope.evidence.toolCalls.filter((call) => call.status === 'error').length;
  const proposalCount = envelope.proposalIds?.length ?? 0;

  return (
    <section
      className="run-center-section bot-task-kstar-card"
      data-bot-task-kstar={envelope.id}
      aria-label={t('cognition.kstar_two_ledgers', 'KSTAR 两本账与复盘')}
    >
      <div className="bot-task-kstar-head">
        <h4>{t('cognition.kstar_two_ledgers', 'KSTAR 两本账')}</h4>
        <span className="cognition-status-pill" data-state={envelope.terminalVerdict?.verdict || envelope.phase}>
          {verdictLabel(t, envelope.terminalVerdict?.verdict)}
        </span>
      </div>

      <dl className="plugin-facts">
        <dt>{t('cognition.kstar_trigger', '来源')}</dt>
        <dd>
          {triggerLabel(t, envelope.triggerKind)}
          {envelope.learningPolicy === 'denied' && ` · ${t('cognition.kstar_learning_denied', '免学习')}`}
        </dd>

        <dt>{t('cognition.kstar_forecast_ledger', '预测账 (R_hat)')}</dt>
        <dd>
          {envelope.forecast?.summary || t('cognition.kstar_forecast_none', '无显式预测（按目标自动建账）')}
          {envelope.forecast?.acceptanceSignals?.length ? (
            <div className="bot-task-kstar-sub">
              {t('cognition.kstar_signals', '验收信号')}：{envelope.forecast.acceptanceSignals.join('；')}
            </div>
          ) : null}
        </dd>

        <dt>{t('cognition.kstar_actual_ledger', '实绩账 (A / R)')}</dt>
        <dd>
          {t('cognition.kstar_tool_summary', '工具调用 {total} 次（报错 {err} 次）· 核验产出 {files} 项', {
            total: String(envelope.evidence.toolCalls.length),
            err: String(failedTools),
            files: String(envelope.evidence.producedFiles.length),
          })}
          {envelope.knowledge.invokedSkills.length > 0 && (
            <div className="bot-task-kstar-sub">
              {t('cognition.kstar_skills_used', '实调技能')}：{envelope.knowledge.invokedSkills.map((s) => s.skillId).join('、')}
            </div>
          )}
        </dd>

        {envelope.review && (
          <>
            <dt>{t('cognition.kstar_review_summary', '复盘归因')}</dt>
            <dd>
              {envelope.review.reason || envelope.review.status}
              {envelope.review.attributionScope && (
                <div className="bot-task-kstar-sub">
                  {t('cognition.kstar_attribution_scope', '归因作用域')}：{scopeLabel(t, envelope.review.attributionScope, envelope.review.targetBotId, botNames)}
                  {proposalCount > 0 ? ` · ${t('cognition.kstar_proposals_emitted', '已生成 {n} 条改进提案', { n: String(proposalCount) })}` : ''}
                </div>
              )}
              {envelope.review.heldReason && (
                <div className="bot-task-kstar-sub" role="status">
                  {heldReasonText(t, envelope.review.heldReason)}
                </div>
              )}
            </dd>
          </>
        )}
      </dl>

      {envelope.learningPolicy === 'allowed' && envelope.phase === 'closed' && (
        <div className="bot-task-kstar-actions">
          <SharedButton
            role="secondary"
            size="sm"
            label={envelope.review?.status === 'completed'
              ? t('cognition.kstar_rerun_review', '重新复盘')
              : t('cognition.kstar_run_review_now', '立即复盘')}
            loading={busy}
            disabled={busy}
            attrs={{ 'data-bot-task-kstar-review': envelope.id }}
            onClick={() => void rerunReview()}
          />
          {error && <span className="plugin-install-error" role="alert">{error}</span>}
        </div>
      )}
    </section>
  );
}
