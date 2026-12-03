/** Early HOST association only, not a formation proof or permission.
 * Re-read the owning backend record after linkKstarTask: launch may still hold
 * the pre-link object. Forward associations survive the mutable latest reverse
 * pointer and unrelated lifecycle updates. An unavailable bridge is absence;
 * it must never stop foreground execution or borrow a conversation's latest.
 *
 * The revision commits source identity/content/membership/scope BEFORE review.
 * It is deliberately distinct from settled KstarFormationProvenance revisions.
 * Later persisted runtimeRunId binding belongs to the receipt consumer, never
 * to a local run-request id and never to a rewrite of this frozen origin.
 */
import { createHash } from 'node:crypto';
import { fileEditLock } from '../../util/locks';
import { safeId } from '../../storage';
import { withConversationSourceConsistency } from '../chats';
import { cogseedTaskFile } from '../cogseed_backend/paths';
import { readCogSeedTask } from '../cogseed_backend/task-store';
import type { CogSeedTaskRecord } from '../cogseed_backend/types';
import { readContextProjection } from '../recall/context-projection';
import { readRecallJsonRecord } from '../recall/store';
import { recallJsonRecordPath } from '../recall/paths';
import { readLocatedMessage } from '../recall/source-locator';
import { readKstarTask, readKstarRequirement } from './requirement-store';
import { kstarRecordPath } from './paths';
import { validateKstarExecutionOrigin, type KstarExecutionOrigin } from './execution-contract';

type HostScope = Pick<CogSeedTaskRecord, 'ownerId' | 'taskId' | 'requestId' | 'runtimeSessionId' | 'conversationId'>;

function canonical(value: unknown): string {
  const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sort(x)])) : v;
  return JSON.stringify(sort(value));
}

function sameHost(userId: string, expected: HostScope, task: CogSeedTaskRecord): boolean {
  return expected.ownerId === userId && task.ownerId === userId && task.taskId === expected.taskId
    && task.requestId === expected.requestId && task.runtimeSessionId === expected.runtimeSessionId
    && !!task.conversationId && task.conversationId === expected.conversationId;
}

export async function resolveHostExecutionOrigin(userId: string, expected: HostScope): Promise<KstarExecutionOrigin | undefined> {
  try {
    const seed = await readCogSeedTask(userId, expected.taskId);
    if (!seed || !sameHost(userId, expected, seed) || !seed.kstarTaskId || !seed.kstarRequirementId || !seed.kstarProjectionId) return undefined;
    const files = [cogseedTaskFile(userId, seed.taskId), kstarRecordPath(userId, 'tasks', seed.kstarTaskId),
      kstarRecordPath(userId, 'requirements', seed.kstarRequirementId), recallJsonRecordPath(userId, 'projections', seed.kstarProjectionId),
      ...(seed.kstarForecastId ? [recallJsonRecordPath(userId, 'world-model-forecasts', seed.kstarForecastId)] : [])].sort();
    const read = async (): Promise<KstarExecutionOrigin | undefined> => {
      const host = await readCogSeedTask(userId, expected.taskId);
      if (!host || !sameHost(userId, expected, host) || host.kstarTaskId !== seed.kstarTaskId
        || host.kstarRequirementId !== seed.kstarRequirementId || host.kstarProjectionId !== seed.kstarProjectionId
        || host.kstarForecastId !== seed.kstarForecastId) return undefined;
      const task = await readKstarTask(userId, seed.kstarTaskId!);
      const requirement = await readKstarRequirement(userId, seed.kstarRequirementId!);
      const projection = await readContextProjection(userId, seed.kstarProjectionId!, { preserveSourceBindings: true });
      if (!task || !requirement || task.conversationId !== host.conversationId || requirement.conversationId !== host.conversationId
        || requirement.taskId !== task.id || !task.requirementIds.includes(requirement.id)
        || !requirement.projectionIds.includes(projection.id) || projection.taskRunId !== task.id
        || projection.conversationId !== host.conversationId || projection.status !== 'confirmed'
        || !requirement.userMessageIds.length || new Set(requirement.userMessageIds).size !== requirement.userMessageIds.length
        || (host.groupChatSourceMessageId !== undefined && !requirement.userMessageIds.includes(host.groupChatSourceMessageId))
        || (host.kstarForecastId !== undefined && host.kstarForecastId !== requirement.forecastId)) return undefined;
      let forecastSource: Record<string, unknown> | undefined;
      if (host.kstarForecastId) {
        const forecast = await readRecallJsonRecord(userId, 'world-model-forecasts', host.kstarForecastId);
        if (!forecast || forecast.taskRunId !== task.id || forecast.requirementId !== requirement.id
          || forecast.projectionId !== projection.id) return undefined;
        const { createdAt: _created, ...source } = forecast;
        forecastSource = source;
      }
      const messages = [];
      let scope: unknown;
      for (const id of requirement.userMessageIds) {
        const owned = await readLocatedMessage(userId, { conversationId: host.conversationId!, messageId: id });
        // Conversation ownership comes from the user-scoped owning reader;
        // its normalized DTO intentionally has no ownerId field.
        if (!owned || owned.message.id !== id || owned.message.from !== 'user'
          || owned.conversation.conversation_id !== host.conversationId) return undefined;
        const c = owned.conversation;
        const workspaceId = c.space_id || undefined, projectId = c.project_id || undefined;
        if (workspaceId !== requirement.workspaceId || task.workspaceId !== requirement.workspaceId
          || projection.workspaceId !== workspaceId || projection.projectId !== projectId
          || (host.spaceId !== undefined && host.spaceId !== workspaceId)
          || (workspaceId && !safeId(workspaceId)) || (projectId && !safeId(projectId))) return undefined;
        scope = { conversationId: host.conversationId, workspaceId, projectId, kind: c.kind };
        // Identity/source semantics, excluding unrelated lifecycle clocks.
        const { ts: _ts, ...source } = owned.message;
        messages.push(source);
      }
      const { status: _status, createdAt: _created, confirmedAt: _confirmed, decidedAt: _decided,
        decisionNote: _note, semanticaTrace: _trace, ...projectionSource } = projection;
      const identity = { requestId: host.requestId, runtimeSessionId: host.runtimeSessionId, kstarTaskId: task.id,
        requirementId: requirement.id, projectionId: projection.id,
        ...(host.kstarForecastId === undefined ? {} : { forecastId: host.kstarForecastId }) };
      const sourceRevision = createHash('sha256').update(canonical({ hostTaskId: host.taskId, identity, scope,
        sourceMessageId: host.groupChatSourceMessageId, agentId: host.agentId,
        requirement: { userMessageIds: requirement.userMessageIds, title: requirement.title, goalText: requirement.goalText, rHat: requirement.rHat },
        messages, projection: projectionSource, forecast: forecastSource })).digest('hex');
      const parsed = validateKstarExecutionOrigin({ ...identity, sourceRevision });
      return parsed.ok ? parsed.value : undefined;
    };
    const locked = (i: number): Promise<KstarExecutionOrigin | undefined> => i === files.length
      ? withConversationSourceConsistency(userId, [seed.conversationId!], read)
      : fileEditLock(files[i]).runExclusive(() => locked(i + 1));
    return await locked(0);
  } catch {
    // Missing/corrupt/foreign source is a held association, never new authority.
    return undefined;
  }
}

/** Current validation never returns a replacement origin for the caller. */
export async function validateHostExecutionOrigin(userId: string, expected: HostScope, origin: unknown): Promise<boolean> {
  const parsed = validateKstarExecutionOrigin(origin);
  if (!parsed.ok) return false;
  const current = await resolveHostExecutionOrigin(userId, expected);
  return current !== undefined && canonical(current) === canonical(parsed.value);
}
