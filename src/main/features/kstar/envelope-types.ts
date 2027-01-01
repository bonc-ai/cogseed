/**
 * BotTaskKstarEnvelope — BOT-native single KSTAR task ledger.
 *
 * Anchored 1:1 to a BOT task identity (`cogseedTaskId` or root `runId`) rather
 * than a conversation id, carrying first-class `botId`, `spaceId`, trigger
 * kind, learning policy, knowledge usage, frozen forecast (`R_hat`), host-
 * verified realized evidence (`A/R`), terminal verdict, inline user
 * confirmation, and review/proposal pointers.
 */
import type { KstarAttribution, KstarJsonRecord, KstarOutcome } from './types';

export type BotKstarTriggerKind = 'interactive' | 'routine' | 'delegated';
export type BotKstarLearningPolicy = 'allowed' | 'denied';
export type BotKstarEngineTrack = 'group-chat' | 'cogseed-native' | 'local-cli';
export type BotKstarOpenSource =
  | 'before_turn_auto'
  | 'forecast_tool'
  | 'before_tool_escalation'
  | 'explicit_tool';
export type BotKstarEnvelopePhase = 'open' | 'executing' | 'closed' | 'abandoned';
export type BotKstarTerminalStatus = 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'waiting_user';
export type BotKstarUserVerdict = 'pending' | 'met' | 'missed' | 'skipped';
export type BotKstarAttributionScope = 'global' | 'space' | 'bot' | 'skill';

export interface BotKstarInvokedSkillReceipt {
  skillId: string;
  version?: string;
  revisionId?: string;
  status?: 'ok' | 'error';
  at: string;
}

export interface BotKstarDirectWriteReceipt {
  target: 'ontology' | 'skill';
  refId: string;
  version?: number;
  summary?: string;
  at: string;
}

export interface BotKstarKnowledgeLedger {
  ontologyDocIds: string[];
  l1RuleIds: string[];
  l2ReadRefs: string[];
  skillCatalogIds: string[];
  invokedSkills: BotKstarInvokedSkillReceipt[];
  directWrites: BotKstarDirectWriteReceipt[];
}

export interface BotKstarForecastLedger {
  forecastId?: string;
  summary: string;
  acceptanceSignals: string[];
  plannedAssets?: string[];
  frozenAt: string;
  source: 'model_forecast' | 'host_auto';
}

export interface BotKstarToolReceipt {
  id?: string;
  name: string;
  status: 'ok' | 'error' | 'cancelled';
  substantive?: boolean;
  summary?: string;
  at: string;
}

export interface BotKstarMilestoneReceipt {
  id: string;
  goal?: string;
  met: boolean;
  evidence?: string;
}

export interface BotKstarScriptExecutionReceipt {
  skillId: string;
  script: string;
  argsSummary?: string;
  status: 'ok' | 'error' | 'timed_out';
  exitCode?: number;
  stderrExcerpt?: string;
  stdoutExcerpt?: string;
  durationMs?: number;
  at: string;
}

export interface BotKstarEvidenceLedger {
  toolCalls: BotKstarToolReceipt[];
  scriptExecutions?: BotKstarScriptExecutionReceipt[];
  producedFiles: string[];
  writeReceipts: string[];
  milestoneResults: BotKstarMilestoneReceipt[];
  userCorrections: string[];
  finalStatus?: BotKstarTerminalStatus;
  finalText?: string;
  failureCode?: string;
  durationMs?: number;
}

export interface BotKstarTerminalVerdict {
  verdict: 'met' | 'partial' | 'not_met' | 'unknown';
  reasons: string[];
  checkedAt: string;
  replanCount: number;
}

export interface BotKstarUserConfirmation {
  status: BotKstarUserVerdict;
  note?: string;
  actorBotId?: string;
  decidedAt?: string;
}

export interface BotKstarEnvelopeReview {
  reviewId?: string;
  status: 'pending' | 'completed' | 'held' | 'skipped';
  outcome?: KstarOutcome;
  attribution?: KstarAttribution;
  attributionScope?: BotKstarAttributionScope;
  targetBotId?: string;
  targetSpaceId?: string;
  targetSkillId?: string;
  expectedResult?: string;
  actualResult?: string;
  reason?: string;
  lesson?: string;
  confidence?: number;
  evidenceGrade?: 'hard' | 'soft';
  recurrenceCount?: number;
  heldReason?: string;
  updatedAt: string;
}

export interface BotTaskKstarEnvelopeRecord extends KstarJsonRecord {
  schemaVersion: 1;
  /** Primary identity: `cogseedTaskId` when present, else `rootRunId`. */
  id: string;
  botId?: string;
  spaceId?: string;
  conversationId?: string;
  cogseedTaskId?: string;
  rootRunId?: string;
  /** Group-chat actor turn ids associated with this envelope (used to deduplicate RunTrace & read receipts). */
  turnIds?: string[];
  parentEnvelopeId?: string;
  engineTrack: BotKstarEngineTrack;
  triggerKind: BotKstarTriggerKind;
  learningPolicy: BotKstarLearningPolicy;
  learningDeniedReason?: string;
  phase: BotKstarEnvelopePhase;
  openSource?: BotKstarOpenSource;
  title: string;
  goalText: string;
  sourceMessageId?: string;
  replyMessageId?: string;
  knowledge: BotKstarKnowledgeLedger;
  forecast?: BotKstarForecastLedger;
  evidence: BotKstarEvidenceLedger;
  terminalVerdict?: BotKstarTerminalVerdict;
  userConfirmation?: BotKstarUserConfirmation;
  review?: BotKstarEnvelopeReview;
  proposalIds?: string[];
  /** Compatibility references for co-existing legacy KSTAR tables during cutover. */
  legacyTaskId?: string;
  legacyRequirementId?: string;
  legacyEpisodeId?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

export interface OpenBotKstarEnvelopeInput {
  id: string;
  botId?: string;
  spaceId?: string;
  conversationId?: string;
  cogseedTaskId?: string;
  rootRunId?: string;
  turnId?: string;
  turnIds?: string[];
  parentEnvelopeId?: string;
  engineTrack: BotKstarEngineTrack;
  triggerKind: BotKstarTriggerKind;
  learningPolicy?: BotKstarLearningPolicy;
  learningDeniedReason?: string;
  openSource?: BotKstarOpenSource;
  title: string;
  goalText: string;
  sourceMessageId?: string;
  knowledge?: Partial<BotKstarKnowledgeLedger>;
  forecast?: BotKstarForecastLedger;
  legacyTaskId?: string;
  legacyRequirementId?: string;
}

export interface ListBotKstarEnvelopesFilter {
  botId?: string;
  spaceId?: string;
  conversationId?: string;
  triggerKind?: BotKstarTriggerKind;
  phase?: BotKstarEnvelopePhase;
  limit?: number;
}
