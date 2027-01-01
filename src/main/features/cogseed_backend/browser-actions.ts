import { randomUUID } from 'node:crypto';
import { captureSessionAccountGuard } from '../session-account';
import { assertAssistantLifecycleAvailable } from '../assistant_lifecycle/admission';
import { cogseedBrowserManager } from './browser-manager';
import { publishDashboardChange } from './event-store';
import { readCogSeedSession, readCogSeedTask } from './task-store';
import type { CogSeedRuntimeController } from './runtime-controller';
import type { CogSeedTaskRecord } from './types';

export type BrowserAction = 'browser-view' | 'browser-take' | 'browser-return' | 'browser-reopen';

// Only the host can convert a live, scoped manual window back to a Runtime request.
export async function performBrowserAction(userId: string, task: CogSeedTaskRecord, action: BrowserAction,
  version: string, controller: Pick<CogSeedRuntimeController, 'resumeCogSeedTask'>) {
  const account = captureSessionAccountGuard(userId);
  const browser = cogseedBrowserManager;
  const view = browser.view(task);
  if (!view || view.version !== version || task.ownerId !== userId
    || (task.executionKind && task.executionKind !== 'cogseed-native')) throw new Error('browser action unavailable');
  const notifyClosed = () => publishDashboardChange(userId, {
    type: 'browser.closed', taskId: task.taskId, sessionId: task.sessionId, createdAt: new Date().toISOString(),
  });
  const invalidate = async (reason: string) => {
    await browser.closeOwned(task);
    notifyClosed();
    throw new Error(reason);
  };
  const session = await readCogSeedSession(userId, task.sessionId);
  if (!session || session.ownerId !== userId || session.lifecycleState !== 'active'
    || session.activeTaskId !== task.taskId || session.runtimeSessionId !== task.runtimeSessionId)
    return invalidate('browser session changed');
  if (task.agentId) {
    try { await assertAssistantLifecycleAvailable(userId, task.agentId); }
    catch { return invalidate('browser assistant changed'); }
  }
  if (task.conversationId) {
    const conversation = await (await import('../chats')).getConversation(userId, task.conversationId);
    if (!conversation || (conversation.space_id || null) !== (task.spaceId || null)) return invalidate('browser workspace changed');
    if (conversation.personal_bot_agent_id) {
      const binding = await (await import('../personal_bot')).getPersonalBotBinding(userId, task.conversationId);
      if (!binding?.availability.canSend || binding.agentId !== task.agentId || binding.spaceId !== (task.spaceId || null))
        return invalidate('browser permission changed');
    }
  }
  const latest = await readCogSeedTask(userId, task.taskId);
  account();
  if (!latest || latest.updatedAt !== task.updatedAt || latest.status !== task.status || latest.ownerId !== userId
    || latest.lastResumeRequestId !== task.lastResumeRequestId || latest.runtimeSessionId !== task.runtimeSessionId
    || latest.conversationId !== task.conversationId || latest.spaceId !== task.spaceId || latest.agentId !== task.agentId)
    throw new Error('browser task changed');
  if (action === 'browser-take' || action === 'browser-view') {
    browser.present(latest, version, action === 'browser-take', notifyClosed);
    return;
  }
  const reopen = action === 'browser-reopen';
  if (view.phase !== (reopen ? 'expired' : 'manual')) throw new Error('browser handoff required');
  const requestId = 'req-browser-' + randomUUID();
  const lease = reopen ? undefined : await browser.handBack(latest, version, requestId);
  let accepted = false;
  try {
    account();
    await controller.resumeCogSeedTask(userId, task.taskId, {
      requestId, browserWaitRequestId: task.lastResumeRequestId ?? task.requestId,
      isCurrent: () => { account(); return !lease || lease.current(); },
      onAccepted: () => { lease?.accept(); accepted = true; },
      continuation: (reopen
        ? 'The previous browser closed. Reopen only the original public entry page. Ask for human verification again if needed.'
        : 'The user returned control of the same browser. Read a fresh browser snapshot before acting. Verify the current page and result first.')
        + ' Continue the original task. Never repeat an unconfirmed submission or ask for credentials or codes.',
    });
  } finally {
    if (!accepted && lease) {
      // Reservation can move the durable request before launch fails. Never
      // hand a superseded page back to a user or a different request.
      const after = await readCogSeedTask(userId, task.taskId).catch(() => null);
      if (after?.status === 'waiting_user' && after.lastResumeRequestId === task.lastResumeRequestId) {
        lease.rollback();
      } else {
        await browser.closeOwned(task);
        notifyClosed();
      }
    }
  }
}
