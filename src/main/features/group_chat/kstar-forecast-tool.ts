/**
 * 组聊任务环的行动前预测工具。
 *
 * 预测是思考的一部分：模型在真正动手前自己冻结「要做什么、用什么工具、
 * 预期什么结果」，宿主只校验封套并落盘。它不批准也不阻断任何动作，正文
 * 不进用户可见气泡。Commander 与委派代理共用这一个构造，避免两条路径
 * 各写一份、日后只改一处。
 */
import type { AgentTool } from '#core-agent';
import { KSTAR_FORECAST_PARAMETERS, parseKstarForecastEnvelope } from '../cogseed_runtime/kernel/kstar-forecast';
import { appendActionSnapshots } from '../kstar/action-snapshot';
import { groupRunSessionId } from '../kstar/paths';

export interface KstarForecastToolInput {
  uid: string;
  cid: string;
  runId: string;
  /** 委派代理的执行体 id。Commander 不传。 */
  actorId?: string;
  /** Host turn, never a model argument. */
  turnId?: string;
  /** 本轮纳入认知且启用的技能版本 pin：预测基线只归因知识底座，不含工具技能。 */
  skillVersionPins?: Array<{ skillId: string; version: string }>;
  /** 任务引用（KSTAR 任务 id），供归因顺着查知识读取回执。 */
  traceId?: string;
  /** Optional BOT KSTAR harness hook: opens envelope and freezes R_hat in one step. */
  onForecastRecorded?: (info: { summary: string; acceptanceSignals: string[]; plannedAssets: string[] }) => void | Promise<void>;
}

export function buildKstarForecastTool(input: KstarForecastToolInput): AgentTool {
  return {
    name: 'kstar_forecast',
    description: [
      'Freeze what you expect this task to achieve BEFORE acting, so the host can later compare the prediction with what actually happened.',
      'Call it once, right when you start real work: list the actions you intend to take, the tools and actors you expect to use, the result each should produce, and the signals that would show it succeeded.',
      'Before calling it, check persistent knowledge. Declare the result in "knowledge": basis="read" with exactly the ontology/skill refs you opened; basis="checked_empty" with query and returned=0 when a query produced no rows; or basis="not_applicable" when no persistent knowledge applies. An empty query is not proof of absence — when the subject is unclear, ask or retry with the exact name first. Never declare a ref you did not read.',
      'Skip it for greetings, quick questions, and turns that run no real task.',
      'It never blocks your work and is never shown to the user. At finish report verdicts for its acceptance signals in the listed order; without a check the task closes unverified (not completed).',
    ].join(' '),
    inputSchema: KSTAR_FORECAST_PARAMETERS as unknown as AgentTool['inputSchema'],
    async execute(raw: Record<string, unknown>) {
      const parsed = parseKstarForecastEnvelope(raw);
      if (!parsed.ok) {
        return {
          content: `[E_KSTAR_FORECAST_INVALID] ${'reason' in parsed ? parsed.reason : 'invalid forecast'}. Fix the envelope and call the tool again, or continue without a forecast.`,
          isError: true,
        };
      }
      try {
        const taskRef = input.traceId;
        await appendActionSnapshots(input.uid, {
          runtimeSessionId: groupRunSessionId(input.runId),
          // 同一轮里 Commander 与各代理各自冻结预期：requestId 带执行体，
          // 快照才能分清是谁的预期，比对时不互相覆盖。
          requestId: `${input.cid}:${input.runId}${input.actorId ? `:${input.actorId}` : ''}`,
          skillVersionPins: input.skillVersionPins ?? [],
          ...(input.turnId ? { turnId: input.turnId } : {}),
          ...(taskRef ? { traceId: taskRef } : {}),
        }, parsed.envelope);
        const signals = [...new Set(parsed.envelope.actions.flatMap(action => action.acceptanceSignals || []))].filter(Boolean);
        const summary = parsed.envelope.actions
          .map((action) => action.expectedResult || action.action)
          .filter(Boolean)
          .join('; ')
          .slice(0, 1_500);
        const plannedAssets = parsed.envelope.knowledge?.basis === 'read' && Array.isArray(parsed.envelope.knowledge.refs)
          ? parsed.envelope.knowledge.refs
            .map((ref) => (typeof ref === 'string' ? ref : ref?.id || '').trim())
            .filter(Boolean)
          : [];
        if (input.onForecastRecorded) {
          await Promise.resolve(input.onForecastRecorded({ summary, acceptanceSignals: signals, plannedAssets })).catch(() => undefined);
        }
        const signalList = signals.length
          ? ` Frozen acceptance signals (report verdicts in this order at finish): ${signals.map((signal, index) => `${index + 1}) ${signal}`).join('; ')}.`
          : '';
        return { content: `Forecast recorded for ${parsed.envelope.actions.length} action(s).${signalList} Continue with the planned work.` };
      } catch {
        return { content: 'Forecast was not recorded; continue with the planned work.' };
      }
    },
  };
}
