import type { ToolContext, ToolResult } from '#core-agent';
import {
  editOntologyMdInLoop,
  type OntologyMdLoopEditInput,
  type OntologyMdLoopHost,
  type OntologyMdLoopOperation,
} from '../../features/cognition/ontology-md/edit-service';

const createOperations: OntologyMdLoopOperation[] = ['create_ontology', 'upsert_rule', 'upsert_entity', 'upsert_concept'];
const editOperations: OntologyMdLoopOperation[] = ['upsert_rule', 'delete_rule', 'upsert_entity', 'upsert_concept', 'toggle_issue', 'edit_markdown', 'rollback'];

export function ontologyMdToolSchema(create: boolean) {
  const sharedProperties = {
    operation: { type: 'string', enum: create ? createOperations : editOperations },
    ontologyId: { type: 'string', description: create ? '查询返回的目标文档 ID。新建文档时可省略。' : '查询返回的目标文档 ID。' },
    expectedVersion: { type: 'integer', minimum: 1, description: create ? '目标文档的最新查询版本。新建文档除外，其余操作必填。' : '目标文档的最新查询版本，必填。' },
    title: { type: 'string', description: create ? '规则标题或新建本体名称。' : '规则标题。' },
    body: { type: 'string', description: '完整规则正文。' },
    condition: { type: 'string', description: '规则适用条件。' },
    exception: { type: 'string', description: '规则适用的例外。' },
    entityName: { type: 'string' },
    entityType: { type: 'string' },
    summary: { type: 'string' },
    relations: {
      type: 'array', items: { type: 'object', additionalProperties: false,
        properties: { predicate: { type: 'string' }, target: { type: 'string' },
          targetKind: { type: 'string', enum: ['entity', 'ontology', 'skill'] }, status: { type: 'string' }, note: { type: 'string' } },
        required: ['predicate', 'target'] },
    },
    facts: {
      type: 'array', items: { type: 'object', additionalProperties: false,
        properties: { key: { type: 'string' }, value: { type: 'string' }, status: { type: 'string' } },
        required: ['key', 'value'] },
    },
    conceptName: { type: 'string' },
    description: { type: 'string' },
    boundary: { type: 'string' },
  };
  const createOnlyProperties = {
    scope: {
      type: 'string',
      enum: ['personal', 'project', 'workspace'],
      description: '适用范围：personal 表示个人通用（跨所有工作空间生效）；workspace 表示仅当前工作空间生效；project 表示仅当前项目生效。省略时默认沿用当前会话范围。',
    },
    scopeId: { type: 'string' },
    access: {
      type: 'string',
      enum: ['task', 'owner_only'],
      description: '访问权限，默认 "task"。凡是希望助手在当前和后续会话中读取并遵守的偏好或规则，必须使用 "task"；"owner_only" 会对所有助手隐藏该本体（仅用户在本体页本人可见），对话中保存偏好不要传 "owner_only"。',
    },
    rules: {
      type: 'array',
      maxItems: 30,
      description: 'create_ontology 时强烈建议传入：随新建本体一次性原子写入的初始规则列表，避免只创建空白外壳。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', description: '单条规则短标题。' },
          body: { type: 'string', description: '完整规则正文。' },
          condition: { type: 'string', description: '可选适用条件；通用规则留空。' },
          exception: { type: 'string', description: '可选例外说明。' },
        },
        required: ['title', 'body'],
      },
    },
  };
  const editOnlyProperties = {
    previousTitle: { type: 'string', description: '重命名规则时的原标题。' },
    previousEntityName: { type: 'string' },
    issueText: { type: 'string' },
    resolved: { type: 'boolean' },
    find: { type: 'string', description: '精确且唯一的原文片段，与 replace 配对。' },
    replace: { type: 'string' },
    markdown: { type: 'string', description: '整篇 Markdown 新正文，不能与 find/replace 同传。' },
    targetVersion: { type: 'integer', minimum: 1, description: 'rollback 的目标历史版本。' },
  };
  return {
    type: 'object' as const,
    additionalProperties: false,
    description: create ? '新建 Markdown 本体文档，或向已有文档新增项目。' : '编辑或回退已有 Markdown 本体文档。',
    properties: {
      ...sharedProperties,
      ...(create ? createOnlyProperties : editOnlyProperties),
    },
    required: ['operation'],
  };
}

export async function executeOntologyMdTool(host: OntologyMdLoopHost, input: Record<string, unknown>,
  create: boolean, context?: ToolContext): Promise<ToolResult> {
  const blocked = (reason: string) => ({ content: JSON.stringify({ status: 'blocked', reason }), isError: true });
  const allowed = create ? ['target', 'ontologyMd', 'mode', 'reason'] : ['ontologyMd', 'mode', 'reason'];
  if ((create && input.target !== 'ontology') || Object.keys(input).some(key => !allowed.includes(key))) {
    return blocked('请单独提交 Markdown 本体变更。');
  }
  if (!input.ontologyMd || typeof input.ontologyMd !== 'object' || Array.isArray(input.ontologyMd)) {
    return blocked('ontologyMd 参数格式有误。');
  }
  const payload = input.ontologyMd as Partial<OntologyMdLoopEditInput>;
  const schema = ontologyMdToolSchema(create);
  if (!payload.operation || !schema.properties.operation.enum.includes(payload.operation)
    || Object.keys(payload).some(key => !Object.hasOwn(schema.properties, key))
    || typeof input.reason !== 'string') {
    return blocked('Markdown 本体的操作或参数有误。');
  }
  const result = await editOntologyMdInLoop(host.userId, { ...host, signal: context?.signal ?? host.signal,
    onCommitStarted: context?.beginAtomicCommit ?? host.onCommitStarted }, {
    ...payload, operation: payload.operation, reason: input.reason, mode: input.mode as OntologyMdLoopEditInput['mode'],
  }, create);
  if (result.status === 'applied' && result.ontologyId && result.version && host.onCognitionSaveReceipt) {
    const { ontologyId, version, rollbackHint } = result;
    try {
      await host.onCognitionSaveReceipt({
        target: 'ontology',
        id: `md:${ontologyId}`,
        moduleId: ontologyId,
        version,
        outcome: 'ontology-saved',
        summary: result.summary || input.reason,
        ...(rollbackHint ? { mdRollback: { ...rollbackHint, appliedVersion: version } } : {}),
      });
    } catch {
      // The commit succeeded even if the presentation callback fails.
    }
  }
  const requestsUserConfirmation = result.code === 'target_confirmation_required' || Boolean(result.confirmationRequired);
  return {
    content: JSON.stringify(result),
    ...(result.status === 'blocked' ? { isError: true } : {}),
    ...(requestsUserConfirmation ? { requestsUserConfirmation: true } : {}),
  };
}
