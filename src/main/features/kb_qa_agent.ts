/** Knowledge-agent entry point. This is not a second runtime or nested model:
 * it starts the shared CogSeed AgentRunner with a knowledge-scoped profile.
 * The strict kbqa.askStream pipeline remains available for document-only Q&A. */

import { createHash } from 'node:crypto';
import { streamChatWithModel, type StreamEvent } from '../model/client';
import { recordCognitionContextTrace, type RecordCognitionContextTraceInput } from './cognition/context/receipts';
import {
  buildCognitionKBContext,
  buildCognitionCitations,
  KB_AGENT_TOOL_ALLOWLIST,
  KB_AGENT_TOOL_DENYLIST,
  formatCognitionContextPrompt,
  verifyCognitionAnswer,
} from './cognition/context/CognitionKBContextService';
import type { CognitionContextMode } from './cognition/context/types';
import { maskId } from '../util/log-redact';
import { buildMathConflictCandidateDraft } from './kb_agent/math/conflict-candidate';
import { createLogger } from '../logger';

const log = createLogger('kb-qa-agent');

export const KB_AGENT_SYSTEM_PROMPT = `你是 CogSeed 知识库智能体。你会基于知识库文件、本体规则和 KSTAR 经验完成学习、分析、总结、对比、练习生成和产物生成任务。

规则：
1. 文件事实优先引用 KB 证据，格式必须是 \`path#chunk N\`。
2. 概念、定理、规则、方法优先引用本体，引用必须使用上下文返回的精确 citation。
3. 个人经验、易错点和历史任务结论必须引用 KSTAR 资产。
4. KSTAR 中 candidate 资产必须标记为“候选经验”，不能说成已验证事实。
5. 证据不足时明确说明，不要编造。
6. 多步任务先说明步骤，再调用可见工具完成。
7. 生成 Markdown、学习计划、练习题、复盘卡等产物时，必须说明每部分依据来源。
8. 不要虚构上下文中不存在的 citation。`;

export interface KbAgentInput {
  query: string;
  spaceId?: string | null;
  dir?: string | null;
  cid?: string | null;
  mode?: CognitionContextMode;
  attachPaths?: string[];
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  model?: { provider: string; model: string };
  maxKbChunks?: number;
  maxOntologyRecords?: number;
  maxKstarAssets?: number;
  traceId?: string;
  taskRunId?: string;
}

/** 统一问答流的产物事件：在 StreamEvent 之上补充严格协议字段
 *  （KB 内联证据 refs、无资料/低置信声明与未找到标记）。 */
export interface KbAgentStreamEvent extends StreamEvent {
  evidence?: Array<{
    source: string;
    scope: string;
    path: string;
    chunkIdx: number;
    snippet?: string;
    score?: number;
    spaceId?: string;
  }>;
  noMaterial?: boolean;
  reason?: 'no_material' | 'low_confidence';
  /** 明确"未找到/无相关"结论：渲染层据此把回答按浅灰提示块展示。 */
  notFound?: boolean;
}

export interface KbAgentDeps {
  stream?: typeof streamChatWithModel;
  recordTrace?: (input: RecordCognitionContextTraceInput) => Promise<void>;
  now?: () => Date;
}

function normalizedHistory(history: KbAgentInput['history']): string {
  const rows = (history || [])
    .filter(row => row && (row.role === 'user' || row.role === 'assistant') && typeof row.content === 'string')
    .slice(-12)
    .map(row => `${row.role === 'user' ? '用户' : '助手'}：${row.content}`);
  return rows.length ? `\n\n## Conversation history\n${rows.join('\n')}` : '';
}

function knowledgeSessionId(userId: string, spaceId?: string | null, dir?: string | null): string {
  const scope = `${spaceId || ''}\n${dir || ''}`;
  const digest = createHash('sha256').update(scope).digest('hex').slice(0, 16);
  return `aside-kbqa-agent-${userId}-${digest}`;
}

function contextEvent(packet: Awaited<ReturnType<typeof buildCognitionKBContext>>): StreamEvent {
  return {
    type: 'event',
    event: {
      stream: 'cognition_context',
      data: {
        trace_id: packet.traceId,
        mode: packet.mode,
        kb_chunks: packet.kb.chunks.length,
        ontology_records: packet.ontology.records.length,
        kstar_assets: packet.kstar.applicableAssets.length,
        math_graph_nodes: packet.mathGraph?.nodes.length ?? 0,
        math_graph_edges: packet.mathGraph?.edges.length ?? 0,
        degradation: packet.degradation,
      },
    },
  };
}

export async function* kbAgentStream(
  userId: string,
  input: KbAgentInput,
  deps: KbAgentDeps = {},
): AsyncGenerator<KbAgentStreamEvent, void, unknown> {
  const query = String(input.query || '').trim();
  if (!query) {
    yield { type: 'error', text: 'empty question' };
    return;
  }
  const mode: CognitionContextMode = input.mode === 'strict_kb'
    || input.mode === 'kb_agent' || input.mode === 'core_agent'
    ? input.mode : 'kb_agent';
  const turnStartedAt = Date.now();
  try {
    const traceId = input.traceId ?? crypto.randomUUID();
    const taskRunId = `kbqa-${traceId.replace(/-/g, '')}`;
    const packet = await buildCognitionKBContext({
      query,
      userId,
      mode,
      traceId: input.traceId ?? traceId,
      taskRunId: input.taskRunId ?? taskRunId,
      ...(input.spaceId ? { spaceId: input.spaceId } : {}),
      ...(input.dir ? { dir: input.dir } : {}),
      ...(input.cid ? { cid: input.cid } : {}),
      ...(Number.isFinite(input.maxKbChunks) ? { maxKbChunks: input.maxKbChunks } : {}),
      ...(Number.isFinite(input.maxOntologyRecords) ? { maxOntologyRecords: input.maxOntologyRecords } : {}),
      ...(Number.isFinite(input.maxKstarAssets) ? { maxKstarAssets: input.maxKstarAssets } : {}),
    }, {
      ...(deps.now ? { now: deps.now } : {}),
      recordTrace: async traceInput => {
        if (deps.recordTrace) await deps.recordTrace(traceInput);
        else await recordCognitionContextTrace(userId, traceInput);
      },
    });
    log.info('knowledge agent turn start', {
      user_id: maskId(userId),
      mode,
      trace_id: packet.traceId,
      kb_chunks: packet.kb.chunks.length,
      ontology_records: packet.ontology.records.length,
      kstar_assets: packet.kstar.applicableAssets.length,
    });
    // ── 统一模式的严格保证：KB 无证据（或仅低置信）且本体/KSTAR 也没有可用
    // 记录时，不调用模型，直接确定性回复"未找到/存疑"——把严格模式的防编造
    // 协议从提示词约束升级为管道级行为。KB 有缺口但本体/KSTAR 有命中时仍
    // 放行，由智能体综合多源上下文作答。
    if (packet.kb.noMaterial
      && !packet.ontology.records.length
      && !packet.kstar.applicableAssets.length) {
      yield contextEvent(packet);
      const reason: 'no_material' | 'low_confidence' = packet.kb.reason === 'low_confidence'
        ? 'low_confidence'
        : 'no_material';
      const noMaterialReply: KbAgentStreamEvent = {
        type: 'final',
        text: reason === 'low_confidence'
          ? '找到的相关资料很弱，无法给出可靠回答。建议换个问法或补充资料。'
          : '资料中未找到与问题相关的内容。我是只基于当前资料库回答的问答助手：可以把问题问得更具体（例如「某文件讲了什么」），或补充资料后再问。',
        noMaterial: true,
        reason,
        evidence: [],
        notFound: true,
      };
      yield noMaterialReply;
      return;
    }
    yield contextEvent(packet);
    // 统一模式同样给 final 携带 KB 内联证据：答案文本中的 path#chunk N 引用
    // 与引用 chips / 原文跳转复用严格模式同一套渲染路径。
    const kbEvidence: KbAgentStreamEvent['evidence'] = packet.kb.chunks.map((chunk) => ({
      source: chunk.source || 'library',
      scope: chunk.scope || 'global',
      path: chunk.path,
      chunkIdx: chunk.chunkIndex,
      snippet: chunk.text,
      score: chunk.score,
      ...(input.spaceId ? { spaceId: input.spaceId } : {}),
    }));
    const stream = deps.stream || streamChatWithModel;
    const events = stream({
      userId,
      message: query,
      sessionId: knowledgeSessionId(userId, input.spaceId, input.dir),
      systemPrompt: `${KB_AGENT_SYSTEM_PROMPT}\n\n${formatCognitionContextPrompt(packet)}${normalizedHistory(input.history)}`,
      skillList: [],
      toolAllowlist: KB_AGENT_TOOL_ALLOWLIST,
      toolDenylist: KB_AGENT_TOOL_DENYLIST,
      ...(input.cid ? { cid: input.cid } : {}),
      ...(input.spaceId ? { spaceId: input.spaceId } : {}),
      ...(input.model ? { modelOverride: input.model } : {}),
      abortSignal: null,
    });
    for await (const event of events) {
      if (event.type === 'final') {
        const verification = verifyCognitionAnswer(event.text || '', packet);
        const citations = buildCognitionCitations(packet, verification);
        const answerText = event.text || '';
        const outputHash = createHash('sha256').update(answerText).digest('hex');
        try {
          const traceInput = {
            userId,
            traceId: packet.traceId,
            taskRunId,
            entry: 'kbqa_agent' as const,
            mode,
            eventType: 'answer_verified' as const,
            query,
            packet,
            verification,
            outputHash,
            latencyMs: Date.now() - turnStartedAt,
            tokenCost: packet.tokenBudget.total,
          };
          if (deps.recordTrace) await deps.recordTrace(traceInput);
          else await recordCognitionContextTrace(userId, traceInput);
        } catch (traceError) {
          log.warn('knowledge agent answer trace failed', {
            user_id: maskId(userId),
            trace_id: packet.traceId,
            error: (traceError as Error).message,
          });
        }
        const learningCandidates = citations.conflicts.flatMap(conflict => {
          try { return [buildMathConflictCandidateDraft(conflict)]; } catch { return []; }
        });
        if (learningCandidates.length) {
          yield {
            type: 'event',
            event: {
              stream: 'learning_candidates',
              data: { trace_id: packet.traceId, candidates: learningCandidates },
            },
          };
        }
        yield {
          type: 'event',
          event: {
            stream: 'answer_citations',
            data: citations,
          },
        };
        if (verification.status !== 'pass') {
          yield {
            type: 'event',
            event: {
              stream: 'answer_verification',
              data: {
                status: verification.status,
                trace_id: packet.traceId,
                hallucinated_citations: verification.hallucinatedCitations,
                unsupported_source_types: verification.unsupportedSourceTypes,
                candidate_citations: verification.candidateCitations,
                issues: verification.issues,
              },
            },
          };
        }
        yield { ...event, evidence: kbEvidence };
        continue;
      }
      yield event;
    }
  } catch (error) {
    log.warn('knowledge agent turn failed', {
      user_id: maskId(userId),
      mode,
      error: (error as Error).message,
    });
    yield { type: 'error', text: (error as Error).message };
  }
}
