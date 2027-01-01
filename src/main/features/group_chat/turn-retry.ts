import { t } from '../../i18n';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { conversationLayout } from '../../util/project-layout';
import { readJsonl, nowIso, safeId, writeJson } from '../../storage';
import { logErrorRef } from '../../util/log-redact';
import { fileEditLock } from '../../util/locks';
import { cogSeedRequestFingerprint } from '../cogseed_backend/request-fingerprint';
import { USER_ID, readMembers, seedReservedActors, actorSessionId } from './state';
import { enqueue, recoverPersistedUserDispatch } from './bus';
import {
  buildRetryResumeModelText,
  processHasCompletedOrStartedTool,
  failedTurnUncertain,
  unconfirmedRetry,
} from './retry_resume';
import type { GroupMessage } from './visibility';
import { mainJsonlFile } from './message-revisions';
import { createLogger } from '../../logger';

const log = createLogger('group_chat.turn-retry');

export type FailedTurnRetryMode = 'resume' | 'restart';

export interface ResolveFailedTurnRetryInput {
  userId: string;
  cid: string;
  failedMessageId: string;
  /** Short localized text rendered in the user's bubble (for example,
   * "Continue"). The model receives host-owned text below. */
  visibleText: string;
}

export interface RetryFailedTurnInput extends ResolveFailedTurnRetryInput {
  requestId: string;
}

export interface ResolvedFailedTurnRetry {
  mode: FailedTurnRetryMode;
  enqueue: Parameters<typeof enqueue>[0];
}

interface FailedTurnRetryClaim {
  schemaVersion: 1;
  requestId: string;
  fingerprint: string;
  failedMessageId: string;
  status: 'pending' | 'completed';
  mode?: FailedTurnRetryMode;
  messageId?: string;
  dispatchTurnId?: string;
  /** Request ID persisted on the canonical user message. It differs from
   * requestId only when a fresh Dashboard request repairs a crash-before-
   * dispatch attempt without creating a second message. */
  canonicalRequestId?: string;
  createdAt: string;
  updatedAt: string;
}

interface FailedTurnRetryTargetClaim {
  schemaVersion: 1;
  requestId: string;
  fingerprint: string;
  failedMessageId: string;
  mode?: FailedTurnRetryMode;
  dispatchTurnId?: string;
  canonicalRequestId?: string;
  messageId?: string;
  createdAt: string;
  updatedAt: string;
}

function failedTurnRetryClaimFile(userId: string, cid: string, requestId: string): string {
  return path.join(conversationLayout(userId, cid).groupDir, 'dashboard-retry-claims', `${requestId}.json`);
}

function failedTurnRetryTargetClaimFile(userId: string, cid: string, failedMessageId: string): string {
  return path.join(
    conversationLayout(userId, cid).groupDir,
    'dashboard-retry-target-claims',
    `${failedMessageId}.json`,
  );
}

function retryDispatchTurnId(fingerprint: string): string {
  return `turn-retry-${fingerprint.slice(0, 24)}`;
}

async function readFailedTurnRetryClaim(file: string): Promise<FailedTurnRetryClaim | null> {
  try {
    const value = JSON.parse(await fsp.readFile(file, 'utf8')) as Partial<FailedTurnRetryClaim>;
    if (value.schemaVersion !== 1
      || !safeId(value.requestId || '')
      || !/^[a-f0-9]{64}$/.test(value.fingerprint || '')
      || !safeId(value.failedMessageId || '')
      || (value.status !== 'pending' && value.status !== 'completed')
      || (value.mode !== undefined && value.mode !== 'resume' && value.mode !== 'restart')
      || (value.messageId !== undefined && !safeId(value.messageId))
      || (value.dispatchTurnId !== undefined && !safeId(value.dispatchTurnId))
      || (value.canonicalRequestId !== undefined && !safeId(value.canonicalRequestId))) {
      throw new Error('malformed Group Chat retry claim');
    }
    return value as FailedTurnRetryClaim;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readFailedTurnRetryTargetClaim(
  file: string,
): Promise<FailedTurnRetryTargetClaim | null> {
  try {
    const value = JSON.parse(await fsp.readFile(file, 'utf8')) as Partial<FailedTurnRetryTargetClaim>;
    if (value.schemaVersion !== 1
      || !safeId(value.requestId || '')
      || !/^[a-f0-9]{64}$/.test(value.fingerprint || '')
      || !safeId(value.failedMessageId || '')
      || (value.mode !== undefined && value.mode !== 'resume' && value.mode !== 'restart')
      || (value.dispatchTurnId !== undefined && !safeId(value.dispatchTurnId))
      || (value.canonicalRequestId !== undefined && !safeId(value.canonicalRequestId))
      || (value.messageId !== undefined && !safeId(value.messageId))) {
      throw new Error('malformed Group Chat retry target claim');
    }
    return value as FailedTurnRetryTargetClaim;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// A personal delivery is owned by its Run, including the original user
// input. A neighboring message is never authority to retry that delivery.
async function personalRetryRun(userId: string, cid: string, failed: GroupMessage) {
  if (!failed?.run_id) return;
  const run = await (await import('./run_store')).readRun(userId, cid, failed.run_id);
  if (!run) throw new Error(t('chat.invite_changed'));
  const snapshot = run.input_snapshot;
  if (!snapshot.collaboration_invite && !(snapshot.personal_bot_owner_id && snapshot.direct_delivery)) return;
  const actor = run.actors.find(a => a.agent_id === failed.from);
  if (!snapshot.direct_delivery || !actor || !snapshot.mention_agent_ids.includes(failed.from)
    || failed.deleted_by_user || failed.dispatch || !failed.failure_kind && !failed.failure_code
    || failed.turn_id && !actor.dispatched.includes(failed.turn_id)) throw new Error(t('chat.invite_changed'));
  return run;
}

/** Resolve one failed-bubble retry without mutating conversation state. The
 * main process owns this decision so the renderer cannot guess from localized
 * text or stale DOM. */
export async function resolveFailedTurnRetry(
  input: ResolveFailedTurnRetryInput,
): Promise<{ ok: true; value: ResolvedFailedTurnRetry } | { ok: false; error: string }> {
  const { userId, cid, failedMessageId } = input;
  const visibleText = String(input.visibleText || '').trim();
  if (!safeId(cid) || !safeId(failedMessageId)) return { ok: false, error: 'invalid retry target' };
  if (!visibleText) return { ok: false, error: 'empty retry message' };

  const rows = await readJsonl<GroupMessage>(mainJsonlFile(userId, cid), 100_000);
  const failedIndex = rows.findIndex((row) => row.id === failedMessageId && !row.deleted_at);
  if (failedIndex < 0) return { ok: false, error: 'failed message not found' };
  const failed = rows[failedIndex];
  if (await failedTurnUncertain(userId, cid, rows, failedIndex)) return unconfirmedRetry();
  if (!failed.from || failed.from === USER_ID || failed.dispatch) {
    return { ok: false, error: 'retry target is not an assistant reply' };
  }
  if (!failed.failure_kind && !failed.failure_code) {
    return { ok: false, error: 'retry target is not a failed assistant reply' };
  }

  try {
    if (await personalRetryRun(userId, cid, failed)) return { ok: false, error: t('chat.invite_changed') };
  } catch { return { ok: false, error: t('chat.invite_changed') }; }

  let sourceIndex = failedIndex - 1;
  while (sourceIndex >= 0) {
    const row = rows[sourceIndex];
    if (!row.deleted_at && !row.dispatch && row.from === USER_ID && String(row.text || '').trim()) break;
    sourceIndex -= 1;
  }
  if (sourceIndex < 0) return { ok: false, error: 'retry source message not found' };
  const source = rows[sourceIndex];

  await seedReservedActors(userId, cid);
  const members = await readMembers(userId, cid);
  const actor = members.actors.find((item) => item.id === failed.from);
  if (!actor || actor.kind === 'user' || actor.kind === 'worker') {
    return { ok: false, error: 'retry actor is unavailable' };
  }
  if (actor.kind === 'agent') {
    try {
      const agents = await import('../agents');
      const { isAgentEnabled } = await import('../component_enabled');
      if (!isAgentEnabled(userId, actor.id)
        || !await agents.getAgentForChatDispatch(userId, actor.id)) {
        return { ok: false, error: 'retry actor is unavailable' };
      }
    } catch (err) {
      log.warn('retry actor lookup failed', { cid, error: logErrorRef(err) });
      return { ok: false, error: 'retry actor is unavailable' };
    }
  }

  let context: {
    activeTurn?: { id: number };
    completedTurns?: Array<{ id: number }>;
    executionPlan?: { updatedTurnId: number; objectiveTurnId: number };
    completedWork?: Array<{ turnId: number }>;
    resources?: Array<{ sourceTurnId?: number }>;
  } | null = null;
  try {
    const { getSession } = await import('../../model/core-agent/session-store');
    context = (await getSession(actorSessionId(cid, actor))).getSerializedContextState();
  } catch (err) {
    log.warn('retry context inspection failed', { error: logErrorRef(err) });
  }

  const activeTurnId = context?.activeTurn?.id;
  const latestCompletedTurnId = context?.completedTurns?.length
    ? context.completedTurns[context.completedTurns.length - 1]?.id
    : undefined;
  const attemptTurnId = activeTurnId || latestCompletedTurnId;
  const planBelongsToAttempt = !!context?.executionPlan && !!attemptTurnId
    && (
      context.executionPlan.updatedTurnId === attemptTurnId
      || context.executionPlan.objectiveTurnId === attemptTurnId
      || !!activeTurnId
    );
  const completedWorkBelongsToAttempt = !!attemptTurnId
    && (context?.completedWork || []).some((entry) => entry.turnId === attemptTurnId);
  const resourceBelongsToAttempt = !!attemptTurnId
    && (context?.resources || []).some((resource) => resource.sourceTurnId === attemptTurnId);
  const attemptRows = rows.slice(sourceIndex + 1, failedIndex + 1);
  // Actor sessions only expose their latest active/completed turn. If the
  // user or this actor has produced a newer visible turn after the selected
  // failure, that latest session state cannot be proven to belong to the old
  // bubble. Restart the old authoritative request instead of attaching it to
  // unrelated newer work.
  const newerAttemptExists = rows.slice(failedIndex + 1).some((row) =>
    !row.deleted_at
    && !row.dispatch
    && (row.from === USER_ID || row.from === failed.from),
  );
  const hasProduced = attemptRows.some((row) => Array.isArray(row.produced) && row.produced.length > 0);
  const hasToolState = attemptRows.some(processHasCompletedOrStartedTool);
  const hasDurableState = !!activeTurnId
    || planBelongsToAttempt
    || completedWorkBelongsToAttempt
    || resourceBelongsToAttempt
    || hasProduced
    || hasToolState;
  // Configuration/dependency failures normally happen before the runner
  // starts. A stale plan from an older turn must not turn those into a false
  // resume; concrete state from this attempt still wins if it exists.
  const failedBeforeExecution = /^(?:config|dependency)$/.test(String(failed.failure_kind || ''))
    && !activeTurnId && !hasProduced && !hasToolState;
  const mode: FailedTurnRetryMode = hasDurableState && !failedBeforeExecution && !newerAttemptExists
    ? 'resume'
    : 'restart';
  const originalModelText = String(source.model_text || source.text || '');

  return {
    ok: true,
    value: {
      mode,
      enqueue: {
        uid: userId,
        cid,
        fromActorId: USER_ID,
        text: visibleText,
        model_text: mode === 'resume'
          ? buildRetryResumeModelText({
              originalRequest: originalModelText,
              uncertainToolState: hasToolState,
              failureCode: failed.failure_code,
            })
          : originalModelText,
        forceTo: [actor.id],
        userRoute: { agentId: actor.id, origin: 'failed_turn_retry' },
        ...(mode === 'resume' ? { resumeActiveTurn: true } : {}),
        ...(source.use_selections?.length ? { use_selections: source.use_selections.slice() } : {}),
        ...(mode === 'restart' && source.attachments?.length ? { attachments: source.attachments.slice() } : {}),
        ...(mode === 'restart' && source.references?.length ? { references: source.references.slice() } : {}),
      },
    },
  };
}

export async function retryFailedTurn(
  input: RetryFailedTurnInput,
): Promise<{ ok: boolean; mode?: FailedTurnRetryMode; msg?: GroupMessage; error?: string }> {
  const requestId = String(input.requestId || '').trim();
  if (!safeId(requestId)) return { ok: false, error: 'invalid retry request id' };
  if (!safeId(input.cid) || !safeId(input.failedMessageId)) {
    return { ok: false, error: 'invalid retry target' };
  }
  const fingerprint = cogSeedRequestFingerprint('retry', {
    cid: input.cid,
    failedMessageId: input.failedMessageId,
    visibleText: String(input.visibleText || '').trim(),
  });
  const claimFile = failedTurnRetryClaimFile(input.userId, input.cid, requestId);
  const targetClaimFile = failedTurnRetryTargetClaimFile(
    input.userId,
    input.cid,
    input.failedMessageId,
  );
  try {
    return await fileEditLock(claimFile).runExclusive(async () => {
      const existing = await readFailedTurnRetryClaim(claimFile);
      if (existing
        && (existing.requestId !== requestId || existing.failedMessageId !== input.failedMessageId)) {
        throw new Error('retry request claim does not match its storage key');
      }
      if (existing && existing.fingerprint !== fingerprint) {
        return { ok: false, error: 'retry request ID payload conflict' };
      }
      return fileEditLock(targetClaimFile).runExclusive(async () => {
        let targetClaim = await readFailedTurnRetryTargetClaim(targetClaimFile);
        if (targetClaim && targetClaim.failedMessageId !== input.failedMessageId) {
          throw new Error('retry target claim does not match its storage key');
        }
        const rows = await readJsonl<GroupMessage>(mainJsonlFile(input.userId, input.cid), 100_000);
        const blocked = () => failedTurnUncertain(input.userId, input.cid, rows,
          rows.findIndex(row => row.id === input.failedMessageId && !row.deleted_at));
        if (await blocked()) return unconfirmedRetry();
        if (targetClaim && targetClaim.fingerprint !== fingerprint) {
          return { ok: false, error: 'retry target already claimed' };
        }

        const failed = rows.find(row => row.id === input.failedMessageId && !row.deleted_at);
        const personal = await personalRetryRun(input.userId, input.cid, failed);
        if (personal) {
          if (!input.visibleText?.trim()) return { ok: false, error: 'empty retry message' };
          const canonical = targetClaim?.canonicalRequestId ?? requestId;
          const timestamp = nowIso();
          if (!targetClaim) {
            if (failed.turn_id && personal.actors.find(a => a.agent_id === failed.from)?.dispatched.at(-1) !== failed.turn_id) {
              return { ok: false, error: t('chat.invite_changed') };
            }
            targetClaim = { schemaVersion: 1, fingerprint, failedMessageId: failed.id, requestId,
              canonicalRequestId: canonical, mode: 'restart', createdAt: timestamp, updatedAt: timestamp };
            await writeJson(targetClaimFile, targetClaim);
          }
          const result = await (await import('./run-retry')).retryRun({
            userId: input.userId, cid: input.cid, runId: personal.run_id, agentIds: [failed.from], requestId: canonical,
          });
          if (!result.ok || !result.msg) return { ok: false, error: t('chat.invite_changed') };
          await writeJson(claimFile, {
            schemaVersion: 1, fingerprint, failedMessageId: failed.id, requestId, status: 'completed',
            mode: 'restart', messageId: result.msg.id, canonicalRequestId: canonical,
            createdAt: existing?.createdAt ?? timestamp, updatedAt: nowIso(),
          } satisfies FailedTurnRetryClaim);
          return { ok: true, mode: 'restart' as const, msg: result.msg };
        }

        const existingCanonicalRequestId = existing?.canonicalRequestId || requestId;
        const targetCanonicalRequestId = targetClaim?.canonicalRequestId
          || targetClaim?.requestId;
        const ownMessageId = existing?.messageId
          || (targetClaim?.requestId === requestId ? targetClaim.messageId : undefined);
        const ownCanonicalRequestId = existing
          ? existingCanonicalRequestId
          : targetClaim?.requestId === requestId
            ? targetCanonicalRequestId
            : requestId;
        const msg = ownMessageId
          ? rows.find((row) => (
              row.id === ownMessageId
              && row.action_request_id === ownCanonicalRequestId
            ))
          : rows.find((row) => row.action_request_id === ownCanonicalRequestId);
        if (msg) {
          const mode = existing?.mode || targetClaim?.mode;
          const dispatchTurnId = existing?.dispatchTurnId || targetClaim?.dispatchTurnId;
          const canonicalRequestId = msg.action_request_id;
          if (!canonicalRequestId || !safeId(canonicalRequestId)) {
            throw new Error('persisted retry message has invalid request identity');
          }
          const timestamp = nowIso();
          if (!targetClaim) {
            targetClaim = {
              schemaVersion: 1,
              requestId,
              fingerprint,
              failedMessageId: input.failedMessageId,
              ...(mode ? { mode } : {}),
              ...(dispatchTurnId ? { dispatchTurnId } : {}),
              canonicalRequestId,
              messageId: msg.id,
              createdAt: timestamp,
              updatedAt: timestamp,
            };
            await writeJson(targetClaimFile, targetClaim);
          } else if (targetClaim.requestId === requestId
            && (targetClaim.canonicalRequestId !== canonicalRequestId
              || targetClaim.messageId !== msg.id)) {
            targetClaim = {
              ...targetClaim,
              canonicalRequestId,
              messageId: msg.id,
              updatedAt: timestamp,
            };
            await writeJson(targetClaimFile, targetClaim);
          }
          if (dispatchTurnId) {
            if (msg.to.length !== 1 || msg.to[0] === USER_ID) {
              throw new Error('persisted retry message has no executable recipient');
            }
            await recoverPersistedUserDispatch({
              uid: input.userId,
              cid: input.cid,
              messageId: msg.id,
              actionRequestId: canonicalRequestId,
              recipientId: msg.to[0],
              turnId: dispatchTurnId,
              ...(mode === 'resume' ? { resumeActiveTurn: true } : {}),
            });
          }
          const completed: FailedTurnRetryClaim = {
            schemaVersion: 1,
            requestId,
            fingerprint,
            failedMessageId: input.failedMessageId,
            status: 'completed',
            ...(mode ? { mode } : {}),
            messageId: msg.id,
            ...(dispatchTurnId ? { dispatchTurnId } : {}),
            ...(canonicalRequestId !== requestId ? { canonicalRequestId } : {}),
            createdAt: existing?.createdAt || timestamp,
            updatedAt: timestamp,
          };
          await writeJson(claimFile, completed);
          return { ok: true, mode, msg };
        }
        if (existing?.status === 'completed') {
          throw new Error('completed retry message is missing');
        }

        const claimResult = await resolveRetryClaim({
          targetClaim, requestId, targetCanonicalRequestId, rows, input, fingerprint, targetClaimFile,
          claimFile
        });
        if ('ok' in claimResult) return claimResult;
        targetClaim = claimResult.targetClaim;

        const resolved = await resolveFailedTurnRetry(input);
        if (!resolved.ok) return resolved;
        const claimedMode = existing?.mode || targetClaim?.mode;
        if (claimedMode && claimedMode !== resolved.value.mode) {
          return { ok: false, error: 'retry target state changed before dispatch' };
        }
        const timestamp = nowIso();
        const dispatchTurnId = existing?.dispatchTurnId
          || targetClaim?.dispatchTurnId
          || retryDispatchTurnId(fingerprint);
        if (!targetClaim) {
          targetClaim = {
            schemaVersion: 1,
            requestId,
            fingerprint,
            failedMessageId: input.failedMessageId,
            mode: resolved.value.mode,
            dispatchTurnId,
            canonicalRequestId: requestId,
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          await writeJson(targetClaimFile, targetClaim);
        } else if (!targetClaim.dispatchTurnId) {
          targetClaim = {
            ...targetClaim,
            mode: targetClaim.mode || resolved.value.mode,
            dispatchTurnId,
            canonicalRequestId: targetClaim.canonicalRequestId || requestId,
            updatedAt: timestamp,
          };
          await writeJson(targetClaimFile, targetClaim);
        }
        const pending: FailedTurnRetryClaim = {
          schemaVersion: 1,
          requestId,
          fingerprint,
          failedMessageId: input.failedMessageId,
          status: 'pending',
          mode: resolved.value.mode,
          dispatchTurnId,
          canonicalRequestId: requestId,
          createdAt: existing?.createdAt || timestamp,
          updatedAt: timestamp,
        };
        await writeJson(claimFile, pending);
        if (await blocked()) return unconfirmedRetry();
        const enqueued = await enqueue({
          ...resolved.value.enqueue,
          actionRequestId: requestId,
          dispatchTurnId,
        });
        if (!targetClaim) throw new Error('retry target claim disappeared before completion');
        targetClaim = {
          ...targetClaim,
          canonicalRequestId: requestId,
          messageId: enqueued.id,
          updatedAt: nowIso(),
        };
        await writeJson(targetClaimFile, targetClaim);
        await writeJson(claimFile, {
          ...pending,
          status: 'completed',
          messageId: enqueued.id,
          updatedAt: nowIso(),
        } satisfies FailedTurnRetryClaim);
        return { ok: true, mode: resolved.value.mode, msg: enqueued };
      });
    });
  } catch (err) {
    log.error('failed-turn retry failed', { error: logErrorRef(err) });
    return { ok: false, error: t('chat.retry_failed') };
  }
}

async function resolveRetryClaim({
  targetClaim, requestId, targetCanonicalRequestId, rows, input, fingerprint, targetClaimFile,
  claimFile
}: {
  targetClaim: FailedTurnRetryTargetClaim;
  requestId: string;
  targetCanonicalRequestId: string;
  rows: GroupMessage[];
  input: RetryFailedTurnInput;
  fingerprint: string;
  targetClaimFile: string;
  claimFile: string;
}): Promise<{ targetClaim: FailedTurnRetryTargetClaim | null } | Awaited<ReturnType<typeof retryFailedTurn>>> {
  if (targetClaim && targetClaim.requestId !== requestId) {
    const canonicalRequestId = targetCanonicalRequestId;
    const dispatchTurnId = targetClaim.dispatchTurnId;
    const mode = targetClaim.mode;
    if (!canonicalRequestId || !dispatchTurnId || !mode) {
      return { ok: false, error: 'retry target already claimed' };
    }
    const canonicalMsg = targetClaim.messageId
      ? rows.find((row) => (
          row.id === targetClaim.messageId
          && row.action_request_id === canonicalRequestId
        ))
      : rows.find((row) => row.action_request_id === canonicalRequestId);
    if (!canonicalMsg) {
      // No canonical message means the previous owner stopped before
      // enqueue persisted anything. Since this target lock is now ours,
      // that owner cannot still cross the persistence boundary. Transfer
      // the claim and let this request perform the one canonical enqueue.
      // A recorded messageId without a matching row is data loss, not a
      // safe pre-message crash, and must fail closed.
      if (targetClaim.messageId) throw new Error('completed retry message is missing');
      const priorClaim = await readFailedTurnRetryClaim(
        failedTurnRetryClaimFile(input.userId, input.cid, targetClaim.requestId),
      );
      if (priorClaim && (
        priorClaim.requestId !== targetClaim.requestId
        || priorClaim.failedMessageId !== input.failedMessageId
        || priorClaim.fingerprint !== fingerprint
        || priorClaim.status === 'completed'
        || (priorClaim.mode && priorClaim.mode !== mode)
        || (priorClaim.dispatchTurnId && priorClaim.dispatchTurnId !== dispatchTurnId)
      )) {
        throw new Error('retry target claim conflicts with its request claim');
      }
      targetClaim = {
        ...targetClaim,
        requestId,
        canonicalRequestId: requestId,
        messageId: undefined,
        updatedAt: nowIso(),
      };
      await writeJson(targetClaimFile, targetClaim);
    } else {
      if (canonicalMsg.to.length !== 1 || canonicalMsg.to[0] === USER_ID) {
        throw new Error('persisted retry message has no executable recipient');
      }
      const recovery = await recoverPersistedUserDispatch({
        uid: input.userId,
        cid: input.cid,
        messageId: canonicalMsg.id,
        actionRequestId: canonicalRequestId,
        recipientId: canonicalMsg.to[0],
        turnId: dispatchTurnId,
        ...(mode === 'resume' ? { resumeActiveTurn: true } : {}),
      });
      if (recovery.disposition !== 'redispatched') {
        return { ok: false, error: 'retry target already claimed' };
      }
      const timestamp = nowIso();
      const completed: FailedTurnRetryClaim = {
        schemaVersion: 1,
        requestId,
        fingerprint,
        failedMessageId: input.failedMessageId,
        status: 'completed',
        mode,
        messageId: canonicalMsg.id,
        dispatchTurnId,
        canonicalRequestId,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      await writeJson(claimFile, completed);
      targetClaim = {
        ...targetClaim,
        requestId,
        canonicalRequestId,
        messageId: canonicalMsg.id,
        updatedAt: timestamp,
      };
      await writeJson(targetClaimFile, targetClaim);
      return { ok: true, mode, msg: canonicalMsg };
    }
  }
  return { targetClaim };
}
