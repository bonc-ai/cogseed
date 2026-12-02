/** Task-time editor for cognition skills only; the service owns authorization,
 *  ownership and file-write rules. */
import type { AgentTool, ToolContext } from '#core-agent';
import { editCognitionSkill, type CognitionSkillEditInput } from '../../features/cognition/skill-edit-service';
import type { CognitionEditHost } from '../../features/cognition/edit-service';

export function createCognitionSkillEditTools(host: CognitionEditHost): AgentTool[] {
  return [{
    name: 'edit_cognition_skill',
    description: '修改一个认知技能的正文（SKILL.md 或 references/*.md）。只作用于已纳入认知的自建技能（cognition_owned=true）：系统自带技能只读，普通自建技能要先在认知资产里纳入。只在用户明确点名这个技能并要求修改时调用；用户没点名就先问清技能名。优先用 find/replace 只改一个唯一片段；只有用户要求整篇重写才用 content。mode=propose 只返回预览不保存；用户明确要求改时用 apply_if_authorized 直接保存。只有返回 status=applied 和真实版本/回执才能报告已修改。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        skillId: { type: 'string', description: '认知技能 id（技能目录名，不是显示名）；来自技能库或 read_cognition_status。' },
        file: { type: 'string', description: '默认 SKILL.md；也可 references/<name>.md。' },
        expectedVersion: { type: 'string', description: '可选版本基线：技能当前版本号或 revisionId；不匹配时拒绝写入。' },
        find: { type: 'string', description: '要替换的原文片段，必须在目标文件里唯一出现。' },
        replace: { type: 'string', description: '替换后的文本；与 find 成对使用。' },
        content: { type: 'string', description: '整篇新正文；与 find/replace 二选一。' },
        delete: { type: 'boolean', description: '仅在用户明确要求彻底删除该技能包（物理删除、不可恢复）时传 true；其余字段可省略，删除动作仍受「用户点名 + 明确指令」门禁。' },
        mode: { type: 'string', enum: ['apply_if_authorized', 'propose'],
          description: '用户明确要求修改时用 apply_if_authorized（缺省）；只预览、暂不保存用 propose。' },
        reason: { type: 'string', description: '本次修改原因，不能替代用户指令。' },
      },
      required: ['skillId', 'reason'],
    },
    async execute(input: Record<string, unknown>, _context?: ToolContext) {
      try {
        const result = await editCognitionSkill(host.userId, host, input as unknown as CognitionSkillEditInput);
        return { content: JSON.stringify(result), ...(result.status === 'blocked' ? { isError: true } : {}) };
      } catch (error) {
        return { content: `edit_cognition_skill: ${error instanceof Error ? error.message : '修改失败'}`, isError: true };
      }
    },
  }];
}
