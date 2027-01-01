/** One model adapter; authorization and atomic writes belong to the feature. */
import type { AgentTool, ToolContext } from '#core-agent';
import type { OntologyMdLoopHost } from '../../features/cognition/ontology-md/edit-service';
import { executeOntologyMdTool, ontologyMdToolSchema } from './ontology-md-tool-input';

export function createCognitionEditTools(host: OntologyMdLoopHost): AgentTool[] {
  return [{
    name: 'edit_cognition',
    description: '按当前用户明确指令直接编辑 ONTOLOGY.md（通过 ontologyMd 对象传入：支持 upsert_rule/delete_rule/upsert_entity/upsert_concept/toggle_issue/edit_markdown/rollback，自带版本号快照与一键回退；新建本体文档请用 create_cognition）。先用 cognition_ontology_query 查正文和版本并传入 expectedVersion；mode=propose 仅预览不保存。若返回 code=target_confirmation_required，直接向用户确认目标名称后再试，不得静默改写 metacognition 策略笔记并声称已更新正式规则。',
    inputSchema: { type: 'object', properties: {
      ontologyMd: ontologyMdToolSchema(false),
      mode: { type: 'string', enum: ['apply_if_authorized', 'propose'], description: '普通编辑用 apply_if_authorized（缺省）。Markdown 编辑由宿主发起确认。用户明确要求只看方案时用 propose，只返回预览。' },
      reason: { type: 'string' },
    }, required: ['ontologyMd', 'reason'], additionalProperties: false },
    async execute(input: Record<string, unknown>, context?: ToolContext) {
      try {
        if (!Object.hasOwn(input, 'ontologyMd')) {
          return {
            content: 'edit_cognition: 缺少 ontologyMd 对象参数（旧 6 表参数已下线，请传 ontologyMd.operation）',
            isError: true,
          };
        }
        return await executeOntologyMdTool(host, input, false, context);
      } catch (error) { return { content: `edit_cognition: ${error instanceof Error ? error.message : '修改失败'}`, isError: true }; }
    },
  }];
}
