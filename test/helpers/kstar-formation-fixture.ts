/** Synthetic persisted sources only; callers must own a temporary workspace. */
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SaveRecallCandidateInput } from '../../src/main/features/recall/candidate-service';

export const UID = 'user-evolution-ontology';
export const MODULE_ID = 'mod-evolution';
export async function seedKstarFormation(options: { userId?: string; workspaceId?: string; projectId?: string; grant?: boolean; formalGroupSource?: boolean } = {}) {
  const { userId = UID, ...sourceOptions } = options;
  if (!fs.realpathSync(process.env.COGSEED_WORKSPACE_ROOT!).startsWith(fs.realpathSync(os.tmpdir()))) throw new Error('temp fixtures only');
  const assistantId = 'assistant-evolution';
  const runId = 'run-evolution-formal';
  if (options.formalGroupSource) {
    (await import('../../src/main/features/users')).initActiveUser({ defaultLocalId: userId });
    const { userAgentsDir } = await import('../../src/main/paths');
    const agentDir = path.join(userAgentsDir(userId), assistantId);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'agent.json'), JSON.stringify({
      agent_id: assistantId, name: 'Synthetic review assistant', workflow: 'Verify the report.', skill_list: [],
    }));
    if (options.workspaceId) {
      const result = await (await import('../../src/main/features/spaces')).createSpace(userId, {
        space_id: options.workspaceId, name: 'Synthetic review space', extra_agents: [assistantId],
      });
      if (!result.ok || result.space.space_id !== options.workspaceId) throw new Error('fixture workspace unavailable');
    }
  }
  const requirements = await import('../../src/main/features/kstar/requirement-store');
  const episodes = await import('../../src/main/features/kstar/episode-store');
  const reviews = await import('../../src/main/features/kstar/review-service');
  const store = await import('../../src/main/features/recall/store');
  const { conversationLayout } = await import('../../src/main/util/project-layout');
  const { writeJson, appendJsonlAtomic } = await import('../../src/main/storage');
  const { cognitionMessageSourceRef } = await import('../../src/main/features/recall/source-locator');
  const bridge = await import('../../src/main/features/cognition_bridge');
  const { editCognitionDocument } = await import('../../src/main/features/cognition_kernel/store');
  await bridge.replaceCognitionSources(userId, { mode: 'unified', revision: 1, records: { 'ability-assets': {}, candidates: {} },
    po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: '2026-11-12T00:00:00.000Z' });
  const nowSeed = '2026-11-12T00:00:00.000Z';
  await editCognitionDocument(userId, (doc) => {
    doc.ontology = {
      schemaVersion: 1,
      ownerId: userId,
      revision: 1,
      records: {
        [MODULE_ID]: {
          id: MODULE_ID,
          kind: 'module',
          version: 1,
          status: 'active',
          access: 'task',
          createdAt: nowSeed,
          updatedAt: nowSeed,
          source: { kind: 'user', label: 'synthetic fixture' },
          name: 'Verification',
          description: 'Synthetic fixture module',
          scope: options.workspaceId ? { kind: 'workspace', id: options.workspaceId } : options.projectId ? { kind: 'project', id: options.projectId } : { kind: 'personal' },
        },
      },
      history: [],
      receipts: {},
    };
  });
  const cid = 'gconv-evolution', mid = 'msg-evolution', now = '2026-11-12T00:00:00.000Z';
  const layout = conversationLayout(userId, cid, options.projectId || null);
  const conversation = { ownerId: userId, conversation_id: cid, title: 'Synthetic KSTAR source', kind: 'normal', agent_id: '', skill_id: '',
    session_id: `gconv-${cid}`, created_at: now, updated_at: now,
    ...(options.formalGroupSource ? { personal_bot_agent_id: assistantId } : {}),
    ...(options.projectId ? { project_id: options.projectId } : {}), ...(options.workspaceId ? { space_id: options.workspaceId } : {}) };
  await writeJson(layout.metaFile, conversation);
  await writeJson(layout.indexFile, [conversation]);
  const submitRequestId = 'submit-evolution-formal';
  const message = { id: mid, ts: now, from: 'user', to: ['commander'], text: 'Deliver a report including a verification section.',
    ...(options.formalGroupSource ? { run_id: runId, action_request_id: submitRequestId } : {}) };
  await appendJsonlAtomic(layout.messageFile, message);
  const source = cognitionMessageSourceRef(cid, message);
  const terminal = { id: 'msg-evolution-formal', ts: now, from: assistantId, to: ['user'],
    text: 'Synthetic report missed verification.', run_id: runId, turn_id: 'turn-evolution-formal', turn_end: true,
    source_scope: { version: 1, assistant_id: assistantId, workspace_id: options.workspaceId ?? null,
      ...(options.projectId ? { project_id: options.projectId } : {}) } };
  if (options.formalGroupSource) {
    const runs = await import('../../src/main/features/group_chat/run_store');
    const group = await import('../../src/main/features/group_chat');
    await (await import('../../src/main/features/group_chat/state')).ensureAgentMember(userId, cid, assistantId);
    const run = await runs.createRun({ uid: userId, cid, runId, submittedText: message.text,
      memberAgentIds: [assistantId], mentionAgentIds: [assistantId], personalBotRoot: true, personalBotOwnerId: assistantId });
    if (!run) throw new Error('fixture run unavailable');
    await group._writeSubmitClaim(userId, cid, submitRequestId, { version: 1, request_id: submitRequestId,
      payload_hash: 'a'.repeat(64), state: 'accepted', updated_at: now, run_id: runId, message_id: mid,
      recipient_ids: [assistantId], dispatch_turn_ids: { [assistantId]: terminal.turn_id } });
    const { task: rootTask } = await (await import('../../src/main/features/cogseed_backend/task-store'))
      .createCogSeedTask(userId, { requestId: `req-${submitRequestId}`, task: message.text, conversationId: cid,
        agentId: assistantId, executionKind: 'group-chat', groupChatRunId: runId });
    const { transitionCogSeedTask } = await import('../../src/main/features/cogseed_backend/lifecycle');
    for (const state of ['queued', 'running', 'completed'] as const) await transitionCogSeedTask(userId, rootTask.taskId, state);
    await runs.recordRunDispatch(userId, cid, runId, assistantId, terminal.turn_id);
    await appendJsonlAtomic(layout.messageFile, terminal);
    await runs.recordRunActorTerminal(userId, cid, runId, assistantId, { terminal: 'done', messages: 1 });
    await runs.recordPersonalBotFinalDelivery(userId, cid, runId, assistantId, terminal.id);
    await runs.updateRun(userId, cid, runId, row => ({ ...row, status: 'completed' }));
  }
  const task = requirements.createKstarTaskRecord(userId, { conversationId: cid, title: 'Synthetic task', ...sourceOptions });
  let requirement = requirements.createKstarRequirementRecord(userId, { taskId: task.id, conversationId: cid,
    userMessageIds: [mid], title: 'Synthetic requirement', goalText: message.text });
  requirement = { ...requirement, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}), status: 'closed',
    episodeIds: ['kse-evolution-1'], projectionId: 'proj-evolution', projectionIds: ['proj-evolution'], closedAt: now };
  await requirements.replaceKstarTask(userId, { ...task, status: 'closed', requirementIds: [requirement.id] });
  await requirements.replaceKstarRequirement(userId, requirement);
  await store.writeRecallJsonRecord(userId, 'projections', 'proj-evolution', { schemaVersion: 2, ownerId: userId, id: 'proj-evolution',
    taskRunId: task.id, conversationId: cid, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options.projectId ? { projectId: options.projectId } : {}), purpose: 'report', authorization: 'not_required',
    assetIds: [], sourceRefs: [source], omittedRefs: [], status: 'confirmed', createdAt: now });
  const episode = await episodes.writeKstarEpisode(userId, { schemaVersion: 1, ownerId: userId, id: 'kse-evolution-1', sessionId: cid,
    ...(options.formalGroupSource ? { sessionKind: 'group_chat' as const, taskRunId: runId } : {}),
    taskId: task.id, requirementId: requirement.id, projectionId: 'proj-evolution',
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: options.workspaceId ? { workspaceId: options.workspaceId } : {},
    t: { userGoal: requirement.goalText, constraints: [] }, a: { toolCalls: [], agentActions: [] },
    r: { status: 'completed', finalText: terminal.text, producedFiles: [] },
    evidenceRefs: options.formalGroupSource ? [source, cognitionMessageSourceRef(cid, terminal)] : [source], createdAt: now, updatedAt: now });
  const review = await reviews.saveKstarReviewRecord(userId, { ...reviews.createInitialKstarReview(episode), outcome: 'worse_than_expected', attribution: 'rule_gap',
    reason: 'Missing verification.', confidence: 0.9, reviewState: 'confirmed', reviewStatus: 'confirmed',
    lesson: 'Always include the verification section before delivery.' });
  const cards = await import('../../src/main/features/kstar/evolution-card');
  const card = (await cards.notifyRequirementSettled(userId, requirement.id, 'requirement_closed'))!;
  if (options.grant !== false) await (await import('../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(userId, { kstarDraftsEnabled: true });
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
  const captured = await proof.captureKstarFormationSource(UID, { cardId: f.card.id, episodeId: f.episode.id, reviewId: f.review.id,
    target: 'ontology', expectedAttempt: 1, expectedFingerprint: f.card.fingerprint });
  const captureKey = proof.kstarFormationCaptureKey(captured.provenance);
  const { candidateIdForCaptureKey } = await import('../../src/main/features/recall/candidate-service');
  const plan = formation.parseOntologyFormationProposal(formation.readOntologyFormationDocument(UID), candidateIdForCaptureKey(captureKey), ruleProposal(f.review.id, f.episode.id), f.review.lesson, undefined, 'ontology')!;
  const refs = captured.provenance.sourceOrigin ? captured.sourceRefs : [f.source];
  return { rawStatement: true, proposalTarget: 'ontology', judgment: f.review.lesson!, value: f.review.lesson!, summary: 'Verification discipline',
    suggestedType: 'rule', suggestedScope: captured.workspaceId ? `space:${captured.workspaceId}` : 'report', suggestedAction: 'create', risk: 'low',
    sourceRefs: refs, evidenceRefs: refs, kstarProvenance: captured.provenance, captureKey, scopePolicy: captured.scopePolicy,
    ...(captured.workspaceId ? { spaceId: captured.workspaceId } : {}), ontologyFormation: plan,
    learningProvenance: { episodeId: f.episode.id, projectionId: f.episode.projectionId!, ruleRefs: [], attribution: f.review.attribution } };
}
