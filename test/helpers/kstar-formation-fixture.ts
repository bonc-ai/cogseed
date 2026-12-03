/** Synthetic persisted sources only; callers must own a temporary workspace. */
import * as os from 'node:os';
import * as fs from 'node:fs';
import type { SaveRecallCandidateInput } from '../../src/main/features/recall/candidate-service';

export const UID = 'user-evolution-ontology';
export const MODULE_ID = 'mod-evolution';
export async function seedKstarFormation(options: { workspaceId?: string; projectId?: string; grant?: boolean } = {}) {
  if (!fs.realpathSync(process.env.COGSEED_WORKSPACE_ROOT!).startsWith(fs.realpathSync(os.tmpdir()))) throw new Error('temp fixtures only');
  const requirements = await import('../../src/main/features/kstar/requirement-store');
  const episodes = await import('../../src/main/features/kstar/episode-store');
  const reviews = await import('../../src/main/features/kstar/review-service');
  const store = await import('../../src/main/features/recall/store');
  const { conversationLayout } = await import('../../src/main/util/project-layout');
  const { writeJson, appendJsonlAtomic } = await import('../../src/main/storage');
  const { cognitionMessageSourceRef } = await import('../../src/main/features/recall/source-locator');
  const bridge = await import('../../src/main/features/cognition_bridge');
  const ontology = await import('../../src/main/features/cognition/ontology/service');
  await bridge.replaceCognitionSources(UID, { mode: 'unified', revision: 1, records: { 'ability-assets': {}, candidates: {} },
    po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: '2026-11-12T00:00:00.000Z' });
  await ontology.commitOntologyCommand(UID, { commandId: 'seed-module', expectedRevision: 0, actions: [{ intent: 'create', recordId: MODULE_ID,
    sourceLabel: 'synthetic fixture', record: { kind: 'module', name: 'Verification', description: 'Synthetic fixture module',
      scope: options.workspaceId ? { kind: 'workspace', id: options.workspaceId } : options.projectId ? { kind: 'project', id: options.projectId } : { kind: 'personal' }, access: 'task' } }] });
  const cid = 'gconv-evolution', mid = 'msg-evolution', now = '2026-11-12T00:00:00.000Z';
  const layout = conversationLayout(UID, cid, options.projectId || null);
  const conversation = { ownerId: UID, conversation_id: cid, title: 'Synthetic KSTAR source', kind: 'normal', agent_id: '', skill_id: '',
    session_id: `gconv-${cid}`, created_at: now, updated_at: now,
    ...(options.projectId ? { project_id: options.projectId } : {}), ...(options.workspaceId ? { space_id: options.workspaceId } : {}) };
  await writeJson(layout.metaFile, conversation);
  await writeJson(layout.indexFile, [conversation]);
  const message = { id: mid, ts: now, from: 'user', to: ['commander'], text: 'Deliver a report including a verification section.' };
  await appendJsonlAtomic(layout.messageFile, message);
  const source = cognitionMessageSourceRef(cid, message);
  const task = requirements.createKstarTaskRecord(UID, { conversationId: cid, title: 'Synthetic task', ...options });
  let requirement = requirements.createKstarRequirementRecord(UID, { taskId: task.id, conversationId: cid,
    userMessageIds: [mid], title: 'Synthetic requirement', goalText: message.text });
  requirement = { ...requirement, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}), status: 'closed',
    episodeIds: ['kse-evolution-1'], projectionId: 'proj-evolution', projectionIds: ['proj-evolution'], closedAt: now };
  await requirements.replaceKstarTask(UID, { ...task, status: 'closed', requirementIds: [requirement.id] });
  await requirements.replaceKstarRequirement(UID, requirement);
  await store.writeRecallJsonRecord(UID, 'projections', 'proj-evolution', { schemaVersion: 2, ownerId: UID, id: 'proj-evolution',
    taskRunId: task.id, conversationId: cid, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options.projectId ? { projectId: options.projectId } : {}), purpose: 'report', authorization: 'not_required',
    assetIds: [], sourceRefs: [source], omittedRefs: [], status: 'confirmed', createdAt: now });
  const episode = await episodes.writeKstarEpisode(UID, { schemaVersion: 1, ownerId: UID, id: 'kse-evolution-1', sessionId: cid,
    taskId: task.id, requirementId: requirement.id, projectionId: 'proj-evolution',
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: options.workspaceId ? { workspaceId: options.workspaceId } : {},
    t: { userGoal: requirement.goalText, constraints: [] }, a: { toolCalls: [], agentActions: [] },
    r: { status: 'completed', finalText: 'Synthetic report missed verification.', producedFiles: [] }, evidenceRefs: [source], createdAt: now, updatedAt: now });
  const review = await reviews.saveKstarReviewRecord(UID, { ...reviews.createInitialKstarReview(episode), outcome: 'worse_than_expected', attribution: 'rule_gap',
    reason: 'Missing verification.', confidence: 0.9, reviewState: 'confirmed', reviewStatus: 'confirmed',
    lesson: 'Always include the verification section before delivery.' });
  const cards = await import('../../src/main/features/kstar/evolution-card');
  const card = (await cards.notifyRequirementSettled(UID, requirement.id, 'requirement_closed'))!;
  if (options.grant !== false) await (await import('../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { kstarDraftsEnabled: true });
  return { card, requirement, task, episode, review, source, conversation, layout };
}
export function ruleProposal(reviewId: string, episodeId: string) {
  return { reason: 'The persisted review identified missing verification.', evidence: [`kstar-review:${reviewId}`, `kstar-episode:${episodeId}`],
    actions: [{ intent: 'create', recordId: 'rule-kstar-verify', sourceLabel: 'Synthetic review', record: { kind: 'rule', moduleId: MODULE_ID,
      name: 'Include verification', requirement: 'Always include the verification section before delivery.', strength: 'default', condition: null,
      effect: { kind: 'note' }, exception: '' } }], refs: [{ moduleId: MODULE_ID, recordId: 'rule-kstar-verify', versionPolicy: 'current' }], identityEvidence: [] };
}
export async function formationInput(f: Awaited<ReturnType<typeof seedKstarFormation>>): Promise<SaveRecallCandidateInput> {
  const proof = await import('../../src/main/features/recall/kstar-formation-provenance');
  const formation = await import('../../src/main/features/recall/ontology-formation');
  const { readOntologyDocument } = await import('../../src/main/features/cognition/ontology/service');
  const captured = await proof.captureKstarFormationSource(UID, { cardId: f.card.id, episodeId: f.episode.id, reviewId: f.review.id,
    target: 'ontology', expectedAttempt: 1, expectedFingerprint: f.card.fingerprint });
  const captureKey = proof.kstarFormationCaptureKey(captured.provenance);
  const { candidateIdForCaptureKey } = await import('../../src/main/features/recall/candidate-service');
  const plan = formation.parseOntologyFormationProposal(readOntologyDocument(UID), candidateIdForCaptureKey(captureKey), ruleProposal(f.review.id, f.episode.id), f.review.lesson, undefined, 'ontology')!;
  return { rawStatement: true, proposalTarget: 'ontology', judgment: f.review.lesson!, value: f.review.lesson!, summary: 'Verification discipline',
    suggestedType: 'rule', suggestedScope: captured.workspaceId ? `space:${captured.workspaceId}` : 'report', suggestedAction: 'create', risk: 'low',
    sourceRefs: [f.source], evidenceRefs: [f.source], kstarProvenance: captured.provenance, captureKey, scopePolicy: captured.scopePolicy,
    ...(captured.workspaceId ? { spaceId: captured.workspaceId } : {}), ontologyFormation: plan,
    learningProvenance: { episodeId: f.episode.id, projectionId: f.episode.projectionId!, ruleRefs: [], attribution: f.review.attribution } };
}
