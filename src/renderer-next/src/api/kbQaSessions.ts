import { z } from 'zod';
import { invokeContract } from './bridge';
import type { KbLibraryScope } from './kbCommon';

const scopeSchema = z.object({
  kind: z.enum(['personal', 'workspace']), spaceId: z.string().nullable(),
  dir: z.string().nullable(),
});
const messageSchema = z.object({
  id: z.string(), role: z.enum(['user', 'assistant']), content: z.string(), at: z.string(),
  attachments: z.array(z.object({ name: z.string(), size: z.number().optional() })).optional(),
  citations: z.array(z.unknown()).optional(),
});
const sessionSchema = z.object({
  schemaVersion: z.literal(1), id: z.string(), title: z.string(), scope: scopeSchema,
  createdAt: z.string(), updatedAt: z.string(), messages: z.array(messageSchema),
});
const sessionSummarySchema = sessionSchema.omit({ messages: true }).extend({ messageCount: z.number() });

export type KbQaSessionScope = z.infer<typeof scopeSchema>;
export type KbQaSessionMessage = z.infer<typeof messageSchema>;
export type KbQaSession = z.infer<typeof sessionSchema>;
export type KbQaSessionSummary = z.infer<typeof sessionSummarySchema>;

export function kbQaSessionScope({ kind, spaceId, dir }: KbLibraryScope): KbQaSessionScope {
  if (kind === 'workspace' && !spaceId) throw new Error('workspace scope required');
  return {
    kind: kind === 'workspace' ? 'workspace' : 'personal',
    spaceId: kind === 'workspace' ? spaceId : null,
    dir: dir || null,
  };
}

let activeSessionScope: KbQaSessionScope | null = null;

function requestScope(scope?: KbLibraryScope): KbQaSessionScope {
  const normalized = scope ? kbQaSessionScope(scope) : activeSessionScope;
  if (!normalized) throw new Error('KB QA session scope required');
  return normalized;
}

function sessions() {
  return {
    list: z.object({ sessions: z.array(sessionSummarySchema) }),
    session: z.object({ session: sessionSchema.nullable() }),
    deleted: z.object({ deleted: z.boolean() }),
  };
}

export function listKbQaSessions(scope: KbLibraryScope) {
  activeSessionScope = kbQaSessionScope(scope);
  return invokeContract({ channel: 'kbqa.sessions.list', result: sessions().list },
    { scope: activeSessionScope }).then(result => result.sessions);
}
export function createKbQaSession(scope: KbLibraryScope, title?: string) {
  activeSessionScope = kbQaSessionScope(scope);
  return invokeContract({ channel: 'kbqa.sessions.create', result: z.object({ session: sessionSchema }) },
    { scope: activeSessionScope, ...(title?.trim() ? { title } : {}) }).then(result => result.session);
}
export function getKbQaSession(id: string, scope?: KbLibraryScope) {
  return invokeContract({ channel: 'kbqa.sessions.get', result: sessions().session }, { id, scope: requestScope(scope) })
    .then(result => result.session);
}
export function renameKbQaSession(id: string, title: string, scope?: KbLibraryScope) {
  return invokeContract({ channel: 'kbqa.sessions.rename', result: sessions().session }, { id, title, scope: requestScope(scope) })
    .then(result => result.session);
}
export function deleteKbQaSession(id: string, scope?: KbLibraryScope) {
  return invokeContract({ channel: 'kbqa.sessions.delete', result: sessions().deleted }, { id, scope: requestScope(scope) })
    .then(result => result.deleted);
}
export function clearKbQaSessionMessages(id: string, scope?: KbLibraryScope) {
  return invokeContract({ channel: 'kbqa.sessions.clearMessages', result: sessions().session }, { id, scope: requestScope(scope) })
    .then(result => result.session);
}
export function appendKbQaExchange(id: string, input: {
  question: string; answer: string;
  questionAttachments?: Array<{ name: string; size?: number }>;
  citations?: unknown[];
}, scope?: KbLibraryScope) {
  return invokeContract({ channel: 'kbqa.sessions.appendExchange', result: sessions().session },
    { id, ...input, scope: requestScope(scope) })
    .then(result => result.session);
}
