/** Serialized source identity only. Shape validation provides no authority:
 * capture/KSTAR owners must re-read their original host proof before writes.
 * No storage, grants, migration, dispatch or current-conversation fallback.
 * Task-origin taskId is the OWNING KSTAR task ID, never a CogSeed backend
 * rootTaskId. Resolve backend identity only through original task/episode
 * lineage; UI navigation must resolve the domain before opening a backend task.
 */
import { safeId } from '../../storage';

export interface LearningSourceScopeV1 {
  version: 1;
  assistantId: string;
  workspaceId: string | null;
  projectId?: string;
  conversationId: string;
}
export type LearningSourceOriginV1 =
  | (LearningSourceScopeV1 & {
    kind: 'task'; taskId: string; requirementId: string; episodeIds: string[];
    runId?: never; turnId?: never; terminalMessageId?: never;
  })
  | (LearningSourceScopeV1 & {
    kind: 'conversation_turn'; runId: string; turnId: string; terminalMessageId: string;
    taskId?: never; requirementId?: never; episodeIds?: never;
  });
export type TaskLearningSourceOriginV1 = Extract<LearningSourceOriginV1, { kind: 'task' }>;
export type ConversationTurnLearningSourceOriginV1 = Extract<LearningSourceOriginV1, { kind: 'conversation_turn' }>;

const validId = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && safeId(value);

/** Undefined preserves legacy reads. New automatic writes must require a
 * populated branch in their owning validator, not silently default its scope. */
export function normalizeLearningSourceOrigin(value: unknown): LearningSourceOriginV1 | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid learning source origin');
  const row = value as Record<string, unknown>;
  const common = ['version', 'kind', 'assistantId', 'workspaceId', 'projectId', 'conversationId'];
  const fields = row.kind === 'task' ? ['taskId', 'requirementId', 'episodeIds']
    : row.kind === 'conversation_turn' ? ['runId', 'turnId', 'terminalMessageId'] : [];
  if (!fields.length || Object.keys(row).some(key => ![...common, ...fields].includes(key))
    || row.version !== 1 || !validId(row.assistantId) || !validId(row.conversationId)
    || row.workspaceId !== null && !validId(row.workspaceId)
    || Object.hasOwn(row, 'projectId') && !validId(row.projectId)) throw new Error('invalid learning source origin');
  const scope: LearningSourceScopeV1 = { version: 1, assistantId: row.assistantId,
    workspaceId: row.workspaceId as string | null, conversationId: row.conversationId,
    ...(row.projectId !== undefined ? { projectId: row.projectId as string } : {}) };
  if (row.kind === 'task') {
    if (!validId(row.taskId) || !validId(row.requirementId) || !Array.isArray(row.episodeIds)
      || !row.episodeIds.length || row.episodeIds.some(id => !validId(id))
      || new Set(row.episodeIds).size !== row.episodeIds.length) throw new Error('invalid task learning source origin');
    return { ...scope, kind: 'task', taskId: row.taskId, requirementId: row.requirementId, episodeIds: [...row.episodeIds] as string[] };
  }
  if (!validId(row.runId) || !validId(row.turnId) || !validId(row.terminalMessageId))
    throw new Error('invalid conversation turn learning source origin');
  return { ...scope, kind: 'conversation_turn', runId: row.runId, turnId: row.turnId, terminalMessageId: row.terminalMessageId };
}

/** Optional only for historical storage shape. Presence/shape is not authority;
 * the original source/save owner must construct this after source verification.
 * Missing contracts never establish historical approval or shared scope.
 */
export interface AutomaticLearningSourceContractV1 {
  version: 1;
  originRequired: true;
  sourceOrigin: LearningSourceOriginV1;
}
export function normalizeAutomaticLearningSourceContract(value: unknown): AutomaticLearningSourceContractV1 | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid learning source contract');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(key => !['version', 'originRequired', 'sourceOrigin'].includes(key))
    || row.version !== 1 || row.originRequired !== true) throw new Error('invalid learning source contract');
  const sourceOrigin = normalizeLearningSourceOrigin(row.sourceOrigin);
  if (!sourceOrigin) throw new Error('learning source contract requires original origin');
  return { version: 1, originRequired: true, sourceOrigin };
}
