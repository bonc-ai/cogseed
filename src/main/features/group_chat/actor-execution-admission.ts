/**
 * B3 pre-model execution admission.
 *
 * The queue-time and turn-start checks are not enough: tool/workspace
 * preparation awaits asynchronous local reads, during which membership,
 * authority or the resolved directory can change. This seam runs immediately
 * before the model call (after all preparation) and returns an early terminal
 * result instead of letting a stale scope reach the model or its tools.
 */
import * as path from 'node:path';
import { createLogger } from '../../logger';
import { logErrorRef, maskId } from '../../util/log-redact';

const log = createLogger('group_chat.execution_admission');

export interface PreparedExecutionAuthorityInput {
  uid: string;
  cid: string;
  actorId: string;
  actorKind: string;
  turnId: string;
  runId?: string;
  nested: boolean;
  workingDir: string;
  turnProjectId?: string;
  turnSpaceId?: string;
  turnConversationKind?: string;
}

export type ExecutionAdmissionDenial = {
  kind: 'early';
  failureCode: string;
};

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** Revalidate the live member/authorization slice and the workspace that was
 * prepared for this exact turn. Any mismatch stops before model/tool work. */
export async function admitPreparedActorExecution(
  input: PreparedExecutionAuthorityInput,
): Promise<ExecutionAdmissionDenial | undefined> {
  if (!input.nested && input.runId && input.actorKind === 'agent') {
    try {
      await (await import('../personal_bot_collaboration')).assertPersonalBotCollaborationDispatch(
        input.uid, input.cid, input.runId, input.actorId,
      );
    } catch (error) {
      log.warn('personal bot turn admission rejected before model', {
        cid: maskId(input.cid),
        actor_id: maskId(input.actorId),
        error: logErrorRef(error),
      });
      return { kind: 'early', failureCode: 'personal_bot_scope_changed' };
    }
  }
  try {
    // The resolver is read-only for an established conversation. Re-reading it
    // closes the gap between prepareTurnWorkspace and the first model call:
    // a changed space/project or working directory must not inherit the old
    // tool roots. (Member/owner authority is checked above for run scopes.)
    const { resolveTurnWorkspace } = await import('./conv_workspace');
    const current = await resolveTurnWorkspace(input.uid, input.cid);
    const conversation = current.conversation;
    const projectId = optionalString(conversation?.project_id);
    const spaceId = optionalString(conversation?.space_id);
    const kind = (typeof conversation?.kind === 'string' && conversation.kind)
      || (input.actorKind === 'commander' ? 'normal' : undefined);
    const sameDirectory = path.resolve(current.workingDir) === path.resolve(input.workingDir);
    if (projectId !== input.turnProjectId
      || spaceId !== input.turnSpaceId
      || kind !== input.turnConversationKind
      || !sameDirectory) {
      log.warn('prepared turn scope changed before model', {
        cid: maskId(input.cid),
        actor_id: maskId(input.actorId),
      });
      return { kind: 'early', failureCode: 'execution_scope_changed' };
    }
  } catch (error) {
    log.warn('prepared turn scope unavailable before model', {
      cid: maskId(input.cid),
      actor_id: maskId(input.actorId),
      error: logErrorRef(error),
    });
    return { kind: 'early', failureCode: 'execution_scope_unavailable' };
  }
  return undefined;
}
