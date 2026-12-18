import { z } from 'zod';
import { invokeContract } from './bridge';

const conversation = z.object({
  conversationId: z.string(),
  title: z.string().optional(),
  updatedAt: z.string().optional(),
  state: z.string().optional(),
  preview: z.string().optional(),
}).passthrough();

const listContract = {
  channel: 'a2a.conversations.listForContact',
  result: z.object({ conversations: z.array(conversation) }).passthrough(),
} as const;

const prepareContract = {
  channel: 'a2a.conversation.prepare',
  result: z.union([
    z.object({ prepared: z.literal(true), requestId: z.string() }).passthrough(),
    z.object({ prepared: z.literal(false), error: z.string() }).passthrough(),
  ]),
} as const;

const sendContract = {
  channel: 'a2a.question.send',
  result: z.object({
    sent: z.boolean(),
    conversationId: z.string().optional(),
    error: z.string().optional(),
  }).passthrough(),
} as const;

const markerSchema = z.object({
  peer_user_id: z.string().optional(),
  peer_name: z.string().optional(),
  state: z.string().optional(),
  exchange_id: z.string().optional(),
  outgoing: z.boolean().optional(),
}).passthrough().nullable();

const historyMessage = z.object({
  id: z.string(),
  from: z.string().optional(),
  text: z.string().optional(),
  ts: z.string().optional(),
  created_at: z.string().optional(),
  run_id: z.string().optional(),
  deleted_at: z.string().optional(),
}).passthrough();

const historyContract = {
  channel: 'conversations.history',
  result: z.object({
    conversation: z.object({
      conversation_id: z.string(),
      title: z.string().optional(),
      space_id: z.string().nullable().optional(),
      project_id: z.string().nullable().optional(),
      personal_bot_agent_id: z.string().optional(),
      a2a: markerSchema.optional(),
    }).passthrough(),
    history: z.array(historyMessage),
  }).passthrough(),
} as const;

const markerContract = {
  channel: 'a2a.conversationMarker',
  result: z.object({ marker: markerSchema }).passthrough(),
} as const;

export type ContactConversation = z.output<typeof conversation>;
export type ConversationMessage = z.output<typeof historyMessage>;
export type ConversationMarker = z.output<typeof markerSchema>;
export type SendQuestionResult = z.output<typeof sendContract.result>;

export async function listContactConversations(contactUserId: string) {
  return (await invokeContract(listContract, { contactUserId })).conversations;
}

export async function prepareContactConversation(contactUserId: string) {
  return invokeContract(prepareContract, { contactUserId });
}

export async function sendContactQuestion(input: {
  contactUserId: string; text: string; mode: 'new' | 'continue';
  requestId: string; conversationId?: string;
}) {
  return invokeContract(sendContract, input);
}

export async function readContactConversation(conversationId: string) {
  return invokeContract(historyContract, { cid: conversationId, limit: 200 });
}

export async function readContactConversationMarker(conversationId: string) {
  return (await invokeContract(markerContract, { conversationId })).marker;
}
