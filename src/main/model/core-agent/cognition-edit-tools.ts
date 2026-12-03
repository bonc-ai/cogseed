/** One model adapter; authorization and atomic writes belong to the feature. */
import type { AgentTool, ToolContext } from '#core-agent';
import { editCognition, type CognitionEditHost, type CognitionEditInput } from '../../features/cognition/edit-service';

/** The tool advertises `organizeActions`; the service contract calls it
 *  `actions`. Keep the adapter here so the model-facing schema can stay
 *  descriptive without leaking a second name into the service. */
export function normalizeCognitionEditToolInput(input: Record<string, unknown>): Record<string, unknown> {
  if (input.operation === 'organize' && input.actions === undefined && Array.isArray(input.organizeActions)) {
    const { organizeActions, ...rest } = input;
    return { ...rest, actions: organizeActions };
  }
  return input;
}

export function createCognitionEditTools(host: CognitionEditHost): AgentTool[] {
  return [{
    name: 'edit_cognition',
    description: '按当前用户明确指令修改已有本体记录或整批整理本体。先查正文和版本（cognition_ontology_query），再提交一次完整修改。operation=organize 整批整理：先按 moduleId+kind 盘点，再提交同模块内 update/archive/restore/merge（合并单独一条）；宿主弹出逐条差异的确认卡，用户点允许后作为一条命令落盘，拒绝或超时不保存；不需要用户事先在原话里点名模块。模块记录本身不能在 organize 里归档或恢复，模块生命周期只在本体页面操作；来源为旧投影（legacy）的记录只读，不能整理；mod-skills 的技能引用是技能绑定，不是整理对象。operation=undo 用回执撤销整批。mode=propose 只预览不保存。旧资产编辑已下线，target 只能填本体记录 ID。',
    inputSchema: { type: 'object', properties: {
      operation: { type: 'string', enum: ['organize', 'undo'], description: 'organize：整批整理本体，使用 moduleId/organizeActions/expectedOntologyRevision。undo：按整理回执撤销，使用 commandId/expectedOntologyRevision。' },
      moduleId: { type: 'string', description: 'organize 的整理范围：此前盘点得到的正式本体模块 ID；省略表示全部本体（确认卡会写明范围）。' },
      commandId: { type: 'string', description: 'undo 要撤销的整理命令回执 id（organize 返回的 commandId）。' },
      organizeActions: { type: 'array', maxItems: 50, items: { type: 'object', properties: {
        intent: { type: 'string', enum: ['update', 'archive', 'restore', 'merge', 'purge'], description: 'purge：彻底擦除该记录的正文与全部历史（不可恢复），只在用户明确要求「彻底删除/物理删除」这条记录时使用；活动模块与定义类记录必须先归档才能 purge。' },
        recordId: { type: 'string' }, expectedVersion: { type: 'integer', minimum: 1 },
        patch: { type: 'object', additionalProperties: true, description: 'update 的新字段值；事实不能整条覆盖，用 correct/change。' },
        targetId: { type: 'string', description: 'merge 的目标身份。' }, expectedTargetVersion: { type: 'integer', minimum: 1 },
        evidence: { type: 'string', description: 'merge 的身份依据；缺省用 reason。' },
      }, required: ['intent', 'recordId', 'expectedVersion'], additionalProperties: false }, description: 'organize 的批量动作；每条记录只能出现一次，merge 必须单独一条。' },
      target: { type: 'object', properties: { ontologyRecordId: { type: 'string' } }, required: ['ontologyRecordId'], additionalProperties: false, description: '唯一已有本体记录 ID，来自管理读取。' },
      fields: { type: 'object', additionalProperties: true, description: '只传实际要改的新值，不要把读取到的旧正文放进fields作基线（版本基线用expectedVersion）。按记录类型修改 name/description/requirement/condition/effect/strength/exception/aliases 等；事实用 object/subjectId/certainty。没给的字段保留。正文整体改写用fields.requirement（规则）或fields.description；若用replaceText改片段，则不要再传同字段。' },
      replaceText: { type: 'object', properties: { before: { type: 'string' }, after: { type: 'string' } }, required: ['before', 'after'], additionalProperties: false, description: '只修改正文一个精确且唯一的原片段。使用它就不要再传fields.statement（包括旧正文）；整体正文新值与片段补丁必须二选一。其他没要求改的正文保持不变。' },
      ontologyChanges: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '可选，同次保存的已有关联本体命令；必须给记录版本，不允许 create。额外影响会完整确认。' },
      expectedVersion: { type: 'string', description: '管理读取返回的最新版；本体记录以字符串传数字。' }, expectedOntologyRevision: { type: 'number' },
      factIntent: { type: 'string', enum: ['correct', 'change'], description: 'correct 更正原记录（缺省）；change 表示现实从某日改变，保留历史有效期。' },
      effectiveFrom: { type: 'string', description: 'change 时必填，按原事实日/月精度。' },
      mode: { type: 'string', enum: ['apply_if_authorized', 'propose'], description: '普通用户编辑（包括需要你起草或润色的 AI 改写）使用 apply_if_authorized（缺省）：本体编辑直接保存。只有用户明确要求“先看方案/只预览/暂不保存”时才用 propose；它只返回预览文字，不发起审批也不保存。' }, reason: { type: 'string' },
    }, required: ['reason'], additionalProperties: false },
    async execute(input: Record<string, unknown>, context?: ToolContext) {
      try {
        const result = await editCognition(host.userId, { ...host, signal: context?.signal ?? host.signal,
          onCommitStarted: context?.beginAtomicCommit ?? host.onCommitStarted }, normalizeCognitionEditToolInput(input) as unknown as CognitionEditInput);
        return { content: JSON.stringify(result), ...(result.status === 'blocked' ? { isError: true } : {}) };
      } catch (error) { return { content: `edit_cognition: ${error instanceof Error ? error.message : '修改失败'}`, isError: true }; }
    },
  }];
}
