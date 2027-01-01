/**
 * P3394 admission: controller state and per-message protocol admission.
 * Kept away from the generic group-chat bus entry.
 */
import { _toolError, _toolJson } from './commander-tools';
import { Actor, COMMANDER_ID, USER_ID, actorSessionId } from './state';
import { readCollaborationSnapshot } from './collaboration';
import * as agentsFeat from "../agents";
import { referenceAttachmentReadRoots as _referenceAttachmentReadRoots } from './turn-model-context';
import {
  buildP3394Level2Manifest,
} from "../p3394/protocol";
import { P3394Controller } from "../p3394/controller";
import { authoritativeSessionSource } from "../p3394/session-source";
import { EpochStore } from "../p3394/epoch-store";
import { SenderEpochStore } from "../p3394/sender-epoch-store";
import { type ProcessItem } from './turn-process';
import { _unwrapLlmTurnPayload, _clipForOrchestration } from './handoff-finalization';
import type { QueueItem } from './bus';

// Process-wide P3394 admission controller: wraps the stateless normalize kernel
// with real session resolution, epoch watermarking, and context-scope checks.
// Generic P3394 receiver/sender watermarks live under <uid>/local/p3394/.
const _p3394EpochStore = new EpochStore();
export const _p3394SenderEpochStore = new SenderEpochStore();
const _defaultP3394Controller = new P3394Controller({
  sessionSource: authoritativeSessionSource,
  epochStore: _p3394EpochStore,
  contextSource: {
    async snapshot(uid: string, cid: string) {
      const snap = await readCollaborationSnapshot(uid, cid).catch(() => null);
      return snap ? { context_id: snap.context_id, status: snap.status } : null;
    },
  },
});
let _p3394ControllerForTest: Pick<P3394Controller, "admitMessage"> | null = null;

export function _setP3394ControllerForTest(
  controller: Pick<P3394Controller, "admitMessage"> | null,
): void {
  _p3394ControllerForTest = controller;
}

interface P3394AdmissionOutcome {
  processItem: ProcessItem;
  admitted: boolean;
  reasonCode?: string;
}

export async function p3394ProtocolProcessItem(input: {
  uid: string;
  cid: string;
  actor: Actor;
  item: QueueItem;
  agent: agentsFeat.Agent;
}): Promise<P3394AdmissionOutcome> {
  const fromUser = input.item.fromActorId === USER_ID;
  const fromCommander = input.item.fromActorId === COMMANDER_ID;
  const relationship = fromUser ? "owner" : "peer";
  const speechAct = fromCommander ? "delegate" : "request";
  const principal = fromUser
    ? { person: "cogseed-user", org: "local", role: "owner" }
    : {
        person: input.item.fromActorId,
        org: "cogseed",
        role: fromCommander ? "commander" : "agent",
      };
  // sessionId 必须是真实 <kind>-<tail>(gconv/gmember/gworker),不是裸 cid。
  // actorSessionId 对 commander/agent/worker 均有映射;非常规 actor 回退到 cid 防抛错断流。
  let p3394SessionId: string;
  try {
    p3394SessionId = actorSessionId(input.cid, input.actor);
  } catch {
    p3394SessionId = input.cid;
  }
  const controller = _p3394ControllerForTest || _defaultP3394Controller;
  const result = await controller.admitMessage({
    uid: input.uid,
    sessionId: p3394SessionId,
    agent: input.agent,
    conversationId: input.cid,
    turnId: input.item.turnId,
    sender: input.item.fromActorId,
    senderPrincipal: principal,
    relationship,
    speechAct,
    capability: "handle_message",
    body: _unwrapLlmTurnPayload(input.item.llmPayload) || input.item.llmPayload,
    ...(input.item.incomingEpoch !== undefined
      ? { incomingEpoch: input.item.incomingEpoch }
      : {}),
    collaboration: await (async () => {
      const snapshot = await readCollaborationSnapshot(input.uid, input.cid).catch(() => null);
      if (!snapshot) return undefined;
      return {
        workflow_run_id: snapshot.run_id,
        context_id: snapshot.context_id,
        context_revision: snapshot.context_revision,
        ...(input.item.workflow_step_id ? { step_id: input.item.workflow_step_id } : {}),
        ...(snapshot.active_conflicts.length ? { conflict_ids: snapshot.active_conflicts.map((conflict) => conflict.id).slice(-5) } : {}),
      };
    })(),
    ...(fromCommander
      ? {
          delegation: {
            original_principal: principal,
            original_relationship: relationship,
            delegation_chain: [
              {
                delegator: input.item.fromActorId,
                delegate: input.actor.id,
                inherited_relationship: relationship,
              },
            ],
          },
        }
      : {}),
  });
  const manifest = buildP3394Level2Manifest(input.agent);
  const contract = input.agent.interface_contract;
  if (result.ok === false) {
    const error = result.error;
    return {
      admitted: false,
      reasonCode: error.body.reason_code,
      processItem: {
        type: "event",
        event: {
          stream: "p3394",
          data: {
            phase: "normalized",
            ok: false,
            agent_id: input.actor.id,
            role:
              contract?.role ||
              (input.agent.runtime?.kind === "cli"
                ? "external_expert"
                : "cogseed_core"),
            relationship,
            speech_act: speechAct,
            error: error.body.reason_code,
            detail: error.body.detail,
            correlation_id: error.correlation_id,
            canonical_session_id: error.canonical_session_id,
          },
        },
      },
    };
  }
  return {
    admitted: true,
    processItem: {
      type: "event",
      event: {
        stream: "p3394",
        data: {
          phase: "normalized",
          ok: true,
          agent_id: input.actor.id,
          role:
            contract?.role ||
            (input.agent.runtime?.kind === "cli"
              ? "external_expert"
              : "cogseed_core"),
          runtime_kind:
            contract?.runtime.kind ||
            (input.agent.runtime?.kind === "cli" ? "cli" : "in_process"),
          p3394_level: manifest.conformance.p3394_level,
          relationship: result.message.metadata.relationship,
          speech_act: speechAct,
          message_type: result.message.message_type,
          correlation_id: result.message.correlation_id,
          canonical_session_id: result.message.canonical_session_id,
          session_role: manifest.session.ownership.role,
          uses_mate_skills:
            contract?.governance.uses_mate_skills ??
            input.agent.runtime?.kind !== "cli",
        },
      },
    },
  };
}
