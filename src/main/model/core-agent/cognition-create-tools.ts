/** Conversation creation adapter. The host, not model arguments, supplies the
 * real human source, full-preview decision and atomic creation authority. */
import type { AgentTool, ToolContext } from '#core-agent';
import { createCognition, type CognitionCreateInput } from '../../features/cognition/create-service';
import type { OntologyMdLoopHost } from '../../features/cognition/ontology-md/edit-service';
import { OntologyError } from '../../features/cognition/ontology-primitives';
import { executeOntologyMdTool, ontologyMdToolSchema } from './ontology-md-tool-input';

const recordFields = {
  module: ['name', 'description', 'scope'],
  definition: ['moduleId', 'name', 'description', 'definitionKind', 'subjectTypes', 'objectTypes', 'valueType', 'cardinality', 'cardinalityAnchor'],
  entity: ['moduleId', 'typeId', 'name', 'description', 'aliases', 'identityStatus'],
  assertion: ['moduleId', 'subjectId', 'definitionId', 'object', 'validity'],
  rule: ['moduleId', 'name', 'strength', 'condition', 'effect', 'exception'],
  reference: ['moduleId', 'targetModuleId', 'versionPolicy'],
};

export function createCognitionCreateTools(host: OntologyMdLoopHost): AgentTool[] {
  return [{
    name: 'create_cognition',
    description: '按本人明确要求创建本体（target=ontology，传 ontologyMd）或技能包（target=skill，沿用原授权）。先查已有目标，有则用 edit_cognition。宿主展示变更请求确认。新建本体时将全部偏好和规则正文一次传入 create_ontology 的 rules 数组，勿建空壳。遇 target_confirmation_required 停止换名重试，用 confirmationRequired.promptQuestion 询问名称、范围或复用目标。遇 duplicate_ontology_title 用 edit_cognition 更新 existingOntologyId。默认 apply_if_authorized，明确只预览用 propose。仅 applied 且有真实 ID 和版本才可报告已保存，规则还须确认 ruleCount>0 或对应正文已写入。拒绝、取消或仅写策略笔记须说明未成为正式规则。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        target: { type: 'string', enum: ['ontology', 'skill'],
          description: 'ontology：新建本体（陈述性知识：事实/规则/偏好/概念）。skill：新建技能包（程序性知识：流程/模板/范例），正文落技能目录，本体只留描述与指针。' },
        ontologyMd: ontologyMdToolSchema(true),
        cognition: { type: 'object', additionalProperties: false,
          description: '(deprecated legacy fallback; do not use for ONTOLOGY.md) legacy cognition payload.',
          properties: {
            title: { type: 'string', description: '独立可读的短标题。' },
            statement: { type: 'string', description: '完整认知正文，不能省略末尾条件、否定或例外。' },
            contentCategory: { type: 'string', enum: ['rule', 'preference', 'template', 'method', 'lesson', 'unclassified'],
              description: '用户长期回答偏好用preference；其他为浏览分类，不决定T/R/A归属，也不授予执行权限或成熟度。' },
            value: { type: 'string', description: '用途：这条内容帮助完成什么任务、判断或行动；写具体，不复述正文或编造收益。' },
            scope: { type: 'string', description: '现有资产范围，例如 general 或 code。不得扩大本人指令的范围。' },
            scopePolicy: { type: 'object', additionalProperties: true, description: '可选的现有范围限制，ID必须来自宿主提供的真实上下文，不得猜测。' },
            applicableWhen: { type: 'array', items: { type: 'string' }, description: '完整适用情形。' },
            forbiddenWhen: { type: 'array', items: { type: 'string' }, description: '完整禁用与例外情形。' },
          }, required: ['title', 'statement', 'value', 'scope'],
        },
        explanation: { type: 'object', additionalProperties: false,
          description: '(deprecated legacy fallback; do not use for ONTOLOGY.md) legacy ontology explanation.',
          properties: {
            title: { type: 'string', description: '本次本体创建的短标题。' },
            description: { type: 'string', description: '完整变更说明；保存预览同时展示每条本体的全部字段。' },
            value: { type: 'string', description: '用途：这些本体记录帮助识别什么概念、核对什么事实或作出什么判断。' },
            scope: { type: 'string', description: '本人要求的适用范围，例如 general 或 code。' },
            scopePolicy: { type: 'object', additionalProperties: true, description: '现有范围限制；不得猜测上下文ID或扩大本人指令。' },
          }, required: ['title', 'description', 'value', 'scope'],
        },
        ontologyChanges: { type: 'object', additionalProperties: false,
          description: '(deprecated legacy fallback; do not use for ONTOLOGY.md) legacy 6-table ontology changes.',
          properties: {
            actions: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false,
              properties: {
                intent: { type: 'string', enum: ['create'] },
                recordId: { type: 'string', description: '本组唯一安全ID；不能与已有记录冲突。' },
                sourceLabel: { type: 'string', description: '简短说明，不构成身份或授权凭证。' },
                record: { type: 'object', additionalProperties: true,
                  description: '必须带kind，moduleId在record内。联合R：{kind:"rule",moduleId,name,requirementSource:"cognition_body",strength,condition:null,effect:{kind:"note"},exception:""}，并给该R唯一current/sharedBody引用。独立R用requirement正文。rule不支持description/scope。无id/version/status/source/时间字段。各类型必填见anyOf。',
                  properties: {
                    kind: { type: 'string', enum: ['module', 'definition', 'entity', 'assertion', 'rule', 'reference'] },
                    moduleId: { type: 'string', description: '已查询的模块ID或本组新建模块recordId。' },
                    name: { type: 'string' }, description: { type: 'string' },
                    scope: { type: 'object', additionalProperties: false, properties: {
                      kind: { type: 'string', enum: ['personal', 'project', 'workspace'] },
                      id: { type: 'string', description: 'project/workspace必填真实上下文ID；personal不得填。' },
                    }, required: ['kind'] },
                    summaryPoints: { type: 'array', maxItems: 5, description: '可选：模块的阅读结论，最多5条；普通创建不要求。', items: {
                      type: 'object', additionalProperties: false,
                      properties: { text: { type: 'string' }, evidenceIds: { type: 'array', items: { type: 'string' } } },
                      required: ['text', 'evidenceIds'],
                    } },
                    scopeNote: { type: 'string', description: '可选：模块范围说明，最多300字；普通创建不要求。' },
                    definitionKind: { type: 'string', enum: ['type', 'relation', 'attribute'] },
                    subjectTypes: { type: 'array', items: { type: 'string' }, description: '主体类型端点：填 definitionKind="type" 的 definition 记录 recordId（不是"text"/"entity"等类型名）；可用本组新建或同模块既有类型。' },
                    objectTypes: { type: 'array', items: { type: 'string' }, description: '对象类型端点：填 definitionKind="type" 的 definition 记录 recordId（不是"text"/"entity"等类型名）；可用本组新建或同模块既有类型。' },
                    valueType: { type: 'string', enum: ['entity', 'text', 'number', 'boolean', 'date'] },
                    cardinality: { type: 'string', enum: ['one', 'many'] },
                    cardinalityAnchor: { type: 'string', enum: ['subject', 'object'] },
                    typeId: { type: 'string' }, aliases: { type: 'array', items: { type: 'string' } },
                    identityStatus: { type: 'string', enum: ['confirmed', 'unresolved'] },
                    subjectId: { type: 'string' }, definitionId: { type: 'string' },
                    object: { type: 'object', description: '实体值{kind:"entity",id}；文字/数字/布尔/日期值{kind:"literal",valueType,value}。' },
                    validity: { type: 'object', description: '事实有效期{from:日期或null,until:日期或null,precision:"day"|"month",timezone:有效时区}；未知日期为null，不猜日期。' },
                    requirement: { type: 'string', description: '完整规则正文；联合共享R若传此字段必须逐字等于本组cognition.statement，优先用requirementSource避免重复抄写。' },
                    requirementSource: { type: 'string', enum: ['cognition_body'], description: '仅joint的本组共享R：明确引用完整cognition.statement；给该R唯一current/sharedBody:true引用。宿主解析后不存第二份正文。不能用于独立R、T/A或其他目标。' },
                    strength: { type: 'string', enum: ['required', 'default', 'suggestion', 'logic'], description: '必须/禁止保留required，不降为default；普通偏好按其真实强度。' },
                    condition: { type: ['object', 'null'], description: '自然语言条件缺可信任务适配时用null；不可把原文直接写成字符串或捏造task字段。' },
                    effect: { type: 'object', description: '无明确可执行适配时{kind:"note"}；required+note合法，不捏造章节、收件人或任务词汇。' },
                    exception: { type: 'string', description: '完整原文例外；无例外用空字符串，不用null。' },
                    targetModuleId: { type: 'string' }, targetRecordId: { type: 'string' },
                    versionPolicy: { type: 'string', enum: ['current', 'pinned'] }, targetVersion: { type: 'integer', minimum: 1 },
                  }, required: ['kind'],
                  anyOf: Object.entries(recordFields).map(([kind, fields]) => ({
                    type: 'object', properties: { kind: { const: kind } }, required: ['kind', ...fields],
                    ...(kind === 'rule' ? { anyOf: [{ required: ['requirement'] }, { required: ['requirementSource'] }] } : {}),
                  })),
                },
              }, required: ['intent', 'recordId', 'sourceLabel', 'record'],
            } },
            refs: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
              moduleId: { type: 'string' }, recordId: { type: 'string' },
              versionPolicy: { type: 'string', enum: ['current', 'pinned'] }, targetVersion: { type: 'integer', minimum: 1 },
              sharedBody: { type: 'boolean', description: '仅本组共享R可为true，正文归认知所有，不造第二份正文。' },
            }, required: ['moduleId', 'recordId', 'versionPolicy'] } },
            reason: { type: 'string' },
          }, required: ['actions', 'reason'],
        },
        expectedOntologyRevision: { type: 'integer', minimum: 0, description: '(deprecated legacy fallback; do not use for ONTOLOGY.md)' },
        mode: { type: 'string', enum: ['apply_if_authorized', 'propose'],
          description: '普通创建使用 apply_if_authorized 或省略，Markdown 本体由宿主发起确认。明确只预览时用 propose。' },
        reason: { type: 'string', description: '本次创建原因，不能替代真实用户来源或确认。' },
      }, required: ['target', 'reason'],
    },
    async execute(input: Record<string, unknown>, context?: ToolContext) {
      try {
        if (Object.hasOwn(input, 'ontologyMd')) return await executeOntologyMdTool(host, input, true, context);
        const result = await createCognition(host.userId, { ...host, signal: context?.signal ?? host.signal,
          onCommitStarted: context?.beginAtomicCommit ?? host.onCommitStarted }, input as unknown as CognitionCreateInput);
        return { content: JSON.stringify(result), ...(result.status === 'blocked' ? { isError: true } : {}) };
      } catch (error) {
        if (error instanceof OntologyError) {
          const issues = Array.isArray(error.details.issues) ? error.details.issues
            .filter((row): row is { path: string; message: string } => !!row && typeof row === 'object'
              && typeof row.path === 'string' && typeof row.message === 'string')
            .map(row => ({ path: row.path, message: row.message })) : undefined;
          return { content: JSON.stringify({ status: 'blocked', code: error.code, reason: error.message,
            ...(issues?.length ? { issues } : {}) }), isError: true };
        }
        return { content: `create_cognition: ${error instanceof Error ? error.message : '创建失败'}`, isError: true };
      }
    },
  }];
}
