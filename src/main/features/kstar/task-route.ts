/**
 * Task routing for the first model round (P1: D02/D03/D04).
 *
 * The host decides whether a first round is a lightweight exchange or a task.
 * The model may propose a kind, but the host validates it against the entry
 * point, the attachments and the tool calls that actually happened. A host
 * validation can only *upgrade* to `task`; it never downgrades a task to light.
 *
 * D02=A means the first model request goes out before any new knowledge
 * retrieval: retrieval is an in-loop tool under the unified `joint-v1` route.
 *
 * Pure: no IO, no model calls.
 */

import { isP3FeatureEnabled, type P3FeatureFlags } from '../cognition/p3-feature-flags';
import type { ExecutionRoute } from './execution-contract';
import { classifyTaskIntent, type IntentClassifierModel } from './intent-classifier';

export type RouteTurnKind = 'lightweight' | 'task';

export type RouteEntry = 'commander_text' | 'worker' | 'group_member' | 'cli' | 'unknown';

export interface RouteProposal {
  kind?: RouteTurnKind;
  /** Model-provided rationale; kept for traceability, never used to grant scope. */
  reason?: string;
}

export type RouteReasonCode =
  | 'model_proposal_accepted'
  | 'missing_proposal_lightweight'
  | 'missing_proposal_task'
  | 'tool_call_requires_task'
  | 'entry_requires_task'
  | 'attachment_requires_task'
  | 'multi_step_text_requires_task'
  | 'invalid_proposal_requires_task'
  | 'local_intent_chitchat'
  | 'local_intent_task';

export interface RouteDecision {
  kind: RouteTurnKind;
  /** True when the host overrode the model's proposal. */
  corrected: boolean;
  reason: RouteReasonCode;
}

/** Host-visible tools whose use always means "this was a task, not a chat". */
export const TASK_INDICATING_TOOLS: ReadonlySet<string> = new Set([
  'write_file', 'edit_file', 'bash', 'run_skill', 'skill_run',
  'cogseed_delegate', 'cogseed_join', 'dispatch_to', 'hand_off_to', 'run_worker',
  'publish_outputs',
  'ontology_task_query', 'cognition_ontology_query',
  'search_ability_assets', 'search_mate_kb', 'read_mate_kb',
  'list_connector_tools', 'call_connector_tool',
  'messaging_send', 'p3394_send',
  'office_create', 'office_edit', 'create_docx', 'create_xlsx', 'create_pptx', 'edit_office',
]);

/** Tools that retrieve knowledge. Their presence is the in-loop query (D02=A). */
const KNOWLEDGE_QUERY_TOOLS: ReadonlySet<string> = new Set([
  'ontology_task_query', 'search_ability_assets', 'search_mate_kb', 'read_mate_kb',
  'ontology_graph_read',
]);

export function isKnowledgeQueryTool(name: string): boolean {
  return KNOWLEDGE_QUERY_TOOLS.has(name);
}

export function isTaskIndicatingTool(name: string): boolean {
  return TASK_INDICATING_TOOLS.has(name);
}

/**
 * Greetings, acknowledgements and thanks are the only exchanges that may skip
 * retrieval. The list is deliberately tiny: guessing "this looks simple" for a
 * real request is how an unverified answer gets produced early. Anything not
 * normalizing to exactly one of these cores is a task.
 */
const LIGHT_TO_CORES: ReadonlySet<string> = new Set([
  'hi', 'hihi', 'hello', 'hey', 'yo', 'goodmorning', 'goodafternoon', 'goodevening', 'goodnight',
  'thanks', 'thankyou', 'thx', 'ok', 'okay', 'gotit', 'sure', 'bye', 'seeyou', 'goodbye',
  '你好', '您好', '大家好', '早上好', '中午好', '下午好', '晚上好', '晚安',
  '谢谢', '多谢', '感谢', '谢谢你', '谢谢您', '辛苦', '辛苦了',
  '好的', '好', '行', '可以', '没问题', '收到', '明白了', '明白', '了解', '嗯', '嗯嗯', '哦',
  '在吗', '再见', '拜拜',
]);

/** Normalize away whitespace, punctuation and symbols (including emoji). */
function lightCore(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

export function isLightweightTurnText(text: string): boolean {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw) return false;
  // A long message is never a greeting; bail out before normalizing so a
  // paragraph ending in "谢谢" cannot be mistaken for one.
  if (raw.length > 40) return false;
  return LIGHT_TO_CORES.has(lightCore(raw));
}

const MULTI_STEP_PATTERN = /(?:^|\n)\s*(?:\d+[.、)]|[-*]\s)|\n\s*\n|然后|接着|再(?:帮我|把|查|写|改)|并且|同时/;

export function looksMultiStep(text: string): boolean {
  const raw = typeof text === 'string' ? text : '';
  if (raw.length > 2_000) return true;
  return MULTI_STEP_PATTERN.test(raw);
}

/**
 * Validate the model's first-round route proposal.
 *
 * A proposal is an input, not a permission. The host only upgrades:
 * - any task-indicating tool call observed in the round => `task`;
 * - a non-text entry (worker/CLI/group member) => `task` (those entries have an
 *   explicit brief and must not be short-circuited as chat);
 * - attachments or a multi-step request => `task`.
 * A `task` proposal is always honoured.
 */
export function validateRouteProposal(input: {
  userId?: string;
  proposal?: RouteProposal | null;
  entry: RouteEntry;
  userText: string;
  attachmentKinds?: readonly string[];
  toolCalls?: readonly string[];
  p3Flags?: Partial<P3FeatureFlags>;
  intentModel?: IntentClassifierModel | null;
  intentThresholds?: { highThreshold?: number; lowThreshold?: number };
}): RouteDecision {
  const proposalKind = input.proposal?.kind;
  const upgrade = (reason: RouteReasonCode): RouteDecision => ({ kind: 'task', corrected: true, reason });
  if (proposalKind !== undefined && proposalKind !== 'lightweight' && proposalKind !== 'task') {
    return upgrade('invalid_proposal_requires_task');
  }
  if (proposalKind === 'task') return { kind: 'task', corrected: false, reason: 'model_proposal_accepted' };
  const observedTools = input.toolCalls ?? [];
  if (observedTools.some(isTaskIndicatingTool)) return upgrade('tool_call_requires_task');
  if (input.entry !== 'commander_text' && input.entry !== 'unknown') return upgrade('entry_requires_task');
  if ((input.attachmentKinds?.length ?? 0) > 0) return upgrade('attachment_requires_task');
  if (looksMultiStep(input.userText)) return upgrade('multi_step_text_requires_task');

  const localRouterEnabled = isP3FeatureEnabled('localIntentRouter', input.p3Flags, { userId: input.userId });

  if (proposalKind === 'lightweight') {
    // A lightweight proposal is only accepted when the turn itself looks
    // lightweight. "It is probably simple" is not enough to skip retrieval.
    if (isLightweightTurnText(input.userText)) {
      return { kind: 'lightweight', corrected: false, reason: 'model_proposal_accepted' };
    }
    if (localRouterEnabled) {
      const classified = classifyTaskIntent(input.userText, {
        userId: input.userId,
        model: input.intentModel,
        ...input.intentThresholds,
        p3Flags: input.p3Flags,
      });
      if (classified.intent === 'chitchat') {
        return { kind: 'lightweight', corrected: false, reason: 'local_intent_chitchat' };
      }
    }
    return upgrade('invalid_proposal_requires_task');
  }

  if (isLightweightTurnText(input.userText)) {
    return { kind: 'lightweight', corrected: false, reason: 'missing_proposal_lightweight' };
  }
  if (localRouterEnabled) {
    const classified = classifyTaskIntent(input.userText, {
      userId: input.userId,
      model: input.intentModel,
      ...input.intentThresholds,
      p3Flags: input.p3Flags,
    });
    if (classified.intent === 'chitchat') {
      return { kind: 'lightweight', corrected: false, reason: 'local_intent_chitchat' };
    }
    if (classified.intent === 'task') {
      return { kind: 'task', corrected: false, reason: 'local_intent_task' };
    }
  }
  return { kind: 'task', corrected: false, reason: 'missing_proposal_task' };
}

export type FirstRoundContextReason =
  | 'lightweight_turn'
  | 'joint_v1_deferred_retrieval'
  | 'reuse_existing_binding';

export interface FirstRoundKstarContextDecision {
  /** Whether pre-first-request automatic KSTAR retrieval runs (always false post-cutover). */
  prefetch: boolean;
  /** Whether a new knowledge query should be issued before the first dispatch. */
  queryBeforeFirstDispatch: boolean;
  reason: FirstRoundContextReason;
}

/**
 * Decide what KSTAR context the first request gets.
 *
 * - A lightweight exchange never triggers KSTAR retrieval or the learning model.
 * - `joint-v1` never blocks the first dispatch on new retrieval: a still-valid
 *   binding is reused, otherwise retrieval happens in the loop as a tool.
 */
export function decideFirstRoundKstarContext(input: {
  executionRoute?: ExecutionRoute;
  turn: RouteTurnKind;
  hasValidBinding: boolean;
}): FirstRoundKstarContextDecision {
  if (input.turn === 'lightweight') {
    return { prefetch: false, queryBeforeFirstDispatch: false, reason: 'lightweight_turn' };
  }
  if (input.hasValidBinding) {
    return { prefetch: false, queryBeforeFirstDispatch: false, reason: 'reuse_existing_binding' };
  }
  return { prefetch: false, queryBeforeFirstDispatch: false, reason: 'joint_v1_deferred_retrieval' };
}

export interface TurnRecallPrefetchDecision {
  /** Whether pre-dispatch automatic Recall prefetch runs (skipped/deferred under joint-v1). */
  prefetch: boolean;
  turn: RouteTurnKind;
  executionRoute: ExecutionRoute;
  reason: RouteReasonCode | 'joint_v1_deferred_retrieval';
}

/**
 * One decision for the Commander turn's pre-dispatch Recall prefetch.
 *
 * - A lightweight exchange (greeting/thanks only, no attachment, not
 *   multi-step) skips retrieval altogether: a greeting needs no cognition, and
 *   the prefetch is the dominant pre-dispatch cost.
 * - All task turns defer automatic prefetch under `joint-v1` (D02=A): the
 *   first dispatch goes out immediately and the in-loop query tools retrieve.
 */
export function decideTurnRecallPrefetch(input: {
  userId?: string;
  executionRoute?: ExecutionRoute;
  entry: RouteEntry;
  userText: string;
  attachmentKinds?: readonly string[];
  proposal?: RouteProposal | null;
  p3Flags?: Partial<P3FeatureFlags>;
  intentModel?: IntentClassifierModel | null;
  intentThresholds?: { highThreshold?: number; lowThreshold?: number };
}): TurnRecallPrefetchDecision {
  const decision = validateRouteProposal({
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    ...(input.proposal !== undefined ? { proposal: input.proposal } : {}),
    entry: input.entry,
    userText: input.userText,
    ...(input.attachmentKinds ? { attachmentKinds: input.attachmentKinds } : {}),
    ...(input.p3Flags !== undefined ? { p3Flags: input.p3Flags } : {}),
    ...(input.intentModel !== undefined ? { intentModel: input.intentModel } : {}),
    ...(input.intentThresholds !== undefined ? { intentThresholds: input.intentThresholds } : {}),
  });
  if (decision.kind === 'lightweight') {
    return {
      prefetch: false,
      turn: decision.kind,
      executionRoute: 'joint-v1',
      reason: decision.reason,
    };
  }
  return {
    prefetch: false,
    turn: decision.kind,
    executionRoute: 'joint-v1',
    reason: 'joint_v1_deferred_retrieval',
  };
}

/** The learning/formation model is never started for a lightweight exchange. */
export function shouldRunLearningModel(turn: RouteTurnKind): boolean {
  return turn === 'task';
}
