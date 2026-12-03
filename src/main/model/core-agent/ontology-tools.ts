/** 按任务时间、对象和显式模块引用读取本体；查询不会保存任务临时安排。 */
import type { AgentTool } from '#core-agent';
import type { CognitionEditHost } from '../../features/cognition/edit-service';
import { OntologyError, validateOntologyId } from '../../features/cognition/ontology/model';
import { localCalendarDay } from '../../features/cognition/ontology/calendar-day';
import { recordOntologyQueryEmptyResult, recordOntologyQueryReadReceipt, type OntologyQueryReadRef } from '../../features/cognition/ontology/query-receipt';
import {
  ONTOLOGY_TASK_USAGE_RECEIPT_POLICY,
  runOntologyTaskQuery,
} from '../../features/cognition/ontology/task-query';
import type { ResolvePersonalFieldsRequest } from '../../features/cognition_kernel/types';
import { createLogger } from '../../logger';
import { t } from '../../i18n';
import { MANAGEMENT_PAGE_TOKENS, managementContentChunk, managementReadVersion } from '../../features/cognition/management-read';
import { readOntologyInventory, readOntologyManagementRecord } from '../../features/cognition/ontology/inventory';
import { resolveOntologyRecordRefForUser } from '../../features/cognition/ontology/record-ref';
import { esticogseedToolResultTokens } from '../../util/tool-result-cap';
import { logErrorRef, maskId } from '../../util/log-redact';
import { cognitionQueryFailure, queryModuleId } from './cognition-query-error';

const log = createLogger('ontology-query');

export interface OntologyToolsOptions extends Partial<CognitionEditHost> {
  userId: string;
  turnId?: string;
  /** 读取/空查询回执的记账 id；优先用当前 KSTAR 任务 id，缺省回退 turnId。 */
  receiptRunId?: string | (() => Promise<string | undefined>);
  context?: ResolvePersonalFieldsRequest['context'];
}
type ToolInput = Record<string, unknown>;

const INVENTORY_READ_KINDS = new Set(['module', 'definition', 'entity', 'assertion', 'rule', 'reference']);
function readRefForRecord(record: Record<string, unknown> | undefined): OntologyQueryReadRef | undefined {
  if (!record || typeof record.id !== 'string' || typeof record.version !== 'number') return undefined;
  const kind = String(record.kind || '');
  if (!INVENTORY_READ_KINDS.has(kind)) return undefined;
  const moduleId = kind === 'module' ? record.id : typeof record.moduleId === 'string' ? record.moduleId : '';
  const sourceKind = String((record.source as Record<string, unknown> | undefined)?.kind || '');
  if (!moduleId || !['user', 'candidate', 'legacy'].includes(sourceKind)) return undefined;
  return {
    moduleId, recordId: record.id, recordVersion: record.version,
    kind: kind as OntologyQueryReadRef['kind'], sourceKind: sourceKind as OntologyQueryReadRef['sourceKind'],
  };
}

/** 盘点返回的完整记录同样算“读过”；否则模型按盘点声明 read 会被审计误判为无回执。 */
function inventoryReadRefs(records: readonly Record<string, unknown>[]): OntologyQueryReadRef[] {
  const refs = new Map<string, OntologyQueryReadRef>();
  for (const entry of records) {
    const ref = readRefForRecord(entry?.record as Record<string, unknown> | undefined);
    if (ref) refs.set(`${ref.moduleId}:${ref.recordId}:${ref.recordVersion}`, ref);
  }
  return [...refs.values()].slice(0, 150);
}

async function resolveReceiptRunId(options: OntologyToolsOptions): Promise<string | undefined> {
  if (typeof options.receiptRunId === 'string') return options.receiptRunId;
  if (typeof options.receiptRunId === 'function') {
    try { return await options.receiptRunId() || options.turnId; } catch { return options.turnId; }
  }
  if (options.cid) {
    try {
      const { readKstarTaskLifecycle } = await import('../../features/kstar/lifecycle-adapter');
      const lifecycle = await readKstarTaskLifecycle(options.userId, options.cid);
      if (lifecycle.task?.id) return lifecycle.task.id;
    } catch {
      // 无任务或任务不可读时按回合记账。
    }
  }
  return options.turnId;
}
export function createOntologyTools(options: OntologyToolsOptions): AgentTool[] {
  const tool: AgentTool = {
    name: 'cognition_ontology_query',
    executionMode: 'parallel',
    description:
      '查询本体：按主题查当前/历史事实与任务规则。moduleId只能填查询结果ID；只有名称先填query，不猜ID。'
      + '只读；结果带来源和版本，unknown=开始时间或条件未确认。'
      + 'rule的matched只表示条件匹配，不代表已检查/采用/执行；default/required/suggestion按原等级。truncated非零=结果不完整，不能断言全覆盖。'
      + '带query查；recordId读全文（大条目用contentCursor分批）；都不带分页列全部（默认25最多50，含私有/暂停/归档，来源不可读给占位）；可按moduleId读模块子树或kind筛选。'
      + '主题查询不返回仅自己可见和其他项目/工作区内容；scopeExcluded只报排除数，modules空但scopeExcluded非零=存在但未提供，不能断言为空。失败按指引处理，不等于不存在。'
      + '空结果不等于没有知识：主体不明先问或换名重试；为空时预测记checked_empty（查询词、returned=0），不要记not_applicable。用户过往结论/薄弱点/旧话题先查再答；无记录不猜。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: '要查询的人物、项目、关系或主题；建议传 1-2 个简短核心词（如 工时、报销、周报接收人），避免拼接多个长短语。' },
        recordId: { type: 'string', maxLength: 160, description: '读取该条完整内容的管理合同；正式本体记录 ID，也接受 mod-<模块>/<记录> 引用和旧资产 ID（先用主题查询或全量分页拿到）。' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '全量分页每页条数，默认25。' },
        cursor: { type: 'string', description: '全量分页上页 nextCursor；仅分页一致性，不是授权。' },
        expectedRevision: { type: 'integer', minimum: 0, description: '延续分页或单条读取时要求的主档 revision；变化拒绝，不能拼接新旧版本。' },
        contentCursor: { anyOf: [{ type: 'integer', const: 0 }, { type: 'string' }], description: '超大完整JSON分块：0开始，再用nextContentCursor。recordId读取与主题查询超大结果都适用；每批回源核来源与版本，全部拼接才是全文。' },
        moduleId: { type: 'string', maxLength: 160, description: '可选。此前查询结果中的正式本体 ID，不是显示名称；只有名称时先填 query。省略 query/recordId 时，只列该模块与它下属的全部记录。' },
        kind: { type: 'string', enum: ['module', 'definition', 'entity', 'assertion', 'rule', 'reference'], description: '可选。省略 query/recordId 时只看某一类本体记录。' },
        at: { type: 'string', maxLength: 10, description: '可选。查询哪一天的现实事实，格式 YYYY-MM-DD；缺省为今天。' },
        purpose: { type: 'string', maxLength: 200, description: '可选。任务目的的简短标记，用于判断规则条件。' },
        taskKind: { type: 'string', maxLength: 200, description: '可选。任务类型，用于判断规则条件。' },
        entityId: { type: 'string', maxLength: 160, description: '可选。此任务涉及的对象 ID。' },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(input: ToolInput) {
      try {
        if (input.recordId !== undefined) {
          const resolved = await resolveOntologyRecordRefForUser(options.userId, String(input.recordId));
          const recordId = validateOntologyId(resolved.recordId);
          const result = await readOntologyManagementRecord(options.userId, recordId, input.contentCursor, input.expectedRevision);
          if (input.contentCursor === undefined && esticogseedToolResultTokens(JSON.stringify(result.content)) > MANAGEMENT_PAGE_TOKENS)
            return { content: JSON.stringify({ mode: 'manage', id: recordId, contentState: 'requires_chunk_read', managementRead: { mode: 'manage', recordId, contentCursor: 0, expectedRevision: result.doc.revision }, useBoundary: t('cognition.read.use_boundary') }) };
          if (input.contentCursor === undefined || input.contentCursor === 0 || input.contentCursor === '0') {
            const receiptRunId = await resolveReceiptRunId(options);
            const ref = readRefForRecord(result.record as unknown as Record<string, unknown>);
            if (receiptRunId && ref) {
              try {
                await recordOntologyQueryReadReceipt(options.userId, receiptRunId, [ref]);
              } catch (error) {
                log.warn('ontology record read receipt failed', {
                  userId: maskId(options.userId), runId: maskId(receiptRunId), error: logErrorRef(error as Error),
                });
              }
            }
          }
          return { content: JSON.stringify(result.content) };
        }
        const query = typeof input.query === 'string' ? input.query.trim() : '';
        if (input.query !== undefined && typeof input.query !== 'string') throw new OntologyError('invalid_input', '请输入不超过200字的查询主题');
        if (input.query !== undefined && !query) throw new OntologyError('invalid_input', 'query 不能为空；要列全量请省略 query 和 recordId');
        if (!query) {
          const filters = ['at', 'purpose', 'taskKind', 'entityId']
            .filter(field => input[field] !== undefined && input[field] !== '');
          if (filters.length) throw new OntologyError('invalid_input', `全量分页不接受 ${filters.join('/')} 过滤参数；请提供 query 或 recordId`);
          if (input.contentCursor !== undefined) throw new OntologyError('invalid_input', 'contentCursor 需要配合 query 或 recordId');
          const page = await readOntologyInventory(options.userId, {
            limit: input.limit, cursor: input.cursor, expectedRevision: input.expectedRevision,
            ...(input.moduleId !== undefined ? { moduleId: input.moduleId } : {}),
            ...(input.kind !== undefined ? { kind: input.kind } : {}),
          });
          const receiptRunId = await resolveReceiptRunId(options);
          const refs = inventoryReadRefs(page.records);
          if (receiptRunId && refs.length) {
            try {
              await recordOntologyQueryReadReceipt(options.userId, receiptRunId, refs);
            } catch (error) {
              log.warn('ontology inventory read receipt failed', {
                userId: maskId(options.userId), runId: maskId(receiptRunId), error: logErrorRef(error as Error),
              });
            }
          }
          return { content: JSON.stringify(page) };
        }
        if (query.length > 200) throw new OntologyError('invalid_input', '请输入不超过200字的查询主题');
        const moduleId = queryModuleId(input.moduleId);
        for (const field of ['purpose', 'taskKind'] as const) if (typeof input[field] === 'string' && input[field]!.length > 200) throw new OntologyError('invalid_input', `${field} is too long`);
        const at = typeof input.at === 'string' && input.at ? input.at : localCalendarDay();
        const result = await runOntologyTaskQuery({
          userId: options.userId,
          context: options.context,
          query,
          moduleId,
          at,
          ...(typeof input.purpose === 'string' && input.purpose ? { purpose: input.purpose } : {}),
          ...(typeof input.taskKind === 'string' && input.taskKind ? { taskKind: input.taskKind } : {}),
          ...(typeof input.entityId === 'string' && input.entityId ? { entityId: input.entityId } : {}),
        });
        const excludedCount = result.scopeExcluded.ownerOnly.modules + result.scopeExcluded.ownerOnly.records
          + result.scopeExcluded.otherScope.modules + result.scopeExcluded.otherScope.records;
        const empty = !result.modules.length && !result.records.length && !result.facts.length
          && !result.uncertainFacts.length && !result.rules.length && !result.searchTruncated
          && Object.values(result.truncated).every((count) => count === 0);
        const receiptRunId = await resolveReceiptRunId(options);
        let queryAttemptId: string | undefined;
        if (empty && receiptRunId && input.contentCursor === undefined) {
          try {
            const attempt = await recordOntologyQueryEmptyResult(options.userId, receiptRunId, {
              query, scopeExcludedCount: excludedCount,
            });
            queryAttemptId = attempt?.id;
          } catch (error) {
            log.warn('ontology empty query attempt receipt failed', {
              userId: maskId(options.userId), turnId: maskId(receiptRunId), error: logErrorRef(error as Error),
            });
          }
        }
        const { readRefs: _readRefs, ...semantic } = result;
        const basePayload = { ...semantic,
          ...(empty ? {
            emptyResult: true,
            emptyResultHint: excludedCount > 0
              ? (result.availableModules?.length
                ? 'No matching records were returned, and some ontology content was excluded by scope. This is not proof that no knowledge exists: inspect availableModules to retry with a shorter core keyword or explicit moduleId, or ask the user; do not declare checked_empty for scope-hidden content.'
                : 'No matching records were returned, but some ontology content was excluded by scope. This is not proof that no knowledge exists: ask the user or retry with the exact subject, and do not declare checked_empty for scope-hidden content.')
              : result.availableModules?.length
                ? 'No matching records for this query. An empty result is not proof that no knowledge exists: inspect availableModules and retry with a shorter core keyword or explicit moduleId if any visible module could be relevant. If it is still empty, declare checked_empty with this query and returned=0 in the forecast.'
                : 'No matching records for this query. An empty result is not proof that no knowledge exists: if the task has a specific person/project subject you are unsure about, ask the user or retry with the exact name. If it is still empty, declare checked_empty with this query and returned=0 in the forecast.',
          } : {}),
          ...(queryAttemptId ? { queryAttemptId } : {}),
          usageReceiptPolicy: ONTOLOGY_TASK_USAGE_RECEIPT_POLICY };
        if (input.contentCursor === undefined && esticogseedToolResultTokens(JSON.stringify(basePayload)) > MANAGEMENT_PAGE_TOKENS) {
          // 超预算不再整包返回或让模型自己猜游标：给出可直接续读的分块入口，
          // 每个分块仍会重跑同一查询与来源准入。回执等正文真正下发时再记，
          // 只给入口不算“读到”。
          return { content: JSON.stringify({ mode: 'task', query, contentState: 'requires_chunk_read',
            revision: result.revision,
            managementRead: { mode: 'task', query, contentCursor: 0, at,
              ...(input.moduleId !== undefined ? { moduleId: input.moduleId } : {}),
              ...(typeof input.purpose === 'string' && input.purpose ? { purpose: input.purpose } : {}),
              ...(typeof input.taskKind === 'string' && input.taskKind ? { taskKind: input.taskKind } : {}),
              ...(typeof input.entityId === 'string' && input.entityId ? { entityId: input.entityId } : {}) },
            readReceipt: { status: options.turnId ? 'deferred_until_chunk' : 'no_turn_id' },
            useBoundary: t('cognition.read.use_boundary') }) };
        }
        let readReceiptId: string | undefined;
        let readReceiptStatus: 'recorded' | 'unavailable' | 'no_turn_id' | 'no_result_refs' | 'not_repeated' = 'no_turn_id';
        const firstChunk = input.contentCursor === 0 || input.contentCursor === '0';
        if (receiptRunId && (input.contentCursor === undefined || firstChunk)) {
          try {
            const receipt = await recordOntologyQueryReadReceipt(options.userId, receiptRunId, result.readRefs);
            readReceiptId = receipt?.id;
            readReceiptStatus = receipt ? 'recorded' : 'no_result_refs';
          } catch (error) {
            readReceiptStatus = 'unavailable';
            log.warn('ontology query read receipt failed', { userId: maskId(options.userId), turnId: maskId(receiptRunId), error: logErrorRef(error as Error) });
          }
        } else if (input.contentCursor !== undefined) {
          readReceiptStatus = 'not_repeated';
        }
        const payload = { ...basePayload,
          readReceipt: { status: readReceiptStatus, ...(readReceiptId ? { id: readReceiptId } : {}) } };
        if (input.contentCursor !== undefined) {
          // Keep the original task path and re-run all admission checks above
          // on EVERY chunk. A receipt is operational read bookkeeping, not
          // stable semantic content or authority to read a stored result ref.
          const { readReceipt, ...semantic } = payload;
          const taskKey = 'task-' + managementReadVersion({ query, at, moduleId: input.moduleId, purpose: input.purpose,
            taskKind: input.taskKind, entityId: input.entityId, context: options.context });
          const part = managementContentChunk(options.userId, 'ontology', taskKey, { mode: 'task', ...semantic }, input.contentCursor);
          return { content: JSON.stringify({ ...part, readReceipt }) };
        }
        return { content: JSON.stringify(payload, null, 2) };
      } catch (error) {
        return cognitionQueryFailure('cognition_ontology_query', error, options.userId);
      }
    },
  };
  return [tool];
}
