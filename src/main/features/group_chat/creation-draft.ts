import type { AgentTool } from '#core-agent';
import { chatCreationDraft, chatCreationDraftLimits, type ChatCreationDraft } from '../../../shared/chat-creation-draft';

const INVALID = 'Invalid draft. Supply only kind, name, description and instructions as plain text within the limits. Name and description must be single-line. Nothing has been created.';
const ALREADY_PROPOSED = 'A draft for this reply already exists and was kept for the user to edit. Do not call propose_creation again in this reply.';

/** Turn-local extra, like the forecast tool. No access to creation services. */
export function creationDraftTool(setDraft: (draft: ChatCreationDraft) => void): AgentTool {
  let proposed = false;
  return {
    name: 'propose_creation',
    description: 'When the user asks to create a personal assistant or independent workspace, draft it here. Infer a concise name, purpose and working instructions from their needs in their language. Ask only for essential missing information. Never include secrets or grants. The editable draft appears with your final answer. Tell the user to review it, never claim it is saved. One draft per reply; name and description are single-line.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['kind', 'name', 'description', 'instructions'],
      properties: {
        kind: { type: 'string', enum: ['assistant', 'workspace'] },
        name: { type: 'string', minLength: 1, maxLength: chatCreationDraftLimits.name, pattern: '^[^\\r\\n]+$' },
        description: { type: 'string', minLength: 1, maxLength: chatCreationDraftLimits.description, pattern: '^[^\\r\\n]+$' },
        instructions: { type: 'string', minLength: 1, maxLength: chatCreationDraftLimits.instructions },
      },
    },
    async execute(input) {
      if (proposed) return { content: ALREADY_PROPOSED, isError: true };
      const result = chatCreationDraft.safeParse(input);
      if (!result.success) return { content: INVALID, isError: true };
      proposed = true;
      setDraft(result.data);
      return { content: 'Draft ready for review. The user creates it from your reply. No resources have been created.' };
    },
  };
}
