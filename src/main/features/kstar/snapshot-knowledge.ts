/** Lossless snapshot review adapter. Ownership comes from exact durable request
 * or run/actor records; receipt constraints narrow C1, never complete its skill
 * membership subset. No current-task pointer, repair, model or publication. */
import { isDeepStrictEqual } from 'node:util';
import { safeId } from '../../storage';
import { readRun } from '../group_chat/run_store';
import { createOntologyQueryReceiptReader } from '../cognition/ontology-shared/query-receipt';
import { read as readExecution } from '../execution-records';
import { readCogSeedTaskByRequestId } from '../cogseed_backend/task-store';
import { normalizeStoredKstarKnowledge, parseKstarForecastEnvelope } from '../cogseed_runtime/kernel/kstar-forecast';
import { listActionSnapshots, type KstarActionSnapshot } from './action-snapshot';
import { readKstarEpisode } from './episode-store';
import { auditKstarKnowledge, isKstarKnowledgeAudit, type KstarKnowledgeAudit, type KstarKnowledgeAuditContext } from './knowledge-audit';
import type { KstarEpisodeRecord } from './types';

export interface KstarSnapshotDeclaration {
  snapshotId: string;
  seq: number;
  envelopeSequence?: number;
  instance: KstarActionSnapshot['instance'];
  knowledgePin: KstarActionSnapshot['knowledgePin'];
  frozenAt: string;
}
export interface KstarSnapshotKnowledgeAudit {
  declaration: KstarSnapshotDeclaration;
  /** Membership plus receipt context, distinct from an audit's positive reads. */
  contextVerified: boolean;
  audit?: KstarKnowledgeAudit;
}

export async function ownedActionSnapshots(userId: string, episode: KstarEpisodeRecord, rows: readonly KstarActionSnapshot[]): Promise<KstarActionSnapshot[]> {
  if (episode.ownerId !== userId || !episode.runtimeSessionId) return [];
  const sameSession = rows.filter(row => row.instance?.runtimeSessionId === episode.runtimeSessionId);
  if (episode.sessionKind === 'cogseed_runtime') {
    return episode.requestId ? sameSession.filter(row => row.instance.requestId === episode.requestId) : [];
  }
  if (episode.sessionKind !== 'group_chat' || !safeId(episode.taskRunId)
    || episode.runtimeSessionId !== `grun-${episode.taskRunId}` || !episode.sessionId.startsWith('gconv-')) return [];
  const cid = episode.sessionId.slice(6);
  if (!safeId(cid)) return [];
  const prefix = `${cid}:${episode.taskRunId}`;
  const run = await readRun(userId, cid, episode.taskRunId!);
  // The commander has the exact run request. Agent suffixes need the durable
  // actor dispatch relation; neither member candidates nor reuseTurnIds suffice.
  const requests = new Set([prefix, ...(run?.actors.filter(actor => actor.dispatched.length)
    .map(actor => `${prefix}:${actor.agent_id}`) || [])]);
  return sameSession.filter(row => requests.has(row.instance.requestId));
}

async function receiptContext(userId: string, episode: KstarEpisodeRecord, row: KstarSnapshotDeclaration): Promise<{ ids: string[]; scope: NonNullable<KstarKnowledgeAuditContext['snapshotScope']> } | undefined> {
  if (!Number.isFinite(Date.parse(row.frozenAt))) return undefined;
  if (episode.sessionKind === 'cogseed_runtime' && episode.requestId) {
    const task = await readCogSeedTaskByRequestId(userId, episode.requestId);
    if (!task || task.ownerId !== userId || task.requestId !== row.instance.requestId
      || task.runtimeSessionId !== row.instance.runtimeSessionId || task.runtimeRunId !== episode.taskRunId
      || !safeId(task.taskId) || !safeId(task.executionId) || row.knowledgePin.taskRef !== task.taskId) return undefined;
    return { ids: [task.taskId], scope: { receiptTaskRunIds: [task.taskId], turnIds: [], receiptsBefore: row.frozenAt, receiptsSince: task.createdAt, executionId: task.executionId } };
  }
  if (episode.sessionKind !== 'group_chat' || !episode.taskRunId || !episode.sessionId.startsWith('gconv-')) return undefined;
  const cid = episode.sessionId.slice(6), prefix = `${cid}:${episode.taskRunId}`;
  const actor = row.instance.requestId === prefix ? 'commander' : row.instance.requestId.slice(prefix.length + 1);
  const turn = row.knowledgePin.turnId;
  if (!safeId(turn) || (row.knowledgePin.taskRef !== undefined && row.knowledgePin.taskRef !== episode.taskId)) return undefined;
  const run = await readRun(userId, cid, episode.taskRunId);
  // Commander legacy records do not have a dispatched-turn owner in run_store.
  // Their declarations survive, but their query/skill context remains unknown.
  if (!run?.actors.some(member => member.agent_id === actor && member.dispatched.includes(turn!))) return undefined;
  try {
    const execution = await readExecution(userId, `turn-${turn}`);
    if (execution.uid !== userId || execution.executionId !== `turn-${turn}` || execution.conversationId !== cid
      || execution.agentId !== actor || execution.boundary !== 'real' || execution.status !== 'completed'
      || !Number.isFinite(Date.parse(execution.startedAt)) || Date.parse(execution.startedAt) > Date.parse(row.frozenAt)) return undefined;
    return { ids: [turn!], scope: { receiptTaskRunIds: [turn!], turnIds: [turn!], receiptsBefore: row.frozenAt, receiptsSince: execution.startedAt } };
  } catch { return undefined; }
}

export async function auditSnapshotDeclarations(userId: string, episode: KstarEpisodeRecord, declarations: readonly KstarSnapshotDeclaration[], context: KstarKnowledgeAuditContext): Promise<KstarSnapshotKnowledgeAudit[]> {
  const durable = await readKstarEpisode(userId, episode.id).catch(() => null);
  const snapshots = durable?.runtimeSessionId
    ? await ownedActionSnapshots(userId, durable, await listActionSnapshots(userId, durable.runtimeSessionId)) : [];
  const ontologyReceipts = createOntologyQueryReceiptReader(userId);
  const result: KstarSnapshotKnowledgeAudit[] = [];
  for (const declaration of declarations) {
    // Legacy concurrent writers could repeat id/seq. Match every durable
    // declaration/context field, never the first id. Indistinguishable rows
    // stay separate in the review but cannot supply a unique receipt binding.
    const matches = snapshots.filter(snapshot => isDeepStrictEqual({
      snapshotId: snapshot.id, seq: snapshot.seq,
      ...(snapshot.envelopeSequence !== undefined ? { envelopeSequence: snapshot.envelopeSequence } : {}),
      instance: snapshot.instance, knowledgePin: snapshot.knowledgePin, frozenAt: snapshot.frozenAt,
    }, declaration));
    const bound = durable && matches.length === 1
      ? await receiptContext(userId, durable, declaration).catch(() => undefined) : undefined;
    const audit = await auditKstarKnowledge(userId, bound ? [durable!.taskRunId!, ...bound.ids] : [], declaration.knowledgePin.declared,
      { ...context, ontologyReceipts, snapshotScope: bound?.scope || { receiptTaskRunIds: [], turnIds: [], receiptsBefore: declaration.frozenAt } });
    // No task/run/turn context cannot certify even a no-knowledge assertion.
    result.push({ declaration, contextVerified: Boolean(bound), ...(audit ? { audit: bound ? audit : { ...audit, status: 'partial' } } : {}) });
  }
  return result;
}

function object(value: unknown): value is Record<string, any> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
export function isSnapshotKnowledgeAudits(value: unknown): value is KstarSnapshotKnowledgeAudit[] {
  if (!Array.isArray(value)) return false;
  return value.every(row => {
    if (!object(row) || !object(row.declaration) || typeof row.contextVerified !== 'boolean') return false;
    const d = row.declaration;
    if (typeof d.snapshotId !== 'string' || !d.snapshotId || !Number.isSafeInteger(d.seq) || d.seq < 0
      || (d.envelopeSequence !== undefined && (!Number.isSafeInteger(d.envelopeSequence) || d.envelopeSequence < 0))
      || !object(d.instance) || typeof d.instance.runtimeSessionId !== 'string' || !d.instance.runtimeSessionId
      || typeof d.instance.requestId !== 'string' || !d.instance.requestId
      || (d.instance.traceId !== undefined && typeof d.instance.traceId !== 'string')
      || typeof d.frozenAt !== 'string' || !Number.isFinite(Date.parse(d.frozenAt))
      || !object(d.knowledgePin) || !object(d.knowledgePin.skillVersionPins)
      || !Object.values(d.knowledgePin.skillVersionPins).every(pin => typeof pin === 'string')
      || (d.knowledgePin.ontologyRevision !== undefined && (!Number.isSafeInteger(d.knowledgePin.ontologyRevision) || d.knowledgePin.ontologyRevision < 0))
      || ['taskRef', 'turnId'].some(key => d.knowledgePin[key] !== undefined && typeof d.knowledgePin[key] !== 'string')) return false;
    const raw = d.knowledgePin.declared;
    if (raw === undefined) return row.audit === undefined;
    if (!object(raw) || (!('basis' in raw) && (typeof raw.none !== 'boolean' || !Array.isArray(raw.refs)))) return false;
    const declared = normalizeStoredKstarKnowledge(raw as any);
    const parsed = parseKstarForecastEnvelope({ actions: [{ action: 'stored declaration', expectedResult: 'stored declaration' }], knowledge: declared });
    if (!parsed.ok || !isKstarKnowledgeAudit(row.audit) || !isDeepStrictEqual(row.audit.declared, declared)
      || row.audit.basis !== declared?.basis || (!row.contextVerified && row.audit.status !== 'partial')) return false;
    return true;
  });
}
