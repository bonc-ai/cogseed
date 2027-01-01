import type { RunRecord } from './run_store';
import * as path from 'node:path';
import { conversationLayout } from '../../util/project-layout';
import { readJson, readJsonl, nowIso, safeId, writeJson } from '../../storage';
import { t } from '../../i18n';
import { logErrorRef } from '../../util/log-redact';
import { fileEditLock } from '../../util/locks';
import { cogSeedRequestFingerprint } from '../cogseed_backend/request-fingerprint';
import { USER_ID } from './state';
import { enqueue, recoverPersistedUserDispatch } from './bus';
import { readCollaborationSnapshot } from './collaboration';
import { unconfirmedRetry } from './retry_resume';
import { collaborationDisplayText } from './personal-collaboration-intent';
import type { GroupMessage } from './visibility';
import { mainJsonlFile } from './message-revisions';
import { createLogger } from '../../logger';

const log = createLogger('group_chat.run-retry');

// ── Abort + drop ─────────────────────────────────────────────────────────

interface RunRetryClaim {
  version: 1;
  request_id: string;
  fingerprint: string;
  run_id: string;
  requested_agent_ids: string[];
  agent_ids: string[];
  status: 'pending' | 'completed';
  canonical_request_id: string;
  message_id?: string;
  updated_at: string;
}

function normalizeRunRetryClaim(raw: unknown): RunRetryClaim | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Partial<RunRetryClaim>;
  if (
    row.version !== 1
    || !safeId(row.request_id)
    || typeof row.fingerprint !== 'string'
    || !row.fingerprint
    || !safeId(row.run_id)
    || !Array.isArray(row.requested_agent_ids)
    || row.requested_agent_ids.some((id) => !safeId(id))
    || !Array.isArray(row.agent_ids)
    || row.agent_ids.some((id) => !safeId(id))
    || (row.status !== 'pending' && row.status !== 'completed')
    || !safeId(row.canonical_request_id)
    || (row.message_id !== undefined && !safeId(row.message_id))
  ) return null;
  return {
    version: 1,
    request_id: row.request_id,
    fingerprint: row.fingerprint,
    run_id: row.run_id,
    requested_agent_ids: Array.from(new Set(row.requested_agent_ids)),
    agent_ids: Array.from(new Set(row.agent_ids)),
    status: row.status,
    canonical_request_id: row.canonical_request_id,
    ...(row.message_id ? { message_id: row.message_id } : {}),
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : '',
  };
}

interface RunRetryOperation {
  version: 1;
  generation: number;
  operation_id: string;
  fingerprint: string;
  run_id: string;
  requested_agent_ids: string[];
  retry_agent_ids: string[];
  recipient_ids: string[];
  dispatch_turn_ids: Record<string, string>;
  state: 'preparing' | 'message_persisted' | 'accepted';
  canonical_request_id: string;
  request_aliases: string[];
  message_id: string;
  updated_at: string;
}

function normalizeRunRetryOperation(raw: unknown): RunRetryOperation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Partial<RunRetryOperation>;
  const idList = (value: unknown): string[] | null => {
    if (!Array.isArray(value) || value.some((id) => !safeId(id))) return null;
    const ids = Array.from(new Set(value as string[]));
    return ids.length === value.length ? ids : null;
  };
  const requestedAgentIds = idList(row.requested_agent_ids);
  const retryAgentIds = idList(row.retry_agent_ids);
  const recipientIds = idList(row.recipient_ids);
  const requestAliases = idList(row.request_aliases);
  if (!requestedAgentIds?.length || !retryAgentIds?.length || !recipientIds?.length || !requestAliases?.length) {
    return null;
  }
  if (!row.dispatch_turn_ids
    || typeof row.dispatch_turn_ids !== 'object'
    || Array.isArray(row.dispatch_turn_ids)
    || Object.entries(row.dispatch_turn_ids).some(([recipientId, turnId]) => (
      !safeId(recipientId) || !safeId(turnId)
    ))
    || recipientIds.some((id) => !row.dispatch_turn_ids?.[id])
    || Object.keys(row.dispatch_turn_ids).some((id) => !recipientIds.includes(id))) {
    return null;
  }
  if (
    row.version !== 1
    || !Number.isSafeInteger(row.generation)
    || Number(row.generation) < 1
    || !safeId(row.operation_id)
    || typeof row.fingerprint !== 'string'
    || !row.fingerprint
    || !safeId(row.run_id)
    || !safeId(row.canonical_request_id)
    || !safeId(row.message_id)
    || (row.state !== 'preparing'
      && row.state !== 'message_persisted'
      && row.state !== 'accepted')
  ) return null;
  return {
    version: 1,
    generation: Number(row.generation),
    operation_id: row.operation_id,
    fingerprint: row.fingerprint,
    run_id: row.run_id,
    requested_agent_ids: requestedAgentIds,
    retry_agent_ids: retryAgentIds,
    recipient_ids: recipientIds,
    dispatch_turn_ids: { ...row.dispatch_turn_ids },
    state: row.state,
    canonical_request_id: row.canonical_request_id,
    request_aliases: requestAliases,
    message_id: row.message_id,
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : '',
  };
}

export function runRetryDispatchTurnId(fingerprint: string, recipientId: string): string {
  const recipientFingerprint = cogSeedRequestFingerprint('retry', {
    fingerprint,
    recipient_id: recipientId,
  });
  return `turn-run-retry-${recipientFingerprint.slice(0, 24)}`;
}

function runRetryOperationId(fingerprint: string, generation: number): string {
  return `retryop-${fingerprint.slice(0, 24)}-${generation}`;
}

function runRetryMessageId(fingerprint: string): string {
  const messageFingerprint = cogSeedRequestFingerprint('retry', {
    operation_id: fingerprint,
  });
  return `msg-run-retry-${messageFingerprint.slice(0, 24)}`;
}

function runRetryClaimFile(userId: string, cid: string, requestId: string): string {
  return path.join(
    conversationLayout(userId, cid).groupDir,
    'dashboard-retry-claims',
    `run-${requestId}.json`,
  );
}

function runRetryOperationFile(userId: string, cid: string, fingerprint: string): string {
  return path.join(
    conversationLayout(userId, cid).groupDir,
    'dashboard-retry-claims',
    `run-target-${fingerprint}.json`,
  );
}

async function readPersistedRunRetryMessage(
  userId: string,
  cid: string,
  operation: RunRetryOperation,
): Promise<GroupMessage | undefined> {
  const rows = await readJsonl<GroupMessage>(mainJsonlFile(userId, cid), 100_000);
  return rows.find((row) => (
    row.id === operation.message_id
    && row.from === USER_ID
    && row.action_request_id === operation.canonical_request_id
    && row.run_id === operation.run_id
  ));
}

function runRetryAlias(
  requestId: string,
  requestedAgentIds: string[],
  operation: RunRetryOperation,
  status: RunRetryClaim['status'],
): RunRetryClaim {
  return {
    version: 1,
    request_id: requestId,
    fingerprint: operation.fingerprint,
    run_id: operation.run_id,
    requested_agent_ids: requestedAgentIds.slice().sort(),
    agent_ids: operation.retry_agent_ids,
    status,
    canonical_request_id: operation.canonical_request_id,
    ...(status === 'completed' ? { message_id: operation.message_id } : {}),
    updated_at: nowIso(),
  };
}

export async function retryRun(input: {
  userId: string;
  cid: string;
  runId: string;
  agentIds: string[];
  requestId: string;
}): Promise<{ ok: boolean; retry_agent_ids?: string[]; msg?: GroupMessage; error?: string }> {
  if (!safeId(input.cid) || !safeId(input.runId) || !safeId(input.requestId) || !Array.isArray(input.agentIds)) {
    return { ok: false, error: 'invalid run retry request' };
  }
  const requested = Array.from(new Set(input.agentIds.filter((id) => safeId(id))));
  if (!requested.length || requested.length !== input.agentIds.length) {
    return { ok: false, error: 'invalid retry actors' };
  }
  const requestedPayloadIds = requested.slice().sort();
  const claimFile = runRetryClaimFile(input.userId, input.cid, input.requestId);
  const replayClaim = normalizeRunRetryClaim(await readJson<unknown>(claimFile));
  if (replayClaim) {
    if (replayClaim.request_id !== input.requestId
      || replayClaim.run_id !== input.runId
      || JSON.stringify(replayClaim.requested_agent_ids) !== JSON.stringify(requestedPayloadIds)) {
      return { ok: false, error: 'retry request ID payload conflict' };
    }
    if (replayClaim.status === 'completed') {
      const rows = await readJsonl<GroupMessage>(mainJsonlFile(input.userId, input.cid), 100_000);
      const msg = rows.find((row) => (
        row.id === replayClaim.message_id
        && row.action_request_id === replayClaim.canonical_request_id
        && row.run_id === replayClaim.run_id
      ));
      if (!msg) return { ok: false, error: 'accepted retry message is missing' };
      return { ok: true, retry_agent_ids: replayClaim.agent_ids, msg };
    }
  }
  const runStore = await import('./run_store');
  const initialRun = await runStore.readRun(input.userId, input.cid, input.runId);
  if (!initialRun || initialRun.cid !== input.cid) return { ok: false, error: 'run not found' };
  if (runStore.hasRunExecutionUncertainty(initialRun)) return unconfirmedRetry();
  const requestedSet = new Set(requested);
  const targetActorIds = initialRun.actors
    .filter((actor) => requestedSet.has(actor.agent_id) && actor.terminal !== 'done')
    .map((actor) => actor.agent_id)
    .sort();
  if (!targetActorIds.length) return { ok: false, error: 'no retryable actors' };
  const fingerprint = cogSeedRequestFingerprint('retry', {
    cid: input.cid,
    run_id: input.runId,
    agent_ids: targetActorIds,
  });
  const operationFile = runRetryOperationFile(input.userId, input.cid, fingerprint);
  try {
    return await fileEditLock(claimFile).runExclusive(async () => {
      const claim = normalizeRunRetryClaim(await readJson<unknown>(claimFile));
      if (claim && (
        claim.request_id !== input.requestId
        || claim.fingerprint !== fingerprint
        || claim.run_id !== input.runId
        || JSON.stringify(claim.requested_agent_ids) !== JSON.stringify(requestedPayloadIds)
      )) {
        return { ok: false, error: 'retry request ID payload conflict' };
      }
      return fileEditLock(operationFile).runExclusive(async () => {
        const {
          decideRunActorRetryScope,
          finalizeRun,
          prepareRunRetry,
          readRun,
          recordRunActorTerminal,
        } = runStore;
        let operation = normalizeRunRetryOperation(await readJson<unknown>(operationFile));
        let run = await readRun(input.userId, input.cid, input.runId);
        if (!run || run.cid !== input.cid) return { ok: false, error: 'run not found' };

        if (runStore.hasRunExecutionUncertainty(run)) return unconfirmedRetry();
        if (run.input_snapshot.collaboration_invite) {
          const { readInviteDeliveryEvidence } = await import('./submit-claims');
          if (!(await readInviteDeliveryEvidence(input.userId, run))?.confirmed) {
            return { ok: false, error: t('chat.invite_changed') };
          }
        }
        const agentsFeat = await import('../agents');
        let nextGeneration = 1;
        if (operation) {
          if (operation.fingerprint !== fingerprint
            || operation.run_id !== input.runId
            || JSON.stringify(operation.requested_agent_ids) !== JSON.stringify(targetActorIds)) {
            return { ok: false, error: 'retry target claim conflict' };
          }
          if (operation.state === 'accepted') {
            const operationStillActive = operation.retry_agent_ids.every((agentId) => {
              const actor = run!.actors.find((candidate) => candidate.agent_id === agentId);
              return actor?.terminal === 'pending'
                && actor.retry_operation_id === operation!.operation_id;
            });
            if (!operationStillActive) {
              nextGeneration = operation.generation + 1;
              operation = null;
            }
          }
        }
        const resolved = await resolveRunRetryOperation({
          operation, decideRunActorRetryScope, run, targetActorIds, input, recordRunActorTerminal, finalizeRun,
          agentsFeat, fingerprint, nextGeneration, operationFile
        });
        if ('ok' in resolved) return resolved;
        operation = resolved.operation;

        if (!claim) {
          await writeJson(
            claimFile,
            runRetryAlias(input.requestId, requestedPayloadIds, operation, 'pending'),
          );
        }

        let persisted = await readPersistedRunRetryMessage(input.userId, input.cid, operation);
        if (operation.state === 'accepted') {
          if (!persisted) throw new Error('accepted retry message is missing');
          await writeJson(
            claimFile,
            runRetryAlias(input.requestId, requestedPayloadIds, operation, 'completed'),
          );
          return { ok: true, retry_agent_ids: operation.retry_agent_ids, msg: persisted };
        }
        if (persisted) {
          operation = { ...operation, state: 'message_persisted', updated_at: nowIso() };
          await writeJson(operationFile, operation);
          for (const recipientId of operation.recipient_ids) {
            if (recipientId === USER_ID || !persisted.to.includes(recipientId)) continue;
            await recoverPersistedUserDispatch({
              uid: input.userId,
              cid: input.cid,
              messageId: persisted.id,
              actionRequestId: operation.canonical_request_id,
              recipientId,
              turnId: operation.dispatch_turn_ids[recipientId],
            });
          }
          operation = { ...operation, state: 'accepted', updated_at: nowIso() };
          await writeJson(operationFile, operation);
          await writeJson(
            claimFile,
            runRetryAlias(input.requestId, requestedPayloadIds, operation, 'completed'),
          );
          return { ok: true, retry_agent_ids: operation.retry_agent_ids, msg: persisted };
        }

        const personalAccess = run.input_snapshot.personal_bot_owner_id && run.input_snapshot.direct_delivery
          ? await (await import('../personal_bot_collaboration')).capturePersonalBotCollaborationAccess(
            input.userId, input.cid, run, operation.retry_agent_ids) : undefined;
        const current = personalAccess ? () => { personalAccess(); return true; } : undefined;
        if (run.input_snapshot.direct_delivery && !personalAccess) {
          await (await import('./message-routing')).assertDirectRecipients(input.userId, input.cid, run, operation.retry_agent_ids);
        }
        const prepared = await prepareRunRetry(
          input.userId,
          input.cid,
          input.runId,
          operation.retry_agent_ids,
          operation.operation_id, undefined, current, { requireKnownOutcome: true },
        );
        if (!prepared?.retry_agent_ids.length) {
          run = await readRun(input.userId, input.cid, input.runId);
          if (runStore.hasRunExecutionUncertainty(run)) return unconfirmedRetry();
          if (!operation.retry_agent_ids.every((agentId) => {
            const actor = run?.actors.find((candidate) => candidate.agent_id === agentId);
            return actor?.terminal === 'pending'
              && actor.retry_operation_id === operation!.operation_id;
          })) {
            return { ok: false, error: 'no retryable actors' };
          }
        } else {
          run = prepared.run;
        }
        if (!run) return { ok: false, error: 'run not found' };
        const snapshot = run.input_snapshot;
        const knownIds = [...snapshot.member_agent_ids, ...operation.retry_agent_ids, snapshot.personal_bot_owner_id ?? ''];
        const retryNames = await Promise.all(operation.retry_agent_ids.map(async agentId => {
          const name = (await agentsFeat.getAgentForChatDispatch(input.userId, agentId))?.name;
          return collaborationDisplayText(name, knownIds) || t('chat.invite_unnamed');
        }));
        const retryModelText = [
          `<collaboration-run-retry run_id="${input.runId}">`,
          `Retry only these unfinished agent ids: ${operation.retry_agent_ids.join(', ')}`,
          'Do not dispatch or repeat work from members that already contributed.',
          ...(snapshot.direct_delivery ? [
            'Deliver your own result directly to the user in this conversation.',
          ] : snapshot.personal_bot_root ? [
            'You are the original primary assistant. Resolve only unfinished work, then review the evidence and deliver yourself. Do not hand off to yourself or repeat completed collaborators.',
          ] : snapshot.personal_bot_owner_id ? [
            `After resolving the unfinished work, use hand_off_to ${snapshot.personal_bot_owner_id} for final delivery in this conversation.`,
            'A prior process contribution by the primary assistant is not final delivery. Preserve completed collaborator results.',
          ] : []),
          'Original request:',
          snapshot.submitted_text,
          '</collaboration-run-retry>',
        ].join('\n');
        const msg = await enqueue({
          uid: input.userId,
          cid: input.cid,
          fromActorId: USER_ID,
          actionRequestId: operation.canonical_request_id,
          messageId: operation.message_id,
          dispatchTurnIds: operation.dispatch_turn_ids,
          text: t('chat.run_retry_message', { names: retryNames.join(', ') }),
          model_text: snapshot.direct_delivery && snapshot.personal_bot_owner_id ? snapshot.submitted_text : retryModelText,
          ...(current ? { isCurrent: current } : {}),
          forceTo: operation.recipient_ids,
          runId: input.runId,
          ...(snapshot.attachment_ids.length
            ? { attachments: snapshot.attachment_ids.slice() }
            : {}),
          ...(snapshot.references.length
            ? { references: snapshot.references.map((reference) => ({ ...reference })) }
            : {}),
          ...(snapshot.source_configs
            ? {
                memberConfigs: snapshot.source_configs,
                memberConfigScope: { external_ids: snapshot.external_agent_ids },
              }
            : {}),
          member_snapshot: {
            member_agent_ids: snapshot.member_agent_ids,
            ...(snapshot.direct_delivery ? { direct_delivery: true as const } : {}),
            ...(snapshot.personal_bot_owner_id ? { personal_bot_owner_id: snapshot.personal_bot_owner_id } : {}),
            ...(snapshot.personal_bot_root ? { personal_bot_root: true as const } : {}),
            mention_agent_ids: operation.retry_agent_ids,
            mention_order: snapshot.mention_order.filter((id) => operation.retry_agent_ids.includes(id)),
            requires_sequential: snapshot.requires_sequential,
            external_agent_ids: snapshot.external_agent_ids,
            ...(snapshot.source_configs ? { execution_configs: snapshot.source_configs } : {}),
          },
        });
        if (msg.id !== operation.message_id) throw new Error('retry enqueue returned unexpected message id');
        operation = { ...operation, state: 'message_persisted', updated_at: nowIso() };
        await writeJson(operationFile, operation);
        operation = { ...operation, state: 'accepted', updated_at: nowIso() };
        await writeJson(operationFile, operation);
        await writeJson(
          claimFile,
          runRetryAlias(input.requestId, requestedPayloadIds, operation, 'completed'),
        );
        return { ok: true, retry_agent_ids: operation.retry_agent_ids, msg };
      });
    });
  } catch (err) {
    log.error('collaboration run retry failed', { error: logErrorRef(err) });
    return { ok: false, error: initialRun.input_snapshot.collaboration_invite ? t('chat.invite_changed') : (err as Error).message || String(err) };
  }
}

async function resolveRunRetryOperation({
  operation, decideRunActorRetryScope, run, targetActorIds, input, recordRunActorTerminal, finalizeRun,
  agentsFeat, fingerprint, nextGeneration, operationFile
}: {
  operation: RunRetryOperation;
  decideRunActorRetryScope: typeof import('./run_store').decideRunActorRetryScope;
  run: RunRecord;
  targetActorIds: string[];
  input: { userId: string; cid: string; runId: string; agentIds: string[]; requestId: string; };
  recordRunActorTerminal: typeof import('./run_store').recordRunActorTerminal;
  finalizeRun: typeof import('./run_store').finalizeRun;
  agentsFeat: typeof import("../agents");
  fingerprint: string;
  nextGeneration: number;
  operationFile: string;
}): Promise<{ operation: RunRetryOperation | null } | Awaited<ReturnType<typeof retryRun>>> {
  if (!operation) {
    // An explicit child retry resumes the root's delivery obligation too.
    // Only retryable root states reopen here; completed child work stays.
    const scope = decideRunActorRetryScope(run, targetActorIds);
    if (!scope) return { ok: false, error: 'no retryable actors' };
    const retryIds = scope.retry_agent_ids;

    const collaboration = await readCollaborationSnapshot(input.userId, input.cid);
    const rejectedGateActorIds = new Set(
      (collaboration?.gates || [])
        .filter((gate) => gate.review_decision === 'rejected')
        .map((gate) => collaboration?.steps.find((step) => step.id === gate.step_id))
        .filter((step) => (
          step?.group_chat_run_id === input.runId
          && !!step.actor_id
          && retryIds.includes(step.actor_id)
        ))
        .map((step) => step!.actor_id!),
    );
    if (rejectedGateActorIds.size > 0) {
      for (const agentId of rejectedGateActorIds) {
        await recordRunActorTerminal(input.userId, input.cid, input.runId, agentId, {
          terminal: 'blocked',
          reason: 'approval_rejected',
          messages: 0,
          artifacts: [],
        });
      }
      await finalizeRun(input.userId, input.cid, input.runId);
      return { ok: false, error: 'retry blocked by rejected approval' };
    }
    const { listWakeRequests } = await import('../p3394/wake-service');
    const wakes = await listWakeRequests(input.userId, input.cid);
    if (wakes.some((request) => (
      request.dispatch_payload.run_id === input.runId
      && retryIds.includes(request.agent_id)
      && request.status === 'rejected'
    ))) {
      return { ok: false, error: 'retry blocked by rejected approval' };
    }
    const { isAgentEnabled } = await import('../component_enabled');
    for (const agentId of retryIds) {
      if (!isAgentEnabled(input.userId, agentId)
        || !await agentsFeat.getAgentForChatDispatch(input.userId, agentId)) {
        return { ok: false, error: run.input_snapshot.collaboration_invite ? t('chat.invite_changed') : t('chat.retry_failed') };
      }
    }
    const recipientIds = scope.recipient_ids;
    const operationId = runRetryOperationId(fingerprint, nextGeneration);
    operation = {
      version: 1,
      generation: nextGeneration,
      operation_id: operationId,
      fingerprint,
      run_id: input.runId,
      requested_agent_ids: targetActorIds,
      retry_agent_ids: retryIds,
      recipient_ids: recipientIds,
      dispatch_turn_ids: Object.fromEntries(recipientIds.map((recipientId) => [
        recipientId,
        runRetryDispatchTurnId(operationId, recipientId),
      ])),
      state: 'preparing',
      canonical_request_id: input.requestId,
      request_aliases: [input.requestId],
      message_id: runRetryMessageId(operationId),
      updated_at: nowIso(),
    };
    await writeJson(operationFile, operation);
  } else {
    if (!operation.request_aliases.includes(input.requestId)) {
      operation = {
        ...operation,
        request_aliases: [...operation.request_aliases, input.requestId],
        updated_at: nowIso(),
      };
      await writeJson(operationFile, operation);
    }
  }
  return { operation };
}
