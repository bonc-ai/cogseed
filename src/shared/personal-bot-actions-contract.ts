import { z } from 'zod';
import { composerReferencesSchema } from './personal-bot-thread-contract';

/** Outbound group-chat turn. The feature owner remains the authority for
 * cid/content/attachment/route errors; this schema only fixes the wire shape. */
export const groupChatSendContract = {
  channel: 'groupChat.send',
  request: z.object({
    cid: z.string(),
    content: z.string(),
    attachments: z.array(z.string()).optional(),
    use_selections: z.array(z.unknown()).optional(),
    references: z.array(z.unknown()).optional(),
    member_agent_ids: z.array(z.string()).optional(),
    mention_agent_ids: z.array(z.string()).optional(),
    semantic_route: z.boolean().optional(),
    recipient_agent_id: z.string().optional(),
    recipient_origin: z.enum(['user_selection', 'cli_fallback', 'active_floor']).optional(),
    submit_request_id: z.string().optional(),
    exclude_from_learning: z.boolean().optional(),
  }).passthrough(),
  result: z.object({ ok: z.boolean() }).passthrough(),
} as const;

/** The single group-chat stop path. */
export const groupChatAbortContract = {
  channel: 'groupChat.abort',
  request: z.object({
    cid: z.string(),
    run_id: z.string().optional(),
    agent_ids: z.array(z.string()).optional(),
    reason: z.enum(['member_removed', 'user_stopped']).optional(),
  }).passthrough(),
  result: z.object({ ok: z.boolean() }).passthrough(),
} as const;

/** Opaque main-owned action approval answer; no execution payload crosses. */
export const actionApprovalRespondContract = {
  channel: 'actionApproval.respond',
  request: z.object({
    request_id: z.string(),
    decision: z.enum(['approve', 'deny']),
  }).passthrough(),
  result: z.object({ handled: z.boolean() }).passthrough(),
} as const;

/** Standard composer stream request. The handler keeps its existing manual
 * checks and field-specific error text; this only fixes the accepted shape. */
export const conversationsSendStreamContract = {
  channel: 'conversations.sendStream',
  request: z.object({
    composer_references: composerReferencesSchema.optional(),
    cid: z.string(),
    content: z.string(),
    attachments: z.array(z.string()).optional(),
    use_selections: z.array(z.unknown()).optional(),
    references: z.array(z.unknown()).optional(),
    recipient_agent_id: z.string().optional(),
    recipient_origin: z.enum(['user_selection', 'cli_fallback', 'active_floor']).optional(),
    execution_config: z.unknown().optional(),
    member_agent_ids: z.array(z.string()).optional(),
    mention_agent_ids: z.array(z.string()).optional(),
    execution_configs: z.unknown().optional(),
    submit_request_id: z.string().optional(),
    retry_message_id: z.string().optional(),
    retry_request_id: z.string().optional(),
    edit_message_id: z.string().optional(),
    exclude_from_learning: z.boolean().optional(),
    personal_bot_thread_request_id: z.string().optional(),
  }).passthrough(),
} as const;
