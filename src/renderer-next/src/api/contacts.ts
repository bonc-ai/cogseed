import { z } from 'zod';
import { invokeContract } from './bridge';

const contactSchema = z.object({
  userId: z.string(),
  name: z.string(),
  phoneMasked: z.string().optional(),
  online: z.boolean().optional(),
  assistantAgentId: z.string().optional(),
  defaultAgentId: z.string().optional(),
  defaultWorkspace: z.string().optional(),
  addedAt: z.string().optional(),
}).passthrough();

const requestSchema = z.object({
  id: z.string(),
  direction: z.enum(['in', 'out']),
  peerUserId: z.string().optional(),
  peerName: z.string().optional(),
  phoneMasked: z.string().optional(),
  note: z.string().optional(),
  state: z.string(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  expiresAt: z.string().optional(),
}).passthrough();

const historySchema = z.object({
  contactUserId: z.string().optional(),
  direction: z.enum(['in', 'out']),
  summary: z.string(),
  at: z.string().optional(),
}).passthrough();

const listContract = {
  channel: 'contacts.list',
  result: z.object({ contacts: z.array(contactSchema) }).passthrough(),
} as const;

const requestsContract = {
  channel: 'contacts.requests',
  result: z.object({ requests: z.array(requestSchema) }).passthrough(),
} as const;

const historyContract = {
  channel: 'contacts.history',
  result: z.object({ history: z.array(historySchema) }).passthrough(),
} as const;

export type ContactRecord = z.output<typeof contactSchema>;
export type ContactRequest = z.output<typeof requestSchema>;
export type ContactHistoryEntry = z.output<typeof historySchema>;

export async function listContacts() {
  return (await invokeContract(listContract, {})).contacts;
}

export async function listContactRequests() {
  return (await invokeContract(requestsContract, {})).requests;
}

export async function readContactHistory(userId: string) {
  return (await invokeContract(historyContract, { userId })).history;
}

const lookupContract = {
  channel: 'contacts.lookupByPhone',
  result: z.object({ lookup: z.object({
    registered: z.boolean(), discoverable: z.boolean(), is_contact: z.boolean(),
  }).passthrough() }).passthrough(),
} as const;

const requestAddContract = {
  channel: 'contacts.requestAdd',
  result: z.object({ request: requestSchema.nullable() }).passthrough(),
} as const;

const acceptContract = {
  channel: 'contacts.acceptRequest',
  result: z.object({ request: requestSchema.nullable() }).passthrough(),
} as const;

const rejectContract = {
  channel: 'contacts.rejectRequest',
  result: z.object({ request: requestSchema.nullable() }).passthrough(),
} as const;

const removeContract = {
  channel: 'contacts.remove',
  result: z.object({ removed: z.boolean(), ended: z.number().optional(), cleanupPending: z.boolean().optional() }).passthrough(),
} as const;

const defaultScopeContract = {
  channel: 'contacts.setDefaultScope',
  result: z.object({ contact: contactSchema.nullable() }).passthrough(),
} as const;

export type PhoneLookup = z.output<typeof lookupContract.result>['lookup'];

export async function lookupContactPhone(phone: string) {
  return (await invokeContract(lookupContract, { phone })).lookup;
}

export async function requestContact(phone: string, note?: string) {
  return (await invokeContract(requestAddContract, {
    phone,
    ...(note ? { note } : {}),
  })).request;
}

export async function acceptContactRequest(id: string) {
  return (await invokeContract(acceptContract, { id })).request;
}

export async function rejectContactRequest(id: string) {
  return (await invokeContract(rejectContract, { id })).request;
}

export async function removeContact(userId: string) {
  return invokeContract(removeContract, { userId });
}

export async function setContactDefaultScope(userId: string, scope: { agentId?: string; workspace?: string }) {
  return (await invokeContract(defaultScopeContract, {
    userId,
    ...(scope.agentId !== undefined ? { agentId: scope.agentId } : {}),
    ...(scope.workspace !== undefined ? { workspace: scope.workspace } : {}),
  })).contact;
}
