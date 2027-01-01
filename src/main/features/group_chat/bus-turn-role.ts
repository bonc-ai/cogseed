import type { AgentTool } from '#core-agent';
import type { ChatResolvedRuntime } from '../../model/client';
import type { GroupMessage, ChatUseSelection } from './visibility';
import type { CidState, QueueItem, WorkerState } from './bus-runtime-types';
import type { Actor } from './state';
import { USER_ID, markInFlight, readMembers } from './state';
import type { ActorTurnResult } from './bus-turn-types';
import type { EnqueueParams } from './bus';
import { prepareTurnWorkspace } from './turn-workspace';
import { preparePersonalRootPrompt, prepareAgentTools } from './turn-role-tools';
import { p3394ProtocolProcessItem } from './p3394-admission';
import { appendProcessItem, type ProcessItem } from './turn-process';
import { decodeSubmission } from './router';
import { buildSpaceBuilderSystemPrompt, buildCommanderSystemPrompt, buildPersonalBotCollaboratorsBlock, buildAgentInGroupSystemPrompt, appendLanguageDirective } from './bus-prompts';
import { buildKstarForecastTool } from './kstar-forecast-tool';
import { _kstarForecastProvenance, latchOriginalKstarControlAttempt, type KstarTaskSource } from './kstar-entry';
import * as agentsFeat from '../agents';
import { t } from '../../i18n';
import { escapeHtmlForBubble } from './commander-containers';
import { createLogger } from '../../logger';
import { maskId } from '../../util/log-redact';

export function selectedSkillRefs(
  useSelections: readonly ChatUseSelection[] | undefined,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const selection of useSelections || []) {
    if (selection?.kind !== 'skill') continue;
    const ref = String(selection.id || selection.name || '').trim();
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    out.push(ref);
  }
  return out;
}

const log = createLogger('group_chat.bus.turn-role');

const WORKER_WORKFLOW = [
  'You are an ephemeral worker spun up by the commander to complete ONE isolated auxiliary sub-task. You are a separate helper, not the commander itself.',
  'Use only read-only tools for the requested scope. Return a scope mismatch if the task requires changes or shell commands.',
  "If the message assigns a coupled milestone chain or work that needs the commander's ongoing shared context, stop without changing files and return a concise scope-mismatch result so the commander can retain ownership.",
  'There is no user in this turn: never ask a question, request input, or emit a form — if something is ambiguous, make the most reasonable assumption and state it in your result.',
  "Your reply is handed back to the commander verbatim (not shown to anyone else), so return the complete result for this delegated sub-task. Keep the reply focused and reference existing sources where useful.",
].join(' ');

export interface PrepareActorRoleRuntime {
  buildCommanderExtraTools(state: CidState, worker: WorkerState, options: RoleOptions): Promise<AgentTool[]>;
  enqueue(params: EnqueueParams): Promise<GroupMessage>;
  emitStateChanged(state: CidState): Promise<void>;
  syncStateStatus(state: CidState): Promise<void>;
}

interface RoleOptions {
  item: QueueItem;
  workspace: Awaited<ReturnType<typeof prepareTurnWorkspace>>;
  observedBinding: { rootTaskId?: string; observedTaskId?: string };
  fileKinds: string[];
  rootCognitionFence?: () => void;
  rootTaskTracking: boolean;
  isPersonalRoot: boolean;
  resolvedRuntime: () => ChatResolvedRuntime | null;
  resolveKstarTaskSource: () => KstarTaskSource | undefined;
  onVisibleDispatch: () => Promise<void>;
  onTerminalHandoff: () => void;
  onForecastRecorded?: Parameters<typeof buildKstarForecastTool>[0]['onForecastRecorded'];
}

type CoordinationOptions = RoleOptions;

interface PreparedRole {
  kind: 'ready';
  systemPrompt: string;
  extraTools: AgentTool[];
  skillList?: string[];
  forceOpenSkillRefs: string[];
  cliAgent: agentsFeat.Agent | null;
  turnAgentSpec: agentsFeat.Agent | null;
  actorInteractive: boolean;
  rootSkillInstructionsCurrent?: () => void;
}

export async function prepareActorRole(
  state: CidState, w: WorkerState, processItems: ProcessItem[], options: RoleOptions,
  runtime: PrepareActorRoleRuntime,
): Promise<PreparedRole | ActorTurnResult> {
  const { uid, cid, actor } = w;
  const { item, workspace, rootCognitionFence, rootTaskTracking, isPersonalRoot, observedBinding } = options;
  const { workingDir, turnSpaceScope } = workspace;
  const receptionTurn = !!workspace.turnReceptionScope;
  const isCommander = actor.kind === 'commander';
  const selectedSkillRefsForTurn = selectedSkillRefs(item.useSelections);
  let forceOpenSkillRefs = selectedSkillRefsForTurn;
  let systemPrompt: string;
  let extraTools: AgentTool[] = [];
  let skillList: string[] | undefined;
  let cliAgent: agentsFeat.Agent | null = null;
  let turnAgentSpec: agentsFeat.Agent | null = null;
  let actorInteractive = false;
  let rootSkillInstructionsCurrent: (() => void) | undefined;
  if (isCommander) {
    // 空间模式会话（kind=space_builder）：用户↔构建师的一对一引导对话。
    // 构建师不派活不写文件——零额外工具，数据全部走 Runtime injection 快照。
    const convKind = workspace.turnConversationKind;
    if (convKind === "space_builder") {
      systemPrompt = await buildSpaceBuilderSystemPrompt(uid);
      extraTools = [];
    } else {
      extraTools = await runtime.buildCommanderExtraTools(state, w, options);
      systemPrompt = await buildCommanderSystemPrompt(
        uid, cid, turnSpaceScope?.agents ?? null, workingDir,
        { reception: receptionTurn,
          forecastAvailable: extraTools.some(tool => tool.name === 'kstar_forecast') },
      );
    }
    // skillList stays undefined for commander — every skill is globally
    // visible; this skill list is not project-scoped.
  } else if (actor.kind === "worker") {
    // Ephemeral worker — no agent.json. Synthesize a minimal worker config
    // and reuse the group prompt. prepareNativeModel selects the runner's
    // read-only tool allowlist. The worker has no interactive form surface.
    systemPrompt = await buildAgentInGroupSystemPrompt(
      uid,
      cid,
      {
        agent_id: actor.id,
        name: actor.name || "Worker",
        description: "Ephemeral sub-task worker spun up by the commander.",
        workflow: WORKER_WORKFLOW,
        interactive: false,
      },
      workingDir,
      { reception: receptionTurn },
    );
  } else {
    const agent = await agentsFeat.getAgentForChatDispatch(uid, actor.id);
    if (!agent) {
      log.warn('agent disappeared mid-turn', { actor: maskId(actor.id) });
      // User-visible signal — without this the user's @-dispatch hangs
      // forever with no feedback (in-flight cleared, no bubble surfaces).
      // Spec was unloadable (deleted / corrupt JSON / missing file); the
      // members roster still carries the human-readable name, so we
      // surface that to the user.
      const roster = await readMembers(uid, cid).catch(() => null);
      const member = roster?.actors.find((a) => a.id === actor.id);
      const name = member?.name || actor.id;
      const errBubble = `<span style="color:var(--danger)">${escapeHtmlForBubble(t("chat.agent_load_failed", { name }))}</span>`;
      await runtime.enqueue({
        uid,
        cid,
        fromActorId: actor.id,
        text: errBubble,
        failure_kind: "dependency",
        failure_code: "agent_unavailable",
        forceTo: [USER_ID],
        turn_end: true,
        ...(item.runId ? { runId: item.runId } : {}),
        turn_id: item.turnId,

      });
      await markInFlight(uid, cid, actor.id, false);
      await runtime.emitStateChanged(state);
      // Note: runWorkerLoop owns w.running — its finally clears the flag
      // when this returns. We DON'T touch it here.
      return {
        kind: "early",
        failureCode: "agent_unavailable",
        text: "",
        produced: [],
      };
    }
    actorInteractive = agent.interactive === true;
    const p3394Admission = await p3394ProtocolProcessItem({ uid, cid, actor, item, agent });
    appendProcessItem(processItems, p3394Admission.processItem);
    if (!p3394Admission.admitted) {
      const reasonCode = p3394Admission.reasonCode || "rejected";
      const reply = `<span style="color:var(--danger)">${escapeHtmlForBubble(t("p3394.admission_blocked"))}</span>`;
      await runtime.enqueue({
        uid,
        cid,
        fromActorId: actor.id,
        text: reply,
        failure_kind: "validation",
        failure_code: `p3394_${reasonCode}`,
        forceTo: [USER_ID],
        turn_end: true,
        ...(item.runId ? { runId: item.runId } : {}),
        turn_id: item.turnId,

        process: processItems,
      });
      await markInFlight(uid, cid, actor.id, false);
      await runtime.emitStateChanged(state);
      await runtime.syncStateStatus(state);
      log.warn("p3394 admission blocked agent turn", {
        cid: maskId(cid),
        actor: maskId(actor.id),
        reason: reasonCode,
      });
      return { kind: "early" };
    }
    if (agentsFeat.isP3394GatewayAgent(agent)) {
      cliAgent = agent;
      turnAgentSpec = agent;
      systemPrompt = ""; // unused on CLI / P3394-gateway path
    } else {
      turnAgentSpec = agent;
      let candidatesTool: AgentTool | undefined;
      if (isPersonalRoot) {
        // Creator's read-only allowlist does not include the discovery tool.
        const hasCandidatesTool = !agent.creator_binding && !receptionTurn;
        const root = await preparePersonalRootPrompt(uid, {
          hasCandidatesTool,
          cid, actor, item, workingDir, rootCognitionFence, rootTaskTracking, turnSpaceId: workspace.turnSpaceId,
          agentIndex: ids => buildPersonalBotCollaboratorsBlock(uid, ids, hasCandidatesTool),
        });
        candidatesTool = root.candidatesTool;
        systemPrompt = appendLanguageDirective(root.prompt);
        rootSkillInstructionsCurrent = root.rootSkillInstructionsCurrent;
      } else {
        systemPrompt = await buildAgentInGroupSystemPrompt(uid, cid, agent, workingDir, { reception: receptionTurn });
      }
      ({ skillList, extraTools, forceOpenSkillRefs } = await prepareAgentTools(uid, {
        cid, agent, item, workingDir, selectedSkillRefs: selectedSkillRefsForTurn,
      }));
      if (item.fromActorId === USER_ID && !item.nested && !receptionTurn && !item.originAutoTaskId
        && !item.internalControl && !item.groupFormTaskOwner && !item.nativeFormTurn && !decodeSubmission(item.llmPayload)
        && (isPersonalRoot || workspace.turnConversationKind === 'group')) {
        const { creationDraftTool } = await import('./creation-draft');
        extraTools.push(creationDraftTool(draft => { item.creationDraft = draft; }));
        if (workspace.turnConversationKind === 'group' && item.runId) {
          const { groupBoardTool } = await import('./group-board');
          extraTools.push(groupBoardTool(uid, cid, {
            actorId: actor.id, runId: item.runId, turnId: item.turnId,
            current: () => w.currentTurnId === item.turnId && !w.terminated && !w.abortController?.signal.aborted,
          }));
        }
      }
      if (isPersonalRoot) {
        const coordination = await runtime.buildCommanderExtraTools(state, w, options);
        if (candidatesTool && !receptionTurn) extraTools.push(candidatesTool);
        extraTools.push(...coordination);
        rootCognitionFence?.();
        if (!receptionTurn && !item.nested && item.runId && observedBinding.observedTaskId && observedBinding.rootTaskId) {
          extraTools.push(...(await import('../p3394_bridge/service-root-outbound')).buildPersonalBotServiceTools({
            uid, cid, actorId: actor.id, runId: item.runId, turnId: item.turnId, sourceMessageId: item.msgId,
            observedTaskId: observedBinding.observedTaskId, rootTaskId: observedBinding.rootTaskId,
          }));
        }
      }
      if (item.runId && (!isPersonalRoot || rootTaskTracking)) {
        const provenance = await _kstarForecastProvenance(uid, cid, skillList);
        extraTools.push(buildKstarForecastTool({
          uid,
          cid,
          runId: item.runId,
          actorId: agent.agent_id,
          turnId: item.turnId,
          ...provenance,
          ...(options.onForecastRecorded ? { onForecastRecorded: options.onForecastRecorded } : {}),
        }));
      }
    }
  }

  rootCognitionFence?.();
  if (rootCognitionFence) extraTools = extraTools.map(tool => ['kstar_task', 'dispatch_to', 'kstar_forecast'].includes(tool.name) ? {
    ...tool, async execute(input, context) {
      rootCognitionFence();
      const op = typeof (input as Record<string, unknown> | undefined)?.operation === 'string'
        ? String((input as Record<string, unknown>).operation)
        : '';
      const isTerminalKstarOp = op === 'finish' || op === 'abandon';
      // Only latch a fresh control attempt on non-terminal kstar_task opens/updates.
      // Calling `kstar_task(finish/abandon)`, `kstar_forecast`, or `dispatch_to`
      // is part of normal BOT task execution and must never poison an already-bound
      // provenance record into `unverifiable / ambiguous_source`.
      if (tool.name === 'kstar_task' && !isTerminalKstarOp) {
        latchOriginalKstarControlAttempt(state, actor, item);
      }
      const result = await tool.execute(input, context);
      rootCognitionFence();
      if (tool.name === 'kstar_task' && !isTerminalKstarOp && result.isError && state.taskRun?.kstarSource) {
        state.taskRun.kstarSource.resolution = 'unverifiable';
        state.taskRun.kstarSource.reason = 'control_failed';
      }
      return result;
    },
  } : tool);

  return {
    kind: 'ready', systemPrompt, extraTools, skillList, forceOpenSkillRefs,
    cliAgent, turnAgentSpec, actorInteractive, rootSkillInstructionsCurrent,
  };
}
