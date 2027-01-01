import { z } from 'zod';
import { groupChatSendContract } from '../../../shared/personal-bot-actions-contract';
import { type PersonalSteerScope, groupBoardContract, groupSteerContract, groupSteerDraftContract } from '../../../shared/group-work';
import { invokeContract } from './bridge';
import { formMessage, type TaskFormMessage } from './taskForm';

const group = z.object({ conversation_id: z.string(), title: z.string(), kind: z.literal('group'), space_id: z.string(), group_parent_id: z.string().optional() });
export type Group = z.output<typeof group>;

export function accessBoard(cid: string, update?: { revision: number; text: string }) {
  return invokeContract(groupBoardContract, { cid, update });
}

export function steerGroup(cid: string, runId: string, turnId: string, requestId: string, content: string, personal?: PersonalSteerScope) {
  return invokeContract(groupSteerContract, { cid, runId, turnId, requestId, content, personal });
}

export function accessSteerDraft(cid: string, dismissId?: string, personal?: PersonalSteerScope) {
  return invokeContract(groupSteerDraftContract, { action: 'draft', cid, dismissId, personal });
}

export async function listGroups() {
  const result = await invokeContract({ channel: 'conversations.list', result: z.object({ conversations: z.array(group) }) }, { mode: 'groups' });
  const roots = new Map(result.conversations.filter(row => !row.group_parent_id).map(row => [row.conversation_id, row.space_id]));
  return result.conversations.filter(row => !row.group_parent_id || roots.get(row.group_parent_id) === row.space_id);
}

export async function createGroup(requestId: string, title: string, memberAgentIds: string[], sourceCid?: string, parentCid?: string) {
  const result = await invokeContract({ channel: 'conversations.create', result: z.object({ conversation: group }) },
    { kind: 'group', title, memberAgentIds, requestId, sourceCid, parentCid });
  return result.conversation;
}

export async function readGroup(cid: string, before?: number) {
  const [page, members] = await Promise.all([
    invokeContract({ channel: 'conversations.history', result: z.object({ conversation: group,
      history: z.array(formMessage), next_cursor: z.number().nullish() }) }, { cid, limit: 60, before }),
    invokeContract({ channel: 'groupChat.listMembers', result: z.object({
      actors: z.array(z.object({ id: z.string(), name: z.string().optional(), kind: z.string() })) }) }, { cid }),
  ]);
  if (page.conversation.conversation_id !== cid) throw new Error('group changed');
  return { ...page, members: members.actors.filter(actor => actor.kind === 'agent') };
}

const blockedSummary = z.object({
  run_id: z.string().min(1), status: z.literal('blocked'),
  missing: z.array(z.object({ agent_id: z.string().min(1), reason: z.string() })),
});

export function interruptedRelay(message: TaskFormMessage) {
  const result = blockedSummary.safeParse(message.run_summary);
  if (!result.success || message.run_id !== result.data.run_id) return;
  const missing = result.data.missing;
  if (!missing.some(item => item.reason.startsWith('group_dependency_'))) return;
  if (missing.some(item => item.reason === 'waiting_user')) return;
  return { runId: result.data.run_id, agents: missing.map(item => item.agent_id) };
}

export function resumeRelay(cid: string, runId: string, agentIds: string[], requestId: string) {
  return invokeContract({ channel: 'groupChat.retryRun', result: z.object({ retry_agent_ids: z.array(z.string()) }) },
    { cid, run_id: runId, agent_ids: agentIds, request_id: requestId });
}

export function sendGroupMessage(cid: string, requestId: string, content: string, recipients: string[], quote?: string, semantic = false, attachments: string[] = []) {
  return invokeContract(groupChatSendContract, { cid, submit_request_id: requestId, content, mention_agent_ids: recipients,
    ...(attachments.length ? { attachments } : {}),
    ...(semantic ? { semantic_route: true } : {}),
    ...(quote ? { references: [{ source_cid: cid, source_msg_id: quote }] } : {}) });
}

export async function submitGroupForm(cid: string, message: TaskFormMessage, values: Record<string, unknown>, current: () => boolean) {
  const form = message.form!;
  const { submission } = await invokeContract({ channel: 'groupChat.markFormSubmitted', result: z.object({
    submission: z.object({ text: z.string(), agent_id: z.string(), submit_request_id: z.string() }) }) },
  { cid, msgId: message.id, formId: form.form_id, values });
  if (!current() || submission.agent_id !== message.from) throw new Error('form context changed');
  const attachments = form.fields.filter(field => field.type === 'file').flatMap(field => {
    const value = values[field.id];
    return Array.isArray(value) ? value : value ? [value] : [];
  });
  return invokeContract(groupChatSendContract, { cid, content: submission.text, recipient_agent_id: submission.agent_id,
    recipient_origin: 'user_selection', attachments: [...new Set(attachments)], submit_request_id: submission.submit_request_id });
}
