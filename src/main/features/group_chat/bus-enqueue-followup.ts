import * as path from "node:path";
import { createLogger } from "../../logger";
import { t } from "../../i18n";
import { taskLearningMetadata } from "../cogseed_backend/types";
import { isCogSeedFollowupNotRuntimeOwnedError } from "../cogseed_backend/followup-errors";
import { chatAttachmentDirForConversation } from "../../util/project-layout";
import { cachedConversationSpace } from "../chat_attachments";
import { assertEnqueueCurrent } from "./bus-enqueue-admission";
import { readSlice, type GroupMessage } from "./visibility";
import type { ProjectedAgentMessageInput } from "./bus-projected-messages";
import type { EnqueueParams } from "./bus";

const log = createLogger('group_chat.bus.enqueue_followup');

export interface FollowupRuntime {
  appendProjectedAgentMessage: (input: ProjectedAgentMessageInput) => Promise<GroupMessage | null>;
}

type InteractiveFollowupStarter = (
  input: Omit<import('../cogseed_backend/interactive-turn').StartCogSeedInteractiveFollowupInput,
    'exactTaskId' | 'nativeFormMessageId' | 'workingDir'> & { userId: string },
) => Promise<{ taskId: string; status: string }>;

let _interactiveFollowupStarterForTest: InteractiveFollowupStarter | null = null;

export function _setInteractiveFollowupStarterForTest(
  starter: InteractiveFollowupStarter | null,
): void {
  _interactiveFollowupStarterForTest = starter;
}

export async function dispatchBackendFollowup(uid: string, { backendFollowupAgentId, params, directFormSource, cid, msg }: {
  backendFollowupAgentId: string;
  params: EnqueueParams;
  directFormSource: GroupMessage;
  cid: string;
  msg: GroupMessage;
}, runtime: FollowupRuntime) {
  let backendFollowupHandled = false;
  if (backendFollowupAgentId) {
    try {
      assertEnqueueCurrent(params);
      if(directFormSource){
        await (await import('../cogseed_backend/direct-native-form')).resumeDirectFormMessage(uid,cid,directFormSource,msg,params.onNativeAccepted,params.isCurrent);
      } else await startNativeFollowup(uid, cid, backendFollowupAgentId, msg, params);
      backendFollowupHandled = true;
    } catch (err) {
      if(directFormSource)throw err;
      if (!params.browserTask && isCogSeedFollowupNotRuntimeOwnedError(err)) {
        // The Runtime declined ownership because the asking turn belongs to
        // the Group Chat executor. Do NOT consume the answer into a failure:
        // leave `backendFollowupHandled` false so the recipient dispatch below
        // continues the Agent in the executor that asked the question.
        log.warn(`interactive Backend follow-up deferred to Group Chat cid=${cid} agent=${backendFollowupAgentId}: ${(err as Error).message}`);
      } else {
        log.warn(`interactive Backend follow-up admission failed cid=${cid}: ${(err as Error).message}`);
        await runtime.appendProjectedAgentMessage({
          uid,
          cid,
          agentId: backendFollowupAgentId,
          turnId: `turn-followup-${msg.id}`,
          // Attribute the failure to the run that carried this message so the
          // Run summary reports `runtime_admission_failed` instead of
          // `no_terminal` (a "missing contribution" with no cause).
          ...(params.runId ? { runId: params.runId } : {}),
          text: t('cogseed.runtime_failed'),
          failureKind: 'runtime',
          failureCode: 'runtime_admission_failed',
          terminalStatus: 'failed',
        });
        backendFollowupHandled = true;
      }
    }
  }
  return backendFollowupHandled;
}

export async function startNativeFollowup(
  uid: string, cid: string, backendFollowupAgentId: string, msg: GroupMessage,
  params: Pick<EnqueueParams, 'isCurrent' | 'onNativeAccepted' | 'browserTask' | 'requireFreshRoot' | 'runId'>,
) {
  const priorSlice = (await readSlice(uid, cid, backendFollowupAgentId))
    .filter((row) => row.id !== msg.id && !row.deleted_at && !row.dispatch)
    .slice(-12);
  const visibleContext = priorSlice
    .map((row) => `${row.from}: ${String(row.model_text || row.text || '').trim()}`)
    .filter((row) => row.length > 2)
    .join('\n\n')
    .slice(0, 12_000);
  const attachments = (msg.attachments || []).map((name) => ({
    type: 'file',
    path: path.join(chatAttachmentDirForConversation(uid, cid, null, cachedConversationSpace(uid, cid) || null), name),
    name,
  }));
  const starter: InteractiveFollowupStarter = _interactiveFollowupStarterForTest ?? (async ({ userId, ...input }) => {
    const { startCogSeedInteractiveFollowup } = await import('../cogseed_backend/interactive-turn');
    return startCogSeedInteractiveFollowup(userId, input);
  });
  return starter({
    ...taskLearningMetadata(msg),
    ...(params.requireFreshRoot ? {requireFreshRoot:true} : {}),
    ...(params.browserTask ? {browserTask:true} : {}),
    ...(params.isCurrent ? {isCurrent:params.isCurrent} : {}),
    ...(params.onNativeAccepted ? {onAccepted:params.onNativeAccepted} : {}),
    groupChatSourceMessageId:msg.id,
    userId: uid,
    conversationId: cid,
    agentId: backendFollowupAgentId,
    requestId: `req-followup-${msg.id}`,
    ...(params.runId ? { groupChatRunId: params.runId } : {}),
    task: String(msg.model_text || msg.text || '').trim(),
    ...(visibleContext ? { visibleContext } : {}),
    ...(attachments.length ? { attachments } : {}),
  });
}
