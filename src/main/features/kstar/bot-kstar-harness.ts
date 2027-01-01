/**
 * BotKstarHarness — Engine-agnostic 5-hook KSTAR host controller for BOT edition.
 *
 * Wraps BOTH execution tracks identically:
 *   - Interactive / multi-BOT collaboration track (`group_chat/bus.ts`)
 *   - Isolated native Worker track (`cogseed_backend/runtime-controller.ts`:
 *     Routines, native continuations, direct forms, delegated children)
 *
 * Lifecycle hooks:
 *   1. `beforeTurn()`   — Evaluates `learningPolicy`; auto-opens envelopes for
 *                         Routines and Delegated tasks; stays zero-overhead for
 *                         casual interactive Q&A.
 *   2. `onForecast()`   — One-step open + write-once `R_hat` freeze when the
 *                         model calls `kstar_forecast` (no 5-step ceremony).
 *   3. `beforeTool()`   — Deterministic host auto-escalation on BOTH tracks when
 *                         any substantive tool runs before an envelope is open.
 *   4. `afterTool()`    — Records host-verified tool receipts, L2 ontology reads,
 *                         skill invocations, and verified write receipts.
 *   5. `checkTerminal()` + `afterTurn()` — Objective evidence grading (never
 *                         prose-only), single-envelope closure, and detached
 *                         async BOT review scheduling.
 */
import { createLogger } from '../../logger';
import { nowIso, safeId } from '../../storage';
import { readCurrentSkillVersionSync } from '../skills/version-store';
import { isTaskIndicatingTool } from './task-route';
import { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } from './envelope-store';
import type {
  BotKstarDirectWriteReceipt,
  BotKstarEngineTrack,
  BotKstarForecastLedger,
  BotKstarInvokedSkillReceipt,
  BotKstarLearningPolicy,
  BotKstarMilestoneReceipt,
  BotKstarOpenSource,
  BotKstarScriptExecutionReceipt,
  BotKstarTerminalStatus,
  BotKstarTerminalVerdict,
  BotKstarToolReceipt,
  BotKstarTriggerKind,
  BotTaskKstarEnvelopeRecord,
} from './envelope-types';

const log = createLogger('kstar.bot-harness');

const ONTOLOGY_READ_TOOLS = new Set(['cognition_ontology_query', 'ontology_task_query', 'read_cognition_status']);
const PRE_TASK_READ_ONLY_TOOLS = new Set([
  'cognition_ontology_query',
  'ontology_task_query',
  'search_ability_assets',
  'search_mate_kb',
  'read_mate_kb',
  'read_cognition_status',
  'list_connector_tools',
]);
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'office_create', 'office_edit', 'create_artifact', 'publish_outputs']);
const DIRECT_WRITE_TOOLS = new Set(['edit_cognition', 'skill_manage']);

export interface BotKstarHarnessInput {
  userId: string;
  /** Primary identity: `cogseedTaskId` when available, else `rootRunId`. */
  envelopeId: string;
  botId?: string;
  spaceId?: string;
  conversationId?: string;
  cogseedTaskId?: string;
  rootRunId?: string;
  turnId?: string;
  parentEnvelopeId?: string;
  engineTrack: BotKstarEngineTrack;
  triggerKind: BotKstarTriggerKind;
  learningPolicy: BotKstarLearningPolicy;
  learningDeniedReason?: string;
  title?: string;
  goalText: string;
  sourceMessageId?: string;
  ontologyDocIds?: string[];
  l1RuleIds?: string[];
  skillCatalogIds?: string[];
  legacyTaskId?: string;
  legacyRequirementId?: string;
}

export interface BotKstarForecastHookInput {
  forecastId?: string;
  summary: string;
  acceptanceSignals: string[];
  plannedAssets?: string[];
}

export interface BotKstarAfterToolInput {
  id?: string;
  name: string;
  status: 'ok' | 'error' | 'cancelled';
  summary?: string;
  writtenPath?: string;
  ontologyRef?: string;
  skillId?: string;
  skillVersion?: string;
  scriptExecution?: BotKstarScriptExecutionReceipt;
  directWrite?: BotKstarDirectWriteReceipt;
}

export interface BotKstarAfterTurnInput {
  finalStatus: BotKstarTerminalStatus;
  finalText?: string;
  failureCode?: string;
  replyMessageId?: string;
  durationMs?: number;
  producedFiles?: string[];
  writeReceipts?: string[];
  milestoneResults?: BotKstarMilestoneReceipt[];
  l1RuleIds?: string[];
  l2ReadRefs?: string[];
  invokedSkills?: BotKstarInvokedSkillReceipt[];
  scriptExecutions?: BotKstarScriptExecutionReceipt[];
  directWrites?: BotKstarDirectWriteReceipt[];
  toolCalls?: BotKstarToolReceipt[];
  legacyTaskId?: string;
  legacyRequirementId?: string;
  legacyEpisodeId?: string;
  skipAsyncReview?: boolean;
}

export interface BotKstarInlineConfirmDescriptor {
  envelopeId: string;
  botId?: string;
  title: string;
  verdict: BotKstarTerminalVerdict['verdict'];
  status: 'pending' | 'met' | 'missed' | 'skipped';
}

export interface BotKstarAfterTurnResult {
  envelope: BotTaskKstarEnvelopeRecord;
  inlineConfirm?: BotKstarInlineConfirmDescriptor;
}

export interface BotKstarHarness {
  readonly envelopeId: string;
  readonly learningPolicy: BotKstarLearningPolicy;
  isOpen(): boolean;
  beforeTurn(): Promise<BotTaskKstarEnvelopeRecord | null>;
  onForecast(input: BotKstarForecastHookInput): Promise<BotTaskKstarEnvelopeRecord | null>;
  beforeTool(toolName: string, summary?: string): Promise<{ escalated: boolean; open: boolean }>;
  afterTool(input: BotKstarAfterToolInput): void;
  markExplicitOpen(refs?: { legacyTaskId?: string; legacyRequirementId?: string }): Promise<BotTaskKstarEnvelopeRecord | null>;
  checkTerminal(input: Pick<BotKstarAfterTurnInput, 'finalStatus' | 'producedFiles' | 'writeReceipts' | 'milestoneResults'>): BotKstarTerminalVerdict;
  afterTurn(input: BotKstarAfterTurnInput): Promise<BotKstarAfterTurnResult | null>;
}

function deriveTitle(title: string | undefined, goalText: string): string {
  const raw = (title || goalText || '').replace(/\s+/g, ' ').trim();
  if (!raw) return 'BOT 任务';
  return raw.length > 80 ? `${raw.slice(0, 77)}...` : raw;
}

function enrichInvokedSkillVersion(
  userId: string,
  receipt: BotKstarInvokedSkillReceipt,
): BotKstarInvokedSkillReceipt {
  if (receipt.version || !receipt.skillId) return receipt;
  const current = readCurrentSkillVersionSync(userId, receipt.skillId);
  if (!current.version) return receipt;
  return {
    ...receipt,
    version: current.version,
    ...(current.revisionId && !receipt.revisionId ? { revisionId: current.revisionId } : {}),
  };
}

export function createBotKstarHarness(input: BotKstarHarnessInput): BotKstarHarness {
  const validId = safeId(input.envelopeId);
  let opened = false;
  let openPromise: Promise<BotTaskKstarEnvelopeRecord | null> | null = null;
  let frozenForecast: BotKstarForecastLedger | undefined;
  let legacyTaskId = input.legacyTaskId;
  let legacyRequirementId = input.legacyRequirementId;
  let replanCount = 0;

  const toolCalls: BotKstarToolReceipt[] = [];
  const scriptExecutions: BotKstarScriptExecutionReceipt[] = [];
  const writeReceipts = new Set<string>();
  const producedFiles = new Set<string>();
  const l2ReadRefs = new Set<string>();
  const invokedSkills: BotKstarInvokedSkillReceipt[] = [];
  const directWrites: BotKstarDirectWriteReceipt[] = [];

  const title = deriveTitle(input.title, input.goalText);
  const goalText = (input.goalText || title).replace(/\s+/g, ' ').trim().slice(0, 4_000);

  async function ensureOpened(
    openSource: BotKstarOpenSource,
    forecast?: BotKstarForecastLedger,
  ): Promise<BotTaskKstarEnvelopeRecord | null> {
    if (!validId || input.learningPolicy === 'denied') return null;
    if (forecast && (!frozenForecast || (frozenForecast.source === 'host_auto' && forecast.source === 'model_forecast'))) {
      frozenForecast = forecast;
    }
    if (opened) {
      if (forecast) {
        return updateBotKstarEnvelope(input.userId, input.envelopeId, (current) => {
          const canUpgrade = !current.forecast
            || (current.forecast.source === 'host_auto' && forecast.source === 'model_forecast');
          return {
            ...current,
            forecast: canUpgrade ? forecast : current.forecast,
            ...(canUpgrade && forecast.source === 'model_forecast' ? { openSource: 'forecast_tool' as const } : {}),
            phase: current.phase === 'open' ? 'executing' : current.phase,
            ...(legacyTaskId && !current.legacyTaskId ? { legacyTaskId } : {}),
            ...(legacyRequirementId && !current.legacyRequirementId ? { legacyRequirementId } : {}),
          };
        }).catch(() => null);
      }
      return null;
    }
    const hadInflightOpen = Boolean(openPromise);
    if (!openPromise) {
      openPromise = (async () => {
        try {
          const { envelope } = await openOrGetBotKstarEnvelope(input.userId, {
            id: input.envelopeId,
            botId: input.botId,
            spaceId: input.spaceId,
            conversationId: input.conversationId,
            cogseedTaskId: input.cogseedTaskId,
            rootRunId: input.rootRunId,
            turnId: input.turnId,
            parentEnvelopeId: input.parentEnvelopeId,
            engineTrack: input.engineTrack,
            triggerKind: input.triggerKind,
            learningPolicy: input.learningPolicy,
            learningDeniedReason: input.learningDeniedReason,
            openSource,
            title,
            goalText,
            sourceMessageId: input.sourceMessageId,
            knowledge: {
              ontologyDocIds: input.ontologyDocIds ?? [],
              l1RuleIds: input.l1RuleIds ?? [],
              skillCatalogIds: input.skillCatalogIds ?? [],
            },
            forecast: frozenForecast,
            legacyTaskId,
            legacyRequirementId,
          });
          opened = true;
          if (envelope.forecast && !frozenForecast) frozenForecast = envelope.forecast;
          return envelope;
        } catch (error) {
          log.warn('bot kstar envelope open degraded', {
            userId: input.userId,
            envelopeId: input.envelopeId,
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        } finally {
          openPromise = null;
        }
      })();
    }
    const result = await openPromise;
    // If a model_forecast arrived while an earlier host_auto open was in-flight,
    // persist the forecast upgrade immediately after open completes.
    if (
      hadInflightOpen
      && opened
      && forecast?.source === 'model_forecast'
      && result?.forecast?.source !== 'model_forecast'
    ) {
      return updateBotKstarEnvelope(input.userId, input.envelopeId, (current) => {
        const canUpgrade = !current.forecast
          || (current.forecast.source === 'host_auto' && forecast.source === 'model_forecast');
        return {
          ...current,
          forecast: canUpgrade ? forecast : current.forecast,
          ...(canUpgrade ? { openSource: 'forecast_tool' as const } : {}),
          phase: current.phase === 'open' ? 'executing' : current.phase,
        };
      }).catch(() => result);
    }
    return result;
  }

  function checkTerminal(
    term: Pick<BotKstarAfterTurnInput, 'finalStatus' | 'producedFiles' | 'writeReceipts' | 'milestoneResults'>,
  ): BotKstarTerminalVerdict {
    const reasons: string[] = [];
    const allProduced = new Set<string>([...producedFiles, ...(term.producedFiles || [])]);
    const allWrites = new Set<string>([...writeReceipts, ...(term.writeReceipts || [])]);
    const failedTools = toolCalls.filter((call) => call.status === 'error');
    const milestones = term.milestoneResults || [];
    const unmetMilestones = milestones.filter((m) => !m.met);

    if (term.finalStatus === 'failed' || term.finalStatus === 'timed_out') {
      reasons.push(`terminal_status:${term.finalStatus}`);
      if (failedTools.length) reasons.push(`failed_tools:${failedTools.length}`);
      return { verdict: 'not_met', reasons, checkedAt: nowIso(), replanCount };
    }
    if (term.finalStatus === 'cancelled') {
      reasons.push('terminal_status:cancelled');
      return { verdict: 'unknown', reasons, checkedAt: nowIso(), replanCount };
    }
    if (term.finalStatus === 'waiting_user') {
      reasons.push('waiting_user_input');
      return { verdict: 'partial', reasons, checkedAt: nowIso(), replanCount };
    }
    if (unmetMilestones.length) {
      reasons.push(`unmet_milestones:${unmetMilestones.length}`);
      return { verdict: 'partial', reasons, checkedAt: nowIso(), replanCount };
    }

    const hasObjectiveArtifacts = allProduced.size > 0 || allWrites.size > 0 || milestones.length > 0;
    const hasSuccessfulSubstantiveTools = toolCalls.some((call) => call.substantive && call.status === 'ok');

    if (failedTools.length > 0 && !hasObjectiveArtifacts && !hasSuccessfulSubstantiveTools) {
      reasons.push(`failed_tools:${failedTools.length}`);
      return { verdict: 'not_met', reasons, checkedAt: nowIso(), replanCount };
    }
    if (failedTools.length > 0) {
      reasons.push(`recovered_after_tool_errors:${failedTools.length}`);
      if (hasObjectiveArtifacts) reasons.push(`verified_artifacts:${allProduced.size || allWrites.size}`);
      return { verdict: 'partial', reasons, checkedAt: nowIso(), replanCount };
    }
    if (hasObjectiveArtifacts) {
      reasons.push(`verified_artifacts:${allProduced.size || allWrites.size || milestones.length}`);
      return { verdict: 'met', reasons, checkedAt: nowIso(), replanCount };
    }
    if (hasSuccessfulSubstantiveTools) {
      reasons.push(`verified_tool_calls:${toolCalls.filter((c) => c.substantive && c.status === 'ok').length}`);
      return { verdict: 'met', reasons, checkedAt: nowIso(), replanCount };
    }
    reasons.push('no_objective_tool_or_artifact_evidence');
    return { verdict: 'unknown', reasons, checkedAt: nowIso(), replanCount };
  }

  return {
    envelopeId: input.envelopeId,
    learningPolicy: input.learningPolicy,

    isOpen(): boolean {
      return opened;
    },

    async beforeTurn(): Promise<BotTaskKstarEnvelopeRecord | null> {
      if (input.learningPolicy === 'denied') return null;
      // Routines and explicit delegated tasks have unambiguous task boundaries:
      // auto-open immediately with zero model ceremony required.
      if (input.triggerKind === 'routine' || input.triggerKind === 'delegated') {
        const autoForecast: BotKstarForecastLedger = {
          summary: goalText,
          acceptanceSignals: [],
          frozenAt: nowIso(),
          source: 'host_auto',
        };
        return ensureOpened('before_turn_auto', autoForecast);
      }
      return null;
    },

    async onForecast(forecastInput: BotKstarForecastHookInput): Promise<BotTaskKstarEnvelopeRecord | null> {
      if (input.learningPolicy === 'denied') return null;
      const forecast: BotKstarForecastLedger = {
        ...(forecastInput.forecastId ? { forecastId: forecastInput.forecastId } : {}),
        summary: (forecastInput.summary || goalText).slice(0, 4_000),
        acceptanceSignals: forecastInput.acceptanceSignals.slice(0, 24),
        ...(forecastInput.plannedAssets?.length ? { plannedAssets: forecastInput.plannedAssets.slice(0, 32) } : {}),
        frozenAt: nowIso(),
        source: 'model_forecast',
      };
      if (frozenForecast && frozenForecast.source === 'model_forecast') {
        replanCount += 1;
      }
      return ensureOpened('forecast_tool', forecast);
    },

    async beforeTool(toolName: string, _summary?: string): Promise<{ escalated: boolean; open: boolean }> {
      if (input.learningPolicy === 'denied') return { escalated: false, open: false };
      if (PRE_TASK_READ_ONLY_TOOLS.has(toolName) || !isTaskIndicatingTool(toolName)) {
        return { escalated: false, open: opened };
      }
      if (opened) return { escalated: false, open: true };
      const autoForecast: BotKstarForecastLedger = {
        summary: goalText,
        acceptanceSignals: [],
        frozenAt: nowIso(),
        source: 'host_auto',
      };
      const env = await ensureOpened('before_tool_escalation', autoForecast);
      return { escalated: Boolean(env), open: opened };
    },

    afterTool(receipt: BotKstarAfterToolInput): void {
      const at = nowIso();
      const substantive = isTaskIndicatingTool(receipt.name);
      toolCalls.push({
        ...(receipt.id ? { id: receipt.id } : {}),
        name: receipt.name,
        status: receipt.status,
        substantive,
        ...(receipt.summary ? { summary: receipt.summary.slice(0, 300) } : {}),
        at,
      });
      if (receipt.writtenPath && receipt.status === 'ok') {
        writeReceipts.add(receipt.writtenPath);
        if (WRITE_TOOLS.has(receipt.name)) producedFiles.add(receipt.writtenPath);
      }
      if (receipt.ontologyRef && ONTOLOGY_READ_TOOLS.has(receipt.name)) {
        l2ReadRefs.add(receipt.ontologyRef);
      }
      if (receipt.skillId) {
        invokedSkills.push(enrichInvokedSkillVersion(input.userId, {
          skillId: receipt.skillId,
          ...(receipt.skillVersion ? { version: receipt.skillVersion } : {}),
          status: receipt.status === 'error' ? 'error' : 'ok',
          at,
        }));
      }
      if (receipt.scriptExecution) {
        scriptExecutions.push(receipt.scriptExecution);
        if (!receipt.skillId && receipt.scriptExecution.skillId) {
          invokedSkills.push(enrichInvokedSkillVersion(input.userId, {
            skillId: receipt.scriptExecution.skillId,
            status: receipt.scriptExecution.status === 'ok' ? 'ok' : 'error',
            at,
          }));
        }
      }
      if (receipt.directWrite && DIRECT_WRITE_TOOLS.has(receipt.name)) {
        directWrites.push(receipt.directWrite);
      }
    },

    async markExplicitOpen(refs?: { legacyTaskId?: string; legacyRequirementId?: string }): Promise<BotTaskKstarEnvelopeRecord | null> {
      if (refs?.legacyTaskId) legacyTaskId = refs.legacyTaskId;
      if (refs?.legacyRequirementId) legacyRequirementId = refs.legacyRequirementId;
      return ensureOpened('explicit_tool');
    },

    checkTerminal,

    async afterTurn(afterInput: BotKstarAfterTurnInput): Promise<BotKstarAfterTurnResult | null> {
      if (input.learningPolicy === 'denied') return null;
      if (afterInput.legacyTaskId) legacyTaskId = afterInput.legacyTaskId;
      if (afterInput.legacyRequirementId) legacyRequirementId = afterInput.legacyRequirementId;

      // If any substantive tools or produced deliverables happened on a turn
      // whose pre-tool hook wasn't fired (e.g. legacy CLI or external tool),
      // lazily ensure the envelope exists before closing.
      const incomingCalls = afterInput.toolCalls || [];
      if (incomingCalls.length) {
        for (const call of incomingCalls) {
          toolCalls.push(call);
        }
      }
      const hasSubstantiveEvidence =
        opened
        || producedFiles.size > 0
        || invokedSkills.length > 0
        || scriptExecutions.length > 0
        || directWrites.length > 0
        || (afterInput.producedFiles?.length ?? 0) > 0
        || (afterInput.invokedSkills?.length ?? 0) > 0
        || (afterInput.scriptExecutions?.length ?? 0) > 0
        || (afterInput.directWrites?.length ?? 0) > 0
        || toolCalls.some((c) => c.substantive);

      if (!hasSubstantiveEvidence) return null;
      if (!opened) {
        await ensureOpened('before_tool_escalation', {
          summary: goalText,
          acceptanceSignals: [],
          frozenAt: nowIso(),
          source: 'host_auto',
        });
      }
      if (!opened) return null;

      const verdict = checkTerminal(afterInput);
      const closedAt = nowIso();
      const phase = afterInput.finalStatus === 'cancelled' && toolCalls.length === 0
        ? 'abandoned'
        : afterInput.finalStatus === 'waiting_user'
          ? 'executing'
          : 'closed';
      const showInlineConfirm =
        phase === 'closed'
        && input.triggerKind === 'interactive'
        && (afterInput.finalStatus === 'completed' || afterInput.finalStatus === 'failed');

      const pendingSkills = [...invokedSkills, ...(afterInput.invokedSkills || [])]
        .map((skill) => enrichInvokedSkillVersion(input.userId, skill));
      const pendingScriptExecutions = [...scriptExecutions, ...(afterInput.scriptExecutions || [])];
      const pendingDirectWrites = [...directWrites, ...(afterInput.directWrites || [])];
      const pendingToolCalls = [...toolCalls];

      const updated = await updateBotKstarEnvelope(input.userId, input.envelopeId, (current) => {
        const mergedSkills = [...current.knowledge.invokedSkills, ...pendingSkills];
        const skillMap = new Map<string, BotKstarInvokedSkillReceipt>();
        for (const row of mergedSkills) {
          const key = `${row.skillId}:${row.version || ''}`;
          const prev = skillMap.get(key);
          // Preserve error status if any invocation of this skill version failed.
          if (!prev) skillMap.set(key, row);
          else if (prev.status === 'error' && row.status !== 'error') {
            skillMap.set(key, { ...row, status: 'error' });
          } else {
            skillMap.set(key, row);
          }
        }
        const dedupSkills = [...skillMap.values()];
        const mergedScripts = [...(current.evidence.scriptExecutions || []), ...pendingScriptExecutions];
        const seenScripts = new Set<string>();
        const dedupScripts: BotKstarScriptExecutionReceipt[] = [];
        for (const item of mergedScripts) {
          const key = JSON.stringify([
            item.skillId,
            item.script,
            item.argsSummary ?? '',
            item.status,
            item.exitCode ?? '',
            item.stderrExcerpt ?? '',
            item.stdoutExcerpt ?? '',
            item.durationMs ?? '',
            item.at,
          ]);
          if (seenScripts.has(key)) continue;
          seenScripts.add(key);
          dedupScripts.push(item);
        }
        const boundedScripts = dedupScripts.slice(-32);
        const mergedDirectWrites = [...current.knowledge.directWrites, ...pendingDirectWrites];
        const dedupDirectWrites = [...new Map(
          mergedDirectWrites.map((w) => [`${w.target}:${w.refId}:${w.version ?? ''}`, w]),
        ).values()];
        const seenTools = new Set(
          current.evidence.toolCalls.map((c) => c.id || `${c.name}:${c.status}:${c.at}`),
        );
        const addedToolCalls = pendingToolCalls.filter((c) => {
          const key = c.id || `${c.name}:${c.status}:${c.at}`;
          if (seenTools.has(key)) return false;
          seenTools.add(key);
          return true;
        });
        const { failureCode: existingFailureCode, ...baseEvidence } = current.evidence;
        const resolvedFailureCode = afterInput.failureCode
          ? afterInput.failureCode.slice(0, 160)
          : afterInput.finalStatus === 'completed'
            ? undefined
            : existingFailureCode;
        return {
          ...current,
          ...(input.turnId && safeId(input.turnId)
            ? { turnIds: [...(current.turnIds || []), input.turnId] }
            : {}),
          phase,
          ...(afterInput.replyMessageId && safeId(afterInput.replyMessageId)
            ? { replyMessageId: afterInput.replyMessageId }
            : {}),
          ...(legacyTaskId && !current.legacyTaskId ? { legacyTaskId } : {}),
          ...(legacyRequirementId && !current.legacyRequirementId ? { legacyRequirementId } : {}),
          ...(afterInput.legacyEpisodeId && safeId(afterInput.legacyEpisodeId) && !current.legacyEpisodeId
            ? { legacyEpisodeId: afterInput.legacyEpisodeId }
            : {}),
          knowledge: {
            ...current.knowledge,
            l1RuleIds: [...current.knowledge.l1RuleIds, ...(afterInput.l1RuleIds || [])],
            l2ReadRefs: [...current.knowledge.l2ReadRefs, ...l2ReadRefs, ...(afterInput.l2ReadRefs || [])],
            invokedSkills: dedupSkills,
            directWrites: dedupDirectWrites,
          },
          evidence: {
            ...baseEvidence,
            toolCalls: [...current.evidence.toolCalls, ...addedToolCalls],
            ...(boundedScripts.length ? { scriptExecutions: boundedScripts } : {}),
            producedFiles: [...current.evidence.producedFiles, ...producedFiles, ...(afterInput.producedFiles || [])],
            writeReceipts: [...current.evidence.writeReceipts, ...writeReceipts, ...(afterInput.writeReceipts || [])],
            milestoneResults: afterInput.milestoneResults?.length
              ? afterInput.milestoneResults
              : current.evidence.milestoneResults,
            finalStatus: afterInput.finalStatus,
            ...(afterInput.finalText ? { finalText: afterInput.finalText.slice(0, 4_000) } : {}),
            ...(resolvedFailureCode ? { failureCode: resolvedFailureCode } : {}),
            ...(afterInput.durationMs !== undefined ? { durationMs: afterInput.durationMs } : {}),
          },
          terminalVerdict: verdict,
          ...(showInlineConfirm && !current.userConfirmation
            ? {
              userConfirmation: {
                status: 'pending' as const,
                ...(input.botId ? { actorBotId: input.botId } : {}),
              },
            }
            : {}),
          ...(phase === 'closed' ? {
            review: current.review ?? { status: 'pending', updatedAt: closedAt },
            closedAt,
          } : {}),
        };
      }).catch((error) => {
        log.warn('bot kstar envelope close degraded', {
          userId: input.userId,
          envelopeId: input.envelopeId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });

      if (!updated) return null;

      // Schedule detached async review without blocking the reply.
      if (phase === 'closed' && !afterInput.skipAsyncReview) {
        void import('./bot-kstar-review')
          .then((mod) => mod.scheduleBotEnvelopeReview?.(input.userId, updated.id))
          .catch(() => undefined);
      }

      const inlineConfirm: BotKstarInlineConfirmDescriptor | undefined =
        showInlineConfirm && updated.userConfirmation
          ? {
            envelopeId: updated.id,
            ...(updated.botId ? { botId: updated.botId } : {}),
            title: updated.title,
            verdict: verdict.verdict,
            status: updated.userConfirmation.status,
          }
          : undefined;

      return { envelope: updated, ...(inlineConfirm ? { inlineConfirm } : {}) };
    },
  };
}
