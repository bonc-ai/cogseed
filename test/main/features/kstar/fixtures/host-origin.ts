/** Minimal durable host/KSTAR bridge; no candidate, model or grant authority. */
export const USER = 'host-origin-fixture';
export const AT = '2026-11-12T00:00:00.000Z';

export async function hostOriginFixture(requestId = 'req-host-one') {
  const tasks = await import('../../../../../src/main/features/cogseed_backend/task-store');
  const kstar = await import('../../../../../src/main/features/kstar/requirement-store');
  const recall = await import('../../../../../src/main/features/cognition/store');
  const storage = await import('../../../../../src/main/storage');
  const { conversationLayout } = await import('../../../../../src/main/util/project-layout');
  const conversationId = 'gconv-host-origin';
  const messageId = 'msg-host-source';
  const layout = conversationLayout(USER, conversationId, null);
  const conversation = { ownerId: USER, conversation_id: conversationId, title: 'Synthetic source', kind: 'normal',
    agent_id: '', skill_id: '', session_id: `gconv-${conversationId}`, created_at: AT, updated_at: AT };
  const message = { id: messageId, ts: AT, from: 'user', to: ['commander'], text: 'Verify a synthetic report.' };
  await storage.writeJson(layout.metaFile, conversation);
  await storage.writeJson(layout.indexFile, [conversation]);
  await storage.appendJsonlAtomic(layout.messageFile, message);
  let kt = kstar.createKstarTaskRecord(USER, { conversationId, title: 'Source task' });
  let requirement = kstar.createKstarRequirementRecord(USER, { taskId: kt.id, conversationId,
    userMessageIds: [messageId], title: 'Source requirement', goalText: message.text });
  requirement = { ...requirement, projectionId: 'proj-host', projectionIds: ['proj-host'] };
  kt = { ...kt, requirementIds: [requirement.id], currentRequirementId: requirement.id };
  await kstar.replaceKstarTask(USER, kt);
  await kstar.replaceKstarRequirement(USER, requirement);
  const projection = { schemaVersion: 2, ownerId: USER, id: 'proj-host', taskRunId: kt.id, conversationId,
    purpose: 'report', authorization: 'not_required', assetIds: [], sourceRefs: [], omittedRefs: [], status: 'confirmed', createdAt: AT };
  await recall.writeRecallJsonRecord(USER, 'projections', projection.id, projection);
  const { task: stale } = await tasks.createCogSeedTask(USER, { requestId, conversationId, task: 'Verify synthetic report.', executionRoute: 'joint-v1' });
  const task = await tasks.updateCogSeedTask(USER, stale.taskId, row => ({ ...row,
    kstarTaskId: kt.id, kstarRequirementId: requirement.id, kstarProjectionId: projection.id }));
  await kstar.replaceKstarTask(USER, { ...kt, cogseedTaskId: task.taskId });
  return { tasks, kstar, recall, storage, layout, conversation, message, kt, requirement, projection, task, stale };
}
