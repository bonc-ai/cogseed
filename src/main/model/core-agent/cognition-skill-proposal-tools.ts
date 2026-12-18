/**
 * Task-time bridge for KSTAR skill evolution: stage a complete-tree versioned
 * update for an existing self-built skill from a workspace staging directory.
 * Never touches live; the user confirms and promotes in the cognition page.
 */
import * as path from 'node:path';

import type { AgentTool, ToolContext, ToolResult } from '#core-agent';
import { safeId } from '../../storage';
import { canonicalizePath, isPathAllowed } from '../../util/path-sandbox';
import { getWorkspacePath } from '../../features/user_workspace';
import { chatAttachmentDirForConversation } from '../../util/project-layout';
import { captureSkillTree } from '../../features/skills/snapshot-service';
import { proposeSkillTreeUpdateFromTask } from '../../features/skill_evolution/service';
import { createLogger } from '../../logger';

const log = createLogger('core-agent.skill-proposal-tools');

export interface CognitionSkillProposalToolsOptions {
  userId: string;
  turnId?:string;
  sourceMessageId?:string;
  sourceMessageFromUser?:boolean;
  taskText?:string;
  cid?: string;
  projectId?: string;
  workspaceDir?: string;
  extraRoots?: readonly string[];
}

function allowedRoots(opts: CognitionSkillProposalToolsOptions): string[] {
  const roots: string[] = [];
  if (opts.workspaceDir) roots.push(opts.workspaceDir);
  try {
    const workspace = getWorkspacePath(opts.userId, opts.projectId);
    if (workspace) roots.push(workspace);
  } catch { /* no workspace selection */ }
  if (opts.cid) {
    try { roots.push(chatAttachmentDirForConversation(opts.userId, opts.cid)); } catch { /* no attachments */ }
  }
  for (const root of opts.extraRoots || []) if (root) roots.push(root);
  return roots;
}

export function createCognitionSkillProposalTools(opts: CognitionSkillProposalToolsOptions): AgentTool[] {
  const tool: AgentTool = {
    name: 'propose_skill_tree_update',
    description: '为已有自建技能提交整树版本化更新提案。把完整技能包（SKILL.md、references、evals、scripts）先写到工作区一个 staging 目录，再用本工具提交；不修改 live，用户确认并晋升后才生效。用于脚本级改动超出单文件补丁上限、或用户要求“提案+晋升、不改 live”的场景。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        skillId: { type: 'string', description: '已有自建技能 id（目录名，不是显示名）。' },
        sourceDir: { type: 'string', description: '工作区内完整技能包 staging 目录的绝对路径；必须包含 SKILL.md、references/ 与 evals/。' },
        rationale: { type: 'string', description: '这次更新的原因与证据（任务/复盘 id）。' },
        evidenceRefs: { type: 'array', items: { type: 'string' }, description: '可选证据引用，例如 ksreq-* / review id。' },
      },
      required: ['skillId', 'sourceDir', 'rationale'],
    },
    async execute(input: Record<string, unknown>, _context?: ToolContext): Promise<ToolResult> {
      try {
        if (opts.sourceMessageFromUser !== true) {
          throw new Error('propose_skill_tree_update requires a direct user turn');
        }
        const skillId = String(input.skillId || '');
        const rationale = String(input.rationale || '').trim();
        if (!safeId(skillId) || !rationale) throw new Error('invalid skillId or rationale');
        const roots = allowedRoots(opts);
        if (!roots.length) throw new Error('no visible roots for this conversation');
        const sourceDir = canonicalizePath(path.resolve(String(input.sourceDir || '')));
        if (!isPathAllowed(sourceDir, roots)) {
          throw new Error('sourceDir is outside the current workspace/attachment scope');
        }
        const stagedTree = await captureSkillTree(sourceDir);
        const evidenceRefs = Array.isArray(input.evidenceRefs)
          ? input.evidenceRefs.map((row) => String(row)).filter(Boolean).slice(0, 32)
          : [];
        const result = await proposeSkillTreeUpdateFromTask(opts.userId,opts, {
          skillId,
          rationale,
          ...(evidenceRefs.length ? { evidenceRefs } : {}),
          files: stagedTree.files.map((file) => ({ path: file.path, content: file.content })),
        });
        return {
          content: JSON.stringify(result),
          ...(result.status === 'rejected' ? { isError: true } : {}),
        };
      } catch (error) {
        log.warn('propose_skill_tree_update failed', { error: (error as Error).message });
        return { content: `propose_skill_tree_update: ${(error as Error).message}`, isError: true };
      }
    },
  };
  return [tool];
}
