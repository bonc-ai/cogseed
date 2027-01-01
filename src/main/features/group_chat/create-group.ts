/** Explicit creation only. Conversion starts an isolated group without
 * copying private history, project directories or existing access grants. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { spaceMetaFile, userCreatorLocalDir } from '../../paths';
import { readJson, safeId, writeJson } from '../../storage';
import { createLogger } from '../../logger';
import { fileEditLock } from '../../util/locks';
import { limitNameDisplayText } from '../../util/name-limit';
import { conversationLayout } from '../../util/project-layout';
import { getAgentForChatDispatch } from '../agents';
import {
  createConversation, listActiveConversationIds, readCogSeedConversationDeliveryBinding,
  readConversationSourceSync, type Conversation,
} from '../chats';
import { cogSeedRequestFingerprint } from '../cogseed_backend/request-fingerprint';
import { supportsPersonalBotScopedCollaboration } from '../personal_bot_collaboration';
import { createSpace, getSpace } from '../spaces';
import { initializeGroupMembers, RESERVED_IDS } from './state';

/** Topic request identity is independent of mutable business fields. */
function topicRequestCid(requestId: string): string {
  return `topic-${cogSeedRequestFingerprint('submit', { requestId }).slice(0, 24)}`;
}

/** IDs minted before request identity was split from title and parent. */
function legacyTopicRequestCid(requestId: string, parentCid: string, title: string): string {
  return `topic-${cogSeedRequestFingerprint('submit', { requestId, parent: parentCid, title }).slice(0, 24)}`;
}

function topicTitleMatches(stored: string, requested: string): boolean {
  return stored === requested || stored === limitNameDisplayText(requested);
}

function topicMatches(topic: Conversation, parentCid: string, spaceId: string, title: string): boolean {
  return topic.kind === 'group' && topic.space_id === spaceId && topic.group_parent_id === parentCid
    && topicTitleMatches(topic.title, title);
}

/** Resolve one request to its existing topic, without consulting another
 * request's topic. Also recovers a topic created under the old
 * request+parent+title id: its id cannot locate a changed-title replay, so
 * live topic ids are matched by recomputing the legacy fingerprint. */
async function findExistingTopic(userId: string, requestId: string, parentCid: string,
  spaceId: string, title: string): Promise<{ topic: Conversation; cid: string } | undefined> {
  const stableCid = topicRequestCid(requestId);
  const stable = readConversationSourceSync(userId, stableCid);
  if (stable) return { topic: stable, cid: stableCid };
  const legacyCid = legacyTopicRequestCid(requestId, parentCid, title);
  const legacy = readConversationSourceSync(userId, legacyCid);
  if (legacy) return { topic: legacy, cid: legacyCid };
  for (const cid of new Set([stableCid, legacyCid])) {
    const state = await readCogSeedConversationDeliveryBinding(userId, cid);
    if (state.state === 'deleted') throw new Error('group unavailable');
    if (state.state !== 'missing') throw new Error('topic request conflict');
  }
  let other: { topic: Conversation; cid: string } | undefined;
  for (const cid of await listActiveConversationIds(userId)) {
    if (cid === stableCid || cid === legacyCid || !cid.startsWith('topic-')) continue;
    const topic = readConversationSourceSync(userId, cid);
    if (topic?.kind !== 'group' || !topic.group_parent_id) continue;
    if (legacyTopicRequestCid(requestId, topic.group_parent_id, topic.title) !== cid) continue;
    if (topicMatches(topic, parentCid, spaceId, title)) return { topic, cid };
    other ??= { topic, cid };
  }
  return other;
}

interface GroupCreation {
  requestId: string; title: string; memberAgentIds: string[]; sourceCid?: string; parentCid?: string;
}

interface CreationReceipt {
  version: 1;
  fingerprint: string;
  cid: string;
  spaceId: string;
  pending?: GroupCreation;
  rejected?: 'name_dup';
}

const log = createLogger('group-creation');

function receiptPath(userId: string, requestId: string) {
  return path.join(userCreatorLocalDir(userId), 'group-requests',
    `${cogSeedRequestFingerprint('create', { requestId })}.json`);
}

function creationIdentity(input: GroupCreation): GroupCreation {
  return {
    requestId: input.requestId, title: input.title.trim().normalize('NFC'),
    memberAgentIds: [...new Set(input.memberAgentIds)].sort(),
    ...(input.sourceCid !== undefined ? { sourceCid: input.sourceCid } : {}),
    ...(input.parentCid !== undefined ? { parentCid: input.parentCid } : {}),
  };
}

export async function createGroup(userId: string, input: GroupCreation) {
  const guard = captureSessionAccountGuard(userId);
  if (!safeId(input.requestId) || typeof input.title !== 'string' || !input.title.trim()
    || !Array.isArray(input.memberAgentIds) || input.memberAgentIds.some(id => !safeId(id) || RESERVED_IDS.has(id))) {
    throw new Error('invalid group request');
  }
  const request = creationIdentity(input);
  const file = receiptPath(userId, request.requestId);
  const fingerprint = cogSeedRequestFingerprint('create', request);
  return fileEditLock(file).runExclusive(async () => {
    guard();
    const existing = fs.existsSync(file) ? await readJson<CreationReceipt>(file, { strict: true }) : undefined;
    if (existing !== undefined && (existing?.version !== 1 || existing.fingerprint !== fingerprint
      || !safeId(existing.cid) || !safeId(existing.spaceId))) throw new Error('group request conflict');
    const current = () => { guard(); return true; };
    const reserve = async (cid: string, spaceId: string, rejected?: 'name_dup') => {
      if (existing) {
        if (existing.cid !== cid || existing.spaceId !== spaceId) throw new Error('group request conflict');
        if (!rejected && !existing.rejected) return;
      }
      // Only a known pre-write rejection permits another explicit attempt.
      // Replace it with pending BEFORE retrying, even if the next write throws.
      await writeJson(file, { version: 1, fingerprint, cid, spaceId,
        ...(rejected ? { rejected } : { pending: request }) }, current);
    };
    const group = await createOrRecoverGroup(userId, request, guard, reserve, existing);
    if (existing && (existing.cid !== group.conversation_id || existing.spaceId !== group.space_id)) {
      throw new Error('group request conflict');
    }
    if (!existing || existing.pending || existing.rejected) {
      await writeJson(file, { version: 1, fingerprint, cid: group.conversation_id, spaceId: group.space_id }, current);
    }
    return group;
  });
}

/** Resume only confirmed, partially materialized creations. The receipt must
 * still carry the original pending request; a missing space is never enough
 * evidence by itself, while a pending topic may create its original stable
 * id when its conversation was never written (a tombstone still blocks it). */
export async function recoverPendingGroups(userId: string, signal?: AbortSignal) {
  const guard = captureSessionAccountGuard(userId);
  const directory = path.dirname(receiptPath(userId, ''));
  if (!fs.existsSync(directory)) return;
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    if (signal?.aborted) return;
    guard();
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    try {
      const file = path.join(directory, entry.name);
      const record = await readJson<CreationReceipt>(file, { strict: true });
      const request = record.pending;
      if (!request || !safeId(request.requestId) || file !== receiptPath(userId, request.requestId)
        || !safeId(record.cid) || !safeId(record.spaceId)) continue;
      if (!await getSpace(userId, record.spaceId)) continue;
      guard();
      if (signal?.aborted) return;
      await createGroup(userId, request);
    } catch {
      log.warn('group creation recovery deferred');
    }
  }
}

async function createOrRecoverGroup(userId: string, input: GroupCreation, guard: () => void,
  reserve: (cid: string, spaceId: string, rejected?: 'name_dup') => Promise<void>, prior?: CreationReceipt) {
  const title = input.title;
  if (input.parentCid !== undefined) {
    if (!safeId(input.parentCid) || input.memberAgentIds.length || input.sourceCid !== undefined) throw new Error('invalid topic request');
    const parent = readConversationSourceSync(userId, input.parentCid);
    if (!parent?.space_id || parent.kind !== 'group' || parent.group_parent_id || parent.deleted_at) throw new Error('group unavailable');
    const parentCid = parent.conversation_id;
    const parentSpaceId = parent.space_id;
    const cid = topicRequestCid(input.requestId);
    const current = () => {
      guard();
      const source = readConversationSourceSync(userId, parentCid);
      return source?.kind === 'group' && !source.deleted_at && !source.group_parent_id
        && source.space_id === parentSpaceId;
    };
    return fileEditLock(conversationLayout(userId, cid).membersFile + '.create').runExclusive(async () => {
      guard();
      if (!current()) throw new Error('group unavailable');
      const { groupCandidates } = await import('./message-routing');
      const members = (await groupCandidates(userId, parentCid)).map(agent => ({ id: agent.agent_id, name: agent.name }));
      if (!members.length || !current()) throw new Error('group unavailable');
      const existing = await findExistingTopic(userId, input.requestId, parentCid, parentSpaceId, title);
      if (existing) {
        if (!topicMatches(existing.topic, parentCid, parentSpaceId, title)) throw new Error('topic request conflict');
        await reserve(existing.cid, parentSpaceId);
        if (prior && !prior.pending && !fs.existsSync(conversationLayout(userId, existing.cid).membersFile)) {
          throw new Error('group roster unavailable');
        }
        await initializeGroupMembers(userId, existing.cid, members, current);
        if (!current()) throw new Error('group unavailable');
        return existing.topic;
      }
      // A confirmed pending topic whose conversation is absent is the
      // interrupted first write; findExistingTopic already refused a
      // tombstoned/deleted id, so creating the original stable id is the
      // remaining recovery step. A completed receipt without its topic must
      // stay unavailable (the user may have deleted it).
      if (prior && !prior.pending) throw new Error('group unavailable');
      await reserve(cid, parentSpaceId);
      const topic = await createConversation(userId, { kind: 'group', title, conversationId: cid,
        spaceId: parentSpaceId, groupParentId: parentCid, isCurrent: current });
      if (!topicMatches(topic, parentCid, parentSpaceId, title)) throw new Error('topic request conflict');
      await initializeGroupMembers(userId, cid, members, current);
      if (!current()) throw new Error('group unavailable');
      return topic;
    });
  }
  const ids = [...new Set(input.memberAgentIds)].sort();
  if (!ids.length || ids.length > 20) throw new Error('invalid group members');
  if (input.sourceCid !== undefined) {
    if (!safeId(input.sourceCid)) throw new Error('invalid group source');
    const { captureConversationHistoryAccess } = await import('../personal_bot_collaboration');
    const { conversation: source } = await captureConversationHistoryAccess(userId, input.sourceCid);
    if (!source?.personal_bot_agent_id || !ids.includes(source.personal_bot_agent_id)) throw new Error('invalid group source');
  }
  const cid = `group-${cogSeedRequestFingerprint('submit', { requestId: input.requestId }).slice(0, 24)}`;
  const spaceId = `sp_group_${cogSeedRequestFingerprint('submit', { cid, ids, title, source: input.sourceCid }).slice(0, 24)}`;
  const current = () => { guard(); return true; };
  return fileEditLock(conversationLayout(userId, cid).membersFile + '.create').runExclusive(async () => {
    guard();
    const previous = readConversationSourceSync(userId, cid);
    if (previous?.deleted_at) throw new Error('group unavailable');
    if (previous && (previous.kind !== 'group' || previous.space_id !== spaceId)) throw new Error('group request conflict');
    if (!previous) {
      const binding = await readCogSeedConversationDeliveryBinding(userId, cid);
      guard();
      if (binding.state === 'deleted') throw new Error('group unavailable');
      if (binding.state !== 'missing') throw new Error('group request conflict');
    }
    const existing = await getSpace(userId, spaceId);
    guard();
    if (previous && existing && fs.existsSync(conversationLayout(userId, cid).membersFile)) return previous;
    if (prior?.rejected === 'name_dup') {
      if (prior.pending || previous || existing || fs.existsSync(spaceMetaFile(userId, spaceId))) {
        throw new Error('group request conflict');
      }
    } else if (prior && (!prior.pending || !existing)) throw new Error('group unavailable');
    if (existing && ids.some(id => !existing.extra_agents?.includes(id))) throw new Error('group member unavailable');
    const members = await Promise.all(ids.map(async id => {
      const agent = await getAgentForChatDispatch(userId, id);
      if (!agent || agent.enabled === false || agent.interaction_mode === 'management_only'
        || !await supportsPersonalBotScopedCollaboration(agent, spaceId)) throw new Error('group member unavailable');
      return { id, name: agent.name || id };
    }));
    guard();
    await reserve(cid, spaceId);
    if (!existing) {
      if (previous) throw new Error('group space unavailable');
      const result = await createSpace(userId, { name: title, space_id: spaceId, extra_agents: ids, join_mode: 'invite' }, guard);
      if (result.ok === false) {
        if (result.error === 'name_dup') await reserve(cid, spaceId, result.error);
        throw new Error(result.error);
      }
    }
    const group = previous ?? await createConversation(userId, { kind: 'group', title, conversationId: cid, spaceId, isCurrent: current });
    if (group.kind !== 'group' || group.space_id !== spaceId) throw new Error('group request conflict');
    await initializeGroupMembers(userId, cid, members, current);
    guard();
    return group;
  });
}
