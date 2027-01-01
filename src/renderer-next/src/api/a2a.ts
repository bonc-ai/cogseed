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
  nudged: z.boolean().optional(),
}).passthrough().nullable();

const historyMessage = z.object({
  id: z.string(),
  from: z.string().optional(),
  text: z.string().optional(),
  ts: z.string().optional(),
  created_at: z.string().optional(),
  run_id: z.string().optional(),
  deleted_at: z.string().optional(),
  a2a: z.object({
    visibility: z.string().optional(),
    recipient_user: z.string().optional(),
    recipient_name: z.string().optional(),
  }).passthrough().optional(),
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

const consultation = z.object({
  id: z.string(),
  conversationId: z.string(),
  peerUserId: z.string(),
  peerName: z.string().optional(),
  question: z.string(),
  proposedReply: z.string(),
  creationError: z.string().optional(),
  state: z.enum(['pending', 'approved', 'revised', 'declined', 'expired']),
  createdAt: z.string(),
  answeredAt: z.string().optional(),
  finalReply: z.string().optional(),
  delivery: z.object({
    state: z.enum(['prepared', 'sending', 'sent', 'failed', 'uncertain']),
    error: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

export type A2AConsultation = z.output<typeof consultation>;
export type A2AConsultationDecision = 'approve' | 'revise' | 'decline';

const consultationsContract = {
  channel: 'a2a.consultations.list',
  result: z.object({ consultations: z.array(consultation) }).passthrough(),
} as const;

const consultationAnswerContract = {
  channel: 'a2a.consultations.answer',
  result: z.object({ consultation }).passthrough(),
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


export async function listConsultations(conversationId: string): Promise<A2AConsultation[]> {
  return (await invokeContract(consultationsContract, { conversationId })).consultations;
}

export async function answerConsultation(id: string, decision: A2AConsultationDecision, text?: string) {
  const result = await invokeContract(consultationAnswerContract, {
    id, decision, ...(text != null ? { text } : {}),
  });
  if (result.consultation.id !== id) throw new Error('Unexpected consultation receipt');
  return result.consultation;
}
