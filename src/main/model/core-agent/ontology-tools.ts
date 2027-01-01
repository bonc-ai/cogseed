/** 按任务时间、对象和显式模块引用读取本体（ONTOLOGY.md 单一真源）；查询不会保存任务临时安排。 */
import type { AgentTool, ToolContext } from '#core-agent';
import type { CognitionEditHost } from '../../features/cognition/edit-service';
import { isCalendarDate, OntologyError, type OntologyTaskScopeContext } from '../../features/cognition/ontology-primitives';
import { localCalendarDay } from '../../features/cognition/ontology-shared/calendar-day';
import { recordOntologyQueryEmptyResult, recordOntologyQueryReadReceipt, type OntologyQueryReadRef } from '../../features/cognition/ontology-shared/query-receipt';
import {
  ONTOLOGY_TASK_USAGE_RECEIPT_POLICY,
  ONTOLOGY_TASK_USE_BOUNDARY,
} from '../../features/cognition/ontology-md/task-query';
import { createLogger } from '../../logger';
import { t } from '../../i18n';
import { MANAGEMENT_PAGE_TOKENS, managementContentChunk, managementReadVersion } from '../../features/cognition/management-read';
import {
  readOntologyMdRecord,
  queryOntologyMdInventory,
  runOntologyMdTaskQueryHybrid,
} from '../../features/cognition/ontology-md/query';
import {
  ontologyMdReadRef,
  ontologyMdTaskContext,
  ontologyMdTopicRefs,
  readOntologyMdTaskTopicHybrid,
} from '../../features/cognition/ontology-md/task-read';
import { recordOntologyMdReadReceipt } from '../../features/cognition/harness/cognition-harness';
import { esticogseedToolResultTokens } from '../../util/tool-result-cap';
import { logErrorRef, maskId } from '../../util/log-redact';
import { cognitionQueryFailure, queryModuleId } from './cognition-query-error';

const log = createLogger('ontology-query');

export interface OntologyTaskReadScope extends OntologyTaskScopeContext {
  agentId?: string;
  resolvedWorkspaceId?: string | null;
  conversationKind?: string;
  taskText?: string;
  purpose?: string;
  fileKinds?: string[];
}

export interface OntologyToolsOptions extends Partial<CognitionEditHost> {
  userId: string;
  turnId?: string;
  /** 读取/空查询回执的记账 id；优先用当前 KSTAR 任务 id，缺省回退 turnId。 */
  receiptRunId?: string | (() => Promise<string | undefined>);
  context?: OntologyTaskReadScope;
  /** Host-only live context; resolved again for every execute, including chunks. */
  resolveContext?: () => Promise<OntologyTaskReadScope>;
}
type ToolInput = Record<string, unknown>;

function parseMdModuleId(raw: unknown): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw === 'string' && raw.startsWith('md:')) {
    const inner = queryModuleId(raw.slice(3));
    if (!inner) throw new OntologyError('invalid_input', 'moduleId must be a formal ontology ID returned by cognition_ontology_query, not a display name.');
    return `md:${inner}`;
  }
  return queryModuleId(raw);
}

async function resolveReceiptRunId(options: OntologyToolsOptions): Promise<string | undefined> {
  if (typeof options.receiptRunId === 'string') return options.receiptRunId;
  if (typeof options.receiptRunId === 'function') {
    try { return await options.receiptRunId() || options.turnId; } catch { return options.turnId; }
  }
  return options.turnId;
}

async function markdownToolResult(options: OntologyToolsOptions, context: OntologyTaskReadScope, input: ToolInput,
  payload: Record<string, unknown>, refs: OntologyQueryReadRef[]) {
  const key = 'md-' + managementReadVersion({
    recordId: input.recordId, query: input.query, moduleId: input.moduleId, limit: input.limit,
    context: ontologyMdTaskContext(context),
  });
  if (input.contentCursor !== undefined) {
    const firstChunk = input.contentCursor === 0 || input.contentCursor === '0';
    const part = managementContentChunk(options.userId, 'ontology', key, payload, input.contentCursor);
    const readReceipt = firstChunk
      ? await recordOntologyMdReadReceipt(options.userId, await resolveReceiptRunId(options), refs)
      : { status: 'not_repeated' };
    return { content: JSON.stringify({ ...part, readReceipt }) };
  }
  if (esticogseedToolResultTokens(JSON.stringify(payload)) > MANAGEMENT_PAGE_TOKENS) {
    return { content: JSON.stringify({ mode: payload.mode, source: 'ontology-md', contentState: 'requires_chunk_read',
      managementRead: {
        ...(input.recordId !== undefined
          ? { recordId: input.recordId, ...(typeof payload.version === 'number' ? { expectedRevision: payload.version } : {}) }
          : {
              ...(input.query !== undefined ? { query: input.query } : {}),
              ...(input.moduleId !== undefined ? { moduleId: input.moduleId } : {}),
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
            }),
        contentCursor: 0,
      },
      useBoundary: t('cognition.read.use_boundary'),
    }) };
  }
  const readReceipt = await recordOntologyMdReadReceipt(options.userId, await resolveReceiptRunId(options), refs);
  return { content: JSON.stringify({ ...payload, readReceipt }) };
}

export function createOntologyTools(options: OntologyToolsOptions): AgentTool[] {
  const tool: AgentTool = {
    name: 'cognition_ontology_query',
    executionMode: 'parallel',
    description:
      '查询本体：按主题查当前/历史事实与任务规则。moduleId只能填查询结果中的正式ID；只有名称时先填query，不猜ID。'
      + '只读；结果带来源和版本，unknown=开始时间或条件未确认。'
      + 'rule的matched只表示条件匹配，不代表已检查/采用/执行；default/required/suggestion按原等级说明。truncated非零=结果不完整，不能断言已全覆盖。'
      + '带query按主题查；带recordId读完整内容（大结果用contentCursor分批）；都不带则列出本体。结构化记录支持分页和kind过滤；Markdown 文档支持按返回的文档ID读取。'
      + '主题查询不返回仅自己可见和其他项目/工作区内容；scopeExcluded只报排除数，modules空但scopeExcluded非零=存在但未提供，不能断言本体为空。失败按指引处理，不等于不存在。'
      + '空结果不等于没有知识：主体不明先问或换名重试；确实为空时预测记checked_empty（查询词、returned=0），不要记not_applicable。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: '要查询的人物、项目、关系或主题；例如 CogSeed、负责人、周报接收人。' },
        recordId: { type: 'string', maxLength: 300, description: '读取完整本体条目。使用查询返回的 md: 或 md-rule:/md-entity:/md-concept: 引用。' },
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
    async execute(input: ToolInput, toolContext?: ToolContext) {
      try {
        const context = options.resolveContext ? await options.resolveContext() : options.context || {};
        const mdContext = ontologyMdTaskContext(context);
        if (input.recordId !== undefined) {
          if (typeof input.recordId !== 'string' || !input.recordId.trim()) {
            throw new OntologyError('invalid_input', 'recordId 不能为空');
          }
          const rawRecordId = input.recordId.trim();
          const record = readOntologyMdRecord(options.userId, rawRecordId, { context: mdContext });
          if (!record) {
            throw new OntologyError('not_found', '该记录当前不存在或不可读取；可用主题查询或资产 id 再试。');
          }
          if (record.accessible === false) {
            throw new OntologyError('not_authorized', '所选本体记录不在当前任务可见范围内');
          }
          const version = Number(record.version);
          if (input.expectedRevision !== undefined && input.expectedRevision !== version)
            throw new OntologyError('baseline_changed', '本体版本已变化');
          const kind = record.kind === 'concept' ? 'definition' : record.kind === 'entity' || record.kind === 'rule' ? record.kind : 'module';
          const ref = ontologyMdReadRef(String(record.ontologyId || record.id), String(record.recordId || `md:${record.id}`), version, kind);
          return await markdownToolResult(options, context, input, {
            ...record,
            usageReceiptPolicy: ONTOLOGY_TASK_USAGE_RECEIPT_POLICY,
          }, ref ? [ref] : []);
        }
        const query = typeof input.query === 'string' ? input.query.trim() : '';
        if (input.query !== undefined && typeof input.query !== 'string') throw new OntologyError('invalid_input', '请输入不超过200字的查询主题');
        if (input.query !== undefined && !query) throw new OntologyError('invalid_input', 'query 不能为空；要列全量请省略 query 和 recordId');
        if (!query) {
          const filters = ['at', 'purpose', 'taskKind', 'entityId']
            .filter(field => input[field] !== undefined && input[field] !== '');
          if (filters.length) throw new OntologyError('invalid_input', `全量分页不接受 ${filters.join('/')} 过滤参数；请提供 query 或 recordId`);
          if (input.kind !== undefined || input.cursor !== undefined || input.expectedRevision !== undefined) {
            throw new OntologyError('invalid_input', 'Markdown 本体按文档列出，按条目查询请传 query 或 recordId。');
          }
          const requestedModule = parseMdModuleId(input.moduleId);
          const inventory = queryOntologyMdInventory(options.userId, {
            ...(requestedModule ? { moduleId: requestedModule } : {}),
            ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
            scope: { context: mdContext },
          });
          const ontologies = Array.isArray(inventory.ontologies)
            ? inventory.ontologies as Array<{ id?: unknown; ontologyId?: unknown; version?: unknown }>
            : [];
          if (requestedModule && Number(inventory.total || 0) === 0) {
            throw new OntologyError('not_found', '所选本体不存在或不可访问');
          }
          const refs: OntologyQueryReadRef[] = ontologies
            .filter((item): item is { id: string; ontologyId?: unknown; version: number } => typeof item.id === 'string' && typeof item.version === 'number')
            .slice(0, 150)
            .map((item) => {
              const docId = typeof item.ontologyId === 'string' && item.ontologyId
                ? item.ontologyId
                : item.id.replace(/^md:/, '');
              return {
                moduleId: docId,
                recordId: `md:${docId}`,
                recordVersion: Math.max(1, Math.trunc(item.version || 1)),
                kind: 'module',
                sourceKind: 'user',
              };
            });
          return await markdownToolResult(options, context, input, inventory, refs);
        }
        if (query.length > 200) throw new OntologyError('invalid_input', '请输入不超过200字的查询主题');
        const requestedModule = parseMdModuleId(input.moduleId);
        for (const field of ['purpose', 'taskKind'] as const) if (typeof input[field] === 'string' && input[field]!.length > 200) throw new OntologyError('invalid_input', `${field} is too long`);
        if (typeof input.at === 'string' && input.at && !isCalendarDate(input.at)) {
          throw new OntologyError('invalid_time', 'query date must be a calendar day');
        }
        if (!input.at && input.entityId === undefined) {
          const result = await readOntologyMdTaskTopicHybrid(
            options.userId,
            query,
            requestedModule,
            context,
            undefined,
            { ...(toolContext?.signal ? { signal: toolContext.signal } : {}) },
          );
          let queryAttemptId: string | undefined;
          if (result.emptyResult && input.contentCursor === undefined) {
            try {
              const attempt = await recordOntologyQueryEmptyResult(options.userId, await resolveReceiptRunId(options), {
                query, scopeExcludedCount: result.scopeExcluded.ownerOnly + result.scopeExcluded.otherScope,
              });
              queryAttemptId = attempt?.id;
            } catch (error) {
              log.warn('markdown ontology empty query attempt receipt failed', { error: logErrorRef(error as Error) });
            }
          }
          return await markdownToolResult(options, context, input,
            { ...result, ...(queryAttemptId ? { queryAttemptId } : {}), usageReceiptPolicy: ONTOLOGY_TASK_USAGE_RECEIPT_POLICY },
            ontologyMdTopicRefs(result));
        }
        const at = typeof input.at === 'string' && input.at ? input.at : localCalendarDay();
        const result = await runOntologyMdTaskQueryHybrid({
          userId: options.userId,
          context: { ...context, ...mdContext, workspaceId: mdContext.workspaceId },
          query,
          ...(requestedModule ? { moduleId: requestedModule } : {}),
          at,
          ...(typeof input.purpose === 'string' && input.purpose ? { purpose: input.purpose } : {}),
          ...(typeof input.taskKind === 'string' && input.taskKind ? { taskKind: input.taskKind } : {}),
          ...(typeof input.entityId === 'string' && input.entityId ? { entityId: input.entityId } : {}),
        }, {
          useBoundary: ONTOLOGY_TASK_USE_BOUNDARY,
          ...(toolContext?.signal ? { signal: toolContext.signal } : {}),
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
              ? 'No matching records were returned, but some ontology content was excluded by scope. This is not proof that no knowledge exists: ask the user or retry with the exact subject, and do not declare checked_empty for scope-hidden content.'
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
            managementRead: { query, contentCursor: 0, at,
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
            taskKind: input.taskKind, entityId: input.entityId, context });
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
