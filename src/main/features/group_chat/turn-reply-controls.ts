/** Live replies may update a form, release a responder or create an object.
 * Passive recovery only recognizes those controls and never applies them. */
import { createLogger } from '../../logger';
import { genId12 } from '../../storage';
import type { AgentRunStatus } from '../agent_runtime_stats';
import { extractAutoTaskContainers } from '../auto_tasks';
import { AGENT_BUILDER_IDS, applyAgentBuilderFields } from './agent-builder';
import { startGovernedAgentBuilderFlow } from './agent-builder-governed-flow';
import type { QueueItem } from './bus';
import { applyActiveContextPatches, extractContextPatchBlocks } from './collaboration';
import { applyCommanderContainers, escapeHtmlForBubble } from './commander-containers';
import type { TaskTerminalStatus } from './execution-event-projection';
import type { TurnFinishedEvent } from './plan_executor';
import {
  computeFormId, decodeSubmission, extractActorResultFromFinal, extractAgentFieldBlocks,
  extractFormFromFinal, extractHandbackFromFinal, extractPlanInteractionFromFinal,
  extractSkillContainers, interruptedReplyText, parseMentions,
  type ChatFormPayload, type PlanInteractionStatus,
} from './router';
import {
  actorSessionId, COMMANDER_ID, readState, releasePersonalResponder, setActiveRecipient,
  setOrchestrationLedger, takeOrchestrationLedgerForAgent, takeOrchestrationLedgerForForm,
  type Actor, type StateFile,
} from './state';
import type { GroupMessageFailureKind } from './visibility';

const log = createLogger('group_chat.turn-reply-controls');

/** Read-only recognition through the SAME normal bus extraction boundaries.
 * Historical plaintext cannot stand in for form/control/side-effect processing.
 * Parser-rejected lookalikes and ordinary code fences remain ordinary text. */
export function originalExternalOutputRequiresLiveProcessing(text: string, actorId: string): boolean {
  return parseMentions(text).length > 0
    || /<sync-conflict-result\b[^>]*?(?:\/>|>[\s\S]*?<\/sync-conflict-result>)/i.test(text)
    || extractActorResultFromFinal(text).cleanText !== text
    || extractContextPatchBlocks(text, actorId).cleanText !== text
    || extractPlanInteractionFromFinal(text).status !== undefined
    || extractHandbackFromFinal(text).handback === true
    || extractFormFromFinal(text, actorId).form !== undefined
    || extractAgentFieldBlocks(text).blocks.length > 0
    || extractSkillContainers(text).containers.length > 0
    || extractAutoTaskContainers(text).containers.length > 0;
}

type ResumedLedger = {
  ledger: NonNullable<StateFile['orchestration_ledger']>;
  agentResult: string;
};

/** A second question replaces the pending form. Only a final answer can
 * consume the matching ledger. Native terminal receipts settle separately. */
async function resumeSubmittedForm(
  uid: string, cid: string, actorId: string, item: Pick<QueueItem, 'llmPayload' | 'nativeFormTurn'>,
  form: ChatFormPayload | undefined, workingText: string,
): Promise<ResumedLedger | null> {
  const submitted = decodeSubmission(item.llmPayload);
  if (!submitted || (item.nativeFormTurn && !form)) return null;
  try {
    const ledger = (await readState(uid, cid)).orchestration_ledger;
    if (ledger?.status !== 'waiting_for_form' || ledger.owner_agent_id !== actorId
      || (ledger.form_id && ledger.form_id !== submitted.form_id)) return null;
    if (form) {
      await setOrchestrationLedger(uid, cid, {
        ...ledger, status: 'waiting_for_form', blocked_on: 'agent_form', form_id: form.form_id,
      });
      return null;
    }
    const taken = await takeOrchestrationLedgerForForm(uid, cid, actorId, submitted.form_id);
    return taken ? { ledger: taken, agentResult: workingText } : null;
  } catch (error) {
    log.warn(`form ledger update/resume failed cid=${cid} actor=${actorId}: ${(error as Error).message}`);
    return null;
  }
}

/** Parse control blocks once, in protocol order, before publishing files or
 * completing a plan. A follow-up form replaces its exact ledger owner. */
export async function applyTurnReplyControls(uid: string, cid: string, {
  workingText, actor, item, actorInteractive, isPersonalRoot, errText, aborted,
  turnProjectId, turnSpaceId, markTurnFailure,
}: {
  workingText: string;
  actor: Actor;
  item: Pick<QueueItem, 'llmPayload' | 'nativeFormTurn' | 'parentInvocation' | 'runId' | 'msgId'>;
  actorInteractive: boolean;
  isPersonalRoot: boolean;
  errText: string | null;
  aborted: boolean;
  turnProjectId?: string;
  turnSpaceId?: string;
  markTurnFailure: (kind: GroupMessageFailureKind, code: string) => void;
}) {
  const isCommander = actor.kind === "commander";
  let forwardPersonalResult = false;
  let handbackReason: string | undefined;
  let form: ChatFormPayload | undefined;
  let planInteraction: PlanInteractionStatus | undefined;
  let resumeAfterHandback: ResumedLedger | null = null;
  let resumeAfterForm: ResumedLedger | null = null;
  const createdAgents: NonNullable<TurnFinishedEvent['createdAgents']> = [];
  const createdSkills: NonNullable<TurnFinishedEvent['createdSkills']> = [];
  let actorRunStatus: AgentRunStatus = errText || aborted ? "error" : "success";
  let actorTerminalOverride: TaskTerminalStatus | undefined;

  // Even a syntactically complete control inside a partial is not consent
  // to create a form, resume a parent, mutate shared context or hand back.
  if (aborted) {
    return { forwardPersonalResult, handbackReason, workingText: interruptedReplyText(workingText), form, planInteraction,
      resumeAfterHandback, resumeAfterForm, createdAgents, createdSkills, actorRunStatus, actorTerminalOverride };
  }

  if ((actor.kind === "agent" || isCommander) && workingText) {
    const result = extractActorResultFromFinal(workingText);
    if (result.status) {
      workingText = result.cleanText;
      if (!errText) {
        if (result.status === "waiting_input") {
          actorRunStatus = "success";
          actorTerminalOverride = "waiting_input";
        } else {
          actorRunStatus = result.status;
        }
      }
    }
  }

  if (
    (actor.kind === "agent" || actor.kind === "worker" || isCommander) &&
    workingText &&
    !errText
  ) {
    const extracted = extractContextPatchBlocks(
      workingText,
      actor.id || (isCommander ? COMMANDER_ID : "agent"),
    );
    if (extracted.errors.length) {
      log.warn(
        `context_patch parse warnings cid=${cid} actor=${actor.id}: ${extracted.errors.join("; ")}`,
      );
    }
    workingText = extracted.cleanText;
    if (extracted.patches.length) {
      // Strip the patch blocks from the surfaced text regardless of whether
      // the workflow context is present — a `<context-patch>` is machine
      // metadata, never user-facing. Applying it to shared context is a
      // bonus; leaving it in the reply text is a leak (users see raw JSON).
      try {
        const activeContext = await applyActiveContextPatches(
          uid,
          cid,
          extracted.patches,
        );
        if (!activeContext) {
          log.warn(
            `context_patch ignored because no active shared context cid=${cid} actor=${actor.id}`,
          );
        }
      } catch (err) {
        log.warn(
          `context_patch apply failed cid=${cid} actor=${actor.id}: ${(err as Error).message}`,
        );
      }
    }
  }

  if (actor.kind === "agent" && actorInteractive && workingText) {
    const pi = extractPlanInteractionFromFinal(workingText);
    if (pi.status) {
      workingText = pi.cleanText;
      planInteraction = pi.status;
    }
  }

  if (actor.kind === "agent" && workingText) {
    // Hand-back: an agent holding the floor returns control to the commander.
    // Strip the marker for display; reset the floor only if THIS agent actually
    // holds it (a non-floor agent's marker is a no-op, never steals the floor).
    const hb = extractHandbackFromFinal(workingText);
    if (hb.handback) {
      workingText = hb.cleanText;
      handbackReason = hb.reason;
      forwardPersonalResult = isPersonalRoot && !errText;
      try {
        const parent = item.parentInvocation;
        if (parent?.toolName === 'dispatch_to' && parent.actorId && parent.sourceMessageId && !errText) {
          await releasePersonalResponder(uid, cid, parent.actorId, actor.id, parent.sourceMessageId);
        }
        const snapshot = item.runId ? (await (await import('./run_store')).readRun(uid, cid, item.runId))?.input_snapshot : undefined;
        if (snapshot?.direct_delivery) {
          // A one-off invite has no authority over an earlier takeover,
          // even if the same assistant receives both requests.
          if (snapshot.personal_bot_owner_id && !snapshot.collaboration_invite && !errText) {
            await releasePersonalResponder(uid, cid, snapshot.personal_bot_owner_id, actor.id, item.msgId);
          }
        } else {
          const cur = (await readState(uid, cid)).active_recipient || '';
          if (cur === actor.id && !isPersonalRoot) await setActiveRecipient(uid, cid, COMMANDER_ID);
          const ledger = await takeOrchestrationLedgerForAgent(uid, cid, actor.id);
          if (ledger && !isPersonalRoot) resumeAfterHandback = { ledger, agentResult: workingText };
        }
      } catch (err) {
        log.warn(
          `handback floor reset failed cid=${cid}: ${(err as Error).message}`,
        );
      }
    }
    const r = extractFormFromFinal(workingText, actor.id);
    if (r.error) throw new Error(r.error);
    if (r.form) {
      workingText = r.cleanText;
      const msgId = genId12();
      form = {
        form_id: computeFormId(cid, msgId, r.form.agent_id, r.form.fields),
        agent_id: r.form.agent_id,
        fields: r.form.fields,
        submitted: false,
      };
    }
    resumeAfterForm = await resumeSubmittedForm(uid, cid, actor.id, item, form, workingText);

    // Agent 创建师 is an agent actor, so its structured creation containers
    // are handled inside the normal agent post-processing branch.
    if (AGENT_BUILDER_IDS.has(actor.id) && workingText) {
      const parsed = extractAgentFieldBlocks(workingText);
      if (parsed.blocks.length) {
        workingText = parsed.cleanText;
        for (const fields of parsed.blocks) {
          if (!Object.keys(fields).length) continue;
          if (fields.mode === "governed") {
            try {
              const governed = await startGovernedAgentBuilderFlow({
                userId: uid,
                cid,
                agentId: actor.id,
                fields,
                sourceSessionId: actorSessionId(cid, actor),
                ...(turnProjectId ? { projectId: turnProjectId } : {}),
              });
              if (governed.message) workingText = `${workingText}\n\n${governed.message}`;
              if (governed.stage === "failed") markTurnFailure("validation", "agent_mutation_rejected");
            } catch (err) {
              log.error(`governed-agent-builder failed cid=${cid}: ${(err as Error).message}`);
              markTurnFailure("validation", "agent_mutation_rejected");
              workingText = `${workingText}\n\n<span style="color:var(--danger)">治理创建失败：${escapeHtmlForBubble((err as Error).message)}</span>`;
            }
            continue;
          }
          const direct = await applyAgentBuilderFields({
            uid,
            cid,
            ...(turnProjectId ? { turnProjectId } : {}),
            ...(turnSpaceId ? { turnSpaceId } : {}),
            agentId: actor.id,
          }, fields);
          if (direct.rejected.length) {
            markTurnFailure("validation", "agent_mutation_rejected");
            workingText = `${workingText}\n\n<span style="color:var(--danger)">${direct.rejected.join(" ")}</span>`;
          }
          for (const created of direct.created) {
            createdAgents.push({ agent_id: created.agent_id, name: created.name, kind: "created" });
          }
        }
      }
    }
  } else if (isCommander && workingText) {
    const mutations = await applyCommanderContainers(uid, workingText, {
      cid, turnProjectId, turnSpaceId, markTurnFailure,
    });
    workingText = mutations.workingText;
    createdAgents.push(...mutations.createdAgents);
    createdSkills.push(...mutations.createdSkills);
  }

  return { forwardPersonalResult, handbackReason, workingText, form, planInteraction, resumeAfterHandback, resumeAfterForm,
    createdAgents, createdSkills, actorRunStatus, actorTerminalOverride };
}
