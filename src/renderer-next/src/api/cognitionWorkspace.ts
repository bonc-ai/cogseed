import { z } from 'zod';
import { invokeContract } from './bridge';
import { listSkills } from './connections';

const scanPatchRow = z.object({
  key: z.string(),
  value: z.string().default(''),
  before: z.string().optional(),
  structured: z.boolean().optional(),
}).passthrough();

const scanRef = z.object({
  kind: z.string().optional(),
  title: z.string().optional(),
  version: z.number().optional(),
}).passthrough();

const sourceHistoryMessage = z.object({
  id: z.string(),
  from: z.string().optional(),
  text: z.string().optional(),
  ts: z.string().optional(),
  deleted_at: z.string().optional(),
}).passthrough();

const sourceHistory = z.object({
  conversation: z.object({
    conversation_id: z.string(),
    title: z.string().optional(),
  }).passthrough(),
  history: z.array(sourceHistoryMessage),
}).passthrough();

const scanProposal = z.object({
  action: z.string(),
  target: scanRef.optional(),
  mergeInto: scanRef.optional(),
  patch: z.array(scanPatchRow).optional(),
  skillPatch: z.object({
    file: z.string(),
    find: z.string().optional(),
    replace: z.string().optional(),
    content: z.string().optional(),
  }).passthrough().optional(),
  createRecord: z.object({
    kind: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    requirement: z.string().optional(),
    value: z.string().optional(),
  }).passthrough().optional(),
  evidenceCounts: z.object({
    conversations: z.number().default(0),
    reviews: z.number().default(0),
    usage: z.number().default(0),
    structural: z.number().default(0),
  }).optional(),
  evidenceLabels: z.array(z.string()).optional(),
  moduleTitle: z.string().optional(),
  targetRecordKind: z.string().optional(),
  evidenceItems: z.array(z.object({
    kind: z.string(),
    outcome: z.string().optional(),
    attribution: z.string().optional(),
    title: z.string().optional(),
    turns: z.number().nullable().optional(),
    text: z.string().optional(),
  }).passthrough()).optional(),
}).passthrough();

const inbox = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  detail: z.string().optional(),
  at: z.string().optional(),
  actions: z.array(z.string()).optional(),
  /** Candidate-backed governance rows. The candidate queue is the richer
   * source; this id lets the page avoid mirroring the same thing twice. */
  candidateId: z.string().optional(),
  urgency: z.string().optional(),
  assetIds: z.array(z.string()).optional(),
  findingCategory: z.string().optional(),
  scan: scanProposal.optional(),
});
// `claim` is the inbox-adapter's conflict tie-breaker (keep this side); it is
// already dispatched by `cognition.inbox.resolve`. The renderer only renders
// what the host advertises, so accepting it here does not add an action.
const inboxAction = z.enum(['approve', 'reject', 'ignore', 'claim']);
const skill = z.object({
  id: z.string(),
  title: z.string(),
  displayTitle: z.string().optional(),
  description: z.string(),
  version: z.string(),
  status: z.string(),
  source: z.string().optional(),
  includedAt: z.string().optional(),
  usage: z.object({
    count: z.number().default(0),
    lastAt: z.string().optional(),
    lastVersion: z.string().optional(),
  }).passthrough().optional(),
  versionSummary: z.object({
    count: z.number().default(0),
    current: z.string().optional(),
    lastAt: z.string().optional(),
  }).passthrough().optional(),
  reference: z.object({
    id: z.string(),
    versionPolicy: z.string().optional(),
    targetVersion: z.number().optional(),
  }).optional(),
}).passthrough();
const settings = z.object({
  enabled: z.boolean(),
  nightlyStart: z.string(),
  nightlyEnd: z.string(),
});
const run = z.object({
  runId: z.string(),
  trigger: z.enum(['nightly', 'manual', 'catchup']),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  aborted: z.boolean().optional(),
  interrupted: z.boolean().optional(),
  scanned: z.number(),
  evaluated: z.number(),
  skipped: z.number(),
  failed: z.number(),
  counts: z.object({
    conversations: z.number().optional(),
    candidates: z.number().optional(),
    findings: z.number().optional(),
    pending: z.number().optional(),
    awaiting: z.number().optional(),
  }).optional(),
});
const runItem = z.object({
  title: z.string(),
  outcome: z.string(),
  reasons: z.array(z.string()),
  at: z.string(),
  stage: z.enum(['conversation', 'inspection', 'evolution']).optional(),
  candidateIds: z.array(z.string()).optional(),
  findingKey: z.string().optional(),
  targets: z.array(z.object({
    kind: z.enum(['ontology', 'skill']),
    status: z.string(),
    candidateId: z.string().optional(),
    skillId: z.string().optional(),
  })).optional(),
});
const ok = z.literal(true);

/* ── Cognition growth candidates ─────────────────────────────────────────
 * `recall.candidates.list` with `view: 'activity-queue'` is the real candidate
 * queue used by the desktop cognition surface: it carries actionable and
 * processed records, the host-computed `capabilities`, formation provenance and
 * `activityExclusionReason`. Field shapes below are read from
 * `features/recall/candidate-service.ts` and `activity-projection.ts`; optional
 * fields keep one malformed legacy record from blanking the whole queue. */
const sourceRef = z.object({
  kind: z.string().optional(),
  id: z.string().optional(),
  subtype: z.string().optional(),
  taxonomyVersion: z.number().optional(),
  title: z.string().optional(),
  excerpt: z.string().optional(),
  degraded: z.boolean().optional(),
  reason: z.string().optional(),
  locator: z.object({
    conversationId: z.string(),
    messageId: z.string(),
    attachmentName: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

const growthCapabilities = z.object({
  canView: z.boolean().optional(),
  canEdit: z.boolean().optional(),
  canConfirm: z.boolean().optional(),
  canPromote: z.boolean().optional(),
  canDefer: z.boolean().optional(),
  canReject: z.boolean().optional(),
  canRetry: z.boolean().optional(),
  canContinueOntology: z.boolean().optional(),
  canBatchSelect: z.boolean().optional(),
  needsUserAction: z.boolean().optional(),
  countsAsPending: z.boolean().optional(),
  isSnoozed: z.boolean().optional(),
  isTerminal: z.boolean().optional(),
  displayState: z.string().optional(),
  eligibility: z.string().optional(),
  ineligibleReasons: z.array(z.string()).optional(),
  eligibilityAdvisories: z.array(z.string()).optional(),
  disabledReason: z.string().optional(),
  batchBlockedReason: z.string().optional(),
  kstarDraftApproval: z.boolean().optional(),
}).passthrough();

const growthCaptureProvenance = z.object({
  pipeline: z.string().optional(),
  captureId: z.string().optional(),
  messageIds: z.array(z.string()).optional(),
  extractionCompletedAt: z.string().optional(),
  sourceOrigin: z.object({
    version: z.literal(1),
    kind: z.literal('conversation_turn'),
    assistantId: z.string().min(1),
    workspaceId: z.string().min(1).nullable(),
    conversationId: z.string().min(1),
    projectId: z.string().min(1).optional(),
    runId: z.string().min(1),
    turnId: z.string().min(1),
    terminalMessageId: z.string().min(1),
  }).passthrough().optional(),
  valueJudgment: z.object({
    eligible: z.boolean().optional(),
    reason: z.string().optional(),
    judgedAt: z.string().optional(),
    evidence: z.array(z.object({
      messageId: z.string(),
      sourceId: z.string(),
      quote: z.string(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
}).passthrough();

const growthCandidate = z.object({
  id: z.string(),
  status: z.string(),
  judgment: z.string().optional(),
  value: z.string().optional(),
  summary: z.string().optional(),
  uncertainty: z.string().optional(),
  contentCategory: z.string().optional(),
  suggestedType: z.string().optional(),
  suggestedScope: z.string().optional(),
  suggestedAction: z.string().optional(),
  risk: z.string().optional(),
  applicableWhen: z.array(z.string()).optional(),
  forbiddenWhen: z.array(z.string()).optional(),
  proposalTarget: z.string().optional(),
  targetAssetId: z.string().optional(),
  targetVersionUsed: z.string().optional(),
  promotedAssetId: z.string().optional(),
  scopePolicy: z.record(z.unknown()).optional(),
  taskRunId: z.string().optional(),
  contentPurgedAt: z.string().optional(),
  failureCode: z.string().optional(),
  activityExclusionReason: z.string().optional(),
  statementIssues: z.array(z.string()).default([]),
  origin: z.string().optional(),
  learningSignal: z.unknown().optional(),
  learningProvenance: z.unknown().optional(),
  captureProvenance: growthCaptureProvenance.optional(),
  kstarProvenance: z.object({
    draftPendingReviewConfirmation: z.boolean().optional(),
  }).passthrough().optional(),
  ontologyHandoff: z.object({
    status: z.string().optional(),
    moduleIds: z.array(z.string()).optional(),
    recordIds: z.array(z.string()).optional(),
  }).passthrough().optional(),
  ontologyFormation: z.object({
    schemaVersion: z.number().optional(),
    blockedReasons: z.array(z.string()).optional(),
    previewChanges: z.array(z.unknown()).optional(),
    actions: z.array(z.unknown()).optional(),
    refs: z.array(z.unknown()).optional(),
  }).passthrough().optional(),
  processingActor: z.string().optional(),
  processingReason: z.string().optional(),
  sourceRefs: z.array(sourceRef).default([]),
  evidenceRefs: z.array(sourceRef).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  expiresAt: z.string().optional(),
  capabilities: growthCapabilities.default({}),
}).passthrough();

const skillEvolutionGate = z.object({
  gate: z.string(),
  ok: z.boolean(),
  detail: z.string().optional(),
}).passthrough();

const skillEvolutionProposal = z.object({
  id: z.string(),
  skillId: z.string(),
  title: z.string().optional(),
  mode: z.string().optional(),
  status: z.string(),
  baseVersion: z.string().optional(),
  rationale: z.string().default(''),
  evidenceRefs: z.array(z.string()).default([]),
  gates: z.array(skillEvolutionGate).default([]),
  promotedVersion: z.string().optional(),
  eval: z.object({ status: z.string() }).optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
}).passthrough();

const growthEvidenceItem = z.object({
  ref: sourceRef,
  state: z.string(),
  title: z.string().optional(),
  excerpt: z.string().optional(),
  excerptKind: z.string().optional(),
  conversationId: z.string().optional(),
  location: z.object({ startLine: z.number(), endLine: z.number() }).optional(),
  openTarget: z.object({
    conversationId: z.string(),
    messageId: z.string(),
    attachmentName: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

const growthPromotion = z.object({
  ok,
  candidate: growthCandidate.optional(),
  ontologyHandoff: growthCandidate.shape.ontologyHandoff,
}).passthrough();

const growthWrite = z.object({
  ok,
  candidate: growthCandidate.optional(),
}).passthrough();

const nightly = z.object({
  ok,
  settings,
  window: z.object({ state: z.string(), nextRunAt: z.string().optional() }),
  runtime: z.object({
    running: z.boolean(),
    stopRequested: z.boolean(),
    total: z.number(),
    done: z.number(),
    phase: z.string().optional(),
    currentTitle: z.string().optional(),
  }),
  recentRuns: z.array(run),
  lastRun: run.extend({ items: z.array(runItem).optional() }).nullable().optional(),
});

export type InboxItem = z.output<typeof inbox>;
export type ScanProposalDetail = z.output<typeof scanProposal>;
export type InboxAction = z.output<typeof inboxAction>;
export type CognitionSkill = z.output<typeof skill>;
export type NightlyStatus = z.output<typeof nightly>;
export type NightlyRunItem = z.output<typeof runItem>;
export type NightlySettings = z.output<typeof settings>;
export type GrowthCandidate = z.output<typeof growthCandidate>;
export type GrowthEvidence = z.output<typeof growthEvidenceItem>;
export type SkillEvolutionProposal = z.output<typeof skillEvolutionProposal>;

export function directInboxActions(item: InboxItem): InboxAction[] {
  return (item.actions ?? []).flatMap(value => {
    const action = inboxAction.safeParse(value);
    return action.success ? [action.data] : [];
  });
}

/* ── Growth queue rules ──────────────────────────────────────────────────
 * These are the renderer-side counterpart of the develop "attention" model
 * (`review-views.js`). They only read host-computed capabilities and real
 * provenance; no page-local capability guess is allowed. Keeping them pure
 * makes the empty/failed/readback transitions testable without a browser. */
const GROWTH_TYPES = new Set(['cognition', 'personal', 'rule', 'template', 'skill_method', 'fact']);
const GROWTH_ACTIONS = new Set(['create', 'update', 'limit_scope', 'pause', 'keep_current', 'reject']);
const GROWTH_DONE_STATUSES = new Set(['confirmed', 'integrated', 'rejected', 'ignored', 'expired', 'superseded']);

function nonEmpty(value: unknown): boolean {
  return String(value ?? '').trim().length > 0;
}

function validIso(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function recency(candidate: GrowthCandidate): number {
  return Date.parse(candidate.updatedAt || candidate.createdAt || '') || 0;
}

/** The review layout reads both historical nightly suggestions and candidates
 * produced by the BOT's verified conversation-turn pipeline. */
export function isGrowthAttentionCandidate(candidate: GrowthCandidate): boolean {
  if (candidate.contentPurgedAt) return false;
  const capabilities = candidate.capabilities;
  const draftApproval = capabilities.kstarDraftApproval === true;
  const saveUncertain = candidate.status === 'failed'
    && (candidate.failureCode === 'asset_write_failed' || candidate.failureCode === 'decision_write_failed');
  if ((!['pending_review', 'deferred'].includes(candidate.status) && !saveUncertain)
    || capabilities.countsAsPending !== true
    || capabilities.isTerminal === true
    || capabilities.needsUserAction === false) return false;
  if (candidate.activityExclusionReason || candidate.ontologyHandoff) return false;
  if (!draftApproval && (candidate.learningSignal || candidate.learningProvenance
    || ['manual', 'teaching', 'kstar'].includes(String(candidate.origin || '')))) return false;
  if (!GROWTH_TYPES.has(String(candidate.suggestedType || ''))
    || !nonEmpty(candidate.judgment) || !nonEmpty(candidate.value)
    || !nonEmpty(candidate.summary) || !nonEmpty(candidate.suggestedScope)
    || !GROWTH_ACTIONS.has(String(candidate.suggestedAction || ''))) return false;
  if (capabilities.eligibility === 'ineligible'
    || (capabilities.ineligibleReasons ?? []).length > 0
    || ['weak_evidence', 'unknown', 'ontology_in_progress'].includes(String(capabilities.displayState || ''))
    || (candidate.statementIssues ?? []).length > 0
    || (!saveUncertain && (capabilities.displayState === 'failed' || capabilities.canRetry === true))) return false;
  if (draftApproval) return true;
  const provenance = candidate.captureProvenance;
  const judgment = provenance?.valueJudgment;
  const validPipeline = provenance?.pipeline === 'nightly_conversation'
    || (provenance?.pipeline === 'conversation_turn' && provenance.sourceOrigin
      && provenance.messageIds?.includes(provenance.sourceOrigin.terminalMessageId));
  if (!validPipeline || !provenance || !nonEmpty(provenance.captureId)
    || !validIso(provenance.extractionCompletedAt)
    || judgment?.eligible !== true || !nonEmpty(judgment.reason) || !validIso(judgment.judgedAt)
    || !Array.isArray(provenance.messageIds) || provenance.messageIds.length === 0
    || !Array.isArray(judgment.evidence) || judgment.evidence.length === 0) return false;
  // A quote only counts when it points at a message that is still a readable
  // source ref. Recorded quotes without that binding are not review evidence.
  const sourceIds = new Set(candidate.sourceRefs
    .filter(ref => ref.kind === 'conversation' && ref.subtype === 'message'
      && nonEmpty(ref.id) && ref.degraded !== true && !ref.reason)
    .map(ref => String(ref.id)));
  return judgment.evidence.every(item => item && nonEmpty(item.quote)
      && item.quote.length <= 1_000 && nonEmpty(item.sourceId)
      && (provenance.messageIds ?? []).includes(item.messageId))
    && judgment.evidence.some(item => sourceIds.has(item.sourceId));
}

/** Terminal rows for "已处理". A deferred record stays in attention; a
 * purged record keeps its outcome but never re-enters attention. */
export function isGrowthDoneCandidate(candidate: GrowthCandidate): boolean {
  if (candidate.activityExclusionReason) return false;
  if (candidate.contentPurgedAt) return true;
  return GROWTH_DONE_STATUSES.has(candidate.status);
}

export interface GrowthQueue {
  attention: GrowthCandidate[];
  done: GrowthCandidate[];
  /** Inbox rows that are not already represented by a growth candidate. */
  inboxRows: InboxItem[];
  /** Candidate rows the host marked as unsuitable for the growth surface. */
  excludedCount: number;
}

export function buildGrowthQueue(
  candidates: readonly GrowthCandidate[],
  inbox: readonly InboxItem[],
): GrowthQueue {
  const byRecent = (left: GrowthCandidate, right: GrowthCandidate) => recency(right) - recency(left);
  const attention = candidates.filter(isGrowthAttentionCandidate).sort(byRecent);
  const done = candidates.filter(isGrowthDoneCandidate).sort(byRecent);
  const attentionIds = new Set(attention.map(candidate => candidate.id));
  return {
    attention,
    done,
    // The inbox may carry candidate-backed governance rows (conflict,
    // ineligible, evidence missing) whose candidate is not growth-ready. Keep
    // those; only an item already visible as a growth row is a duplicate.
    inboxRows: inbox.filter(item => !(item.candidateId && attentionIds.has(item.candidateId))),
    excludedCount: candidates.filter(candidate => Boolean(candidate.activityExclusionReason)).length,
  };
}

export function growthCandidateTitle(candidate: GrowthCandidate): string {
  if (candidate.contentPurgedAt) return '';
  const summary = String(candidate.summary || '').trim();
  if (summary) return summary.length > 24 ? `${summary.slice(0, 24)}…` : summary;
  const judgment = String(candidate.judgment || '').trim();
  if (judgment) return `${judgment.slice(0, 12)}${judgment.length > 12 ? '…' : ''}`;
  return '';
}

export type GrowthReadbackExpectation = 'promoted' | 'rejected' | 'ignored' | 'deferred';

/** Readback is the only success claim this page may make: the write receipt
 * alone is not proof. `promoted` covers both ontology (`integrated`) and skill
 * (`confirmed`) confirmations. */
export function growthReadbackMatches(
  candidate: GrowthCandidate | undefined,
  expectation: GrowthReadbackExpectation,
): boolean {
  if (!candidate) return false;
  if (expectation === 'promoted') return candidate.status === 'confirmed' || candidate.status === 'integrated';
  if (expectation === 'deferred') return candidate.status === 'deferred' || candidate.capabilities.isSnoozed === true;
  return candidate.status === expectation;
}

export interface GrowthCandidateEdit {
  summary: string;
  judgment: string;
  value: string;
  suggestedScope: string;
  applicableWhen: string[];
  forbiddenWhen: string[];
  uncertainty: string;
  contentCategory?: string;
}

export interface GrowthCandidateUpdate {
  candidateId: string;
  judgment: string;
  value: string;
  summary: string;
  uncertainty: string;
  contentCategory?: string;
  suggestedType: string;
  suggestedScope: string;
  suggestedAction?: string;
  risk?: string;
  sourceRefs: GrowthCandidate['sourceRefs'];
  evidenceRefs?: GrowthCandidate['evidenceRefs'];
  expiresAt?: string;
  taskRunId?: string;
  targetAssetId?: string;
  scopePolicy?: Record<string, unknown>;
  applicableWhen: string[];
  forbiddenWhen: string[];
}

const validCategory = (value: unknown): value is string => (
  value === 'rule' || value === 'preference' || value === 'template'
  || value === 'method' || value === 'lesson' || value === 'unclassified'
);

/** Map a stored legacy category to one the update owner accepts. The owner
 * rejects legacy discriminants on write, so the form must never send them raw. */
export function growthContentCategory(candidate: GrowthCandidate): string {
  const stored = String(candidate.contentCategory || '');
  if (validCategory(stored)) return stored;
  if (candidate.suggestedType === 'rule') return 'rule';
  if (candidate.suggestedType === 'personal') return 'preference';
  if (candidate.suggestedType === 'template') return 'template';
  if (candidate.suggestedType === 'skill_method') return 'method';
  return 'unclassified';
}

/** Preserve the record's original refs/specs; only user-editable content and
 * boundary fields are taken from the form. In particular, an absent
 * `evidenceRefs` must stay absent so the owner can apply its own fallback. */
export function buildGrowthUpdatePayload(
  candidate: GrowthCandidate,
  edit: GrowthCandidateEdit,
): GrowthCandidateUpdate {
  if (!candidate.suggestedType) throw new Error('candidate type is unavailable');
  const ontology = candidate.proposalTarget === 'ontology';
  return {
    candidateId: candidate.id,
    judgment: edit.judgment,
    value: ontology ? String(candidate.value || '') : edit.value,
    summary: edit.summary,
    uncertainty: ontology ? String(candidate.uncertainty || '') : edit.uncertainty,
    ...(!ontology && edit.contentCategory !== undefined ? { contentCategory: edit.contentCategory } : {}),
    suggestedType: candidate.suggestedType,
    suggestedScope: ontology ? String(candidate.suggestedScope || '') : edit.suggestedScope,
    ...(candidate.suggestedAction ? { suggestedAction: candidate.suggestedAction } : {}),
    ...(candidate.risk ? { risk: candidate.risk } : {}),
    sourceRefs: candidate.sourceRefs,
    ...(candidate.evidenceRefs !== undefined ? { evidenceRefs: candidate.evidenceRefs } : {}),
    ...(candidate.expiresAt ? { expiresAt: candidate.expiresAt } : {}),
    ...(candidate.taskRunId ? { taskRunId: candidate.taskRunId } : {}),
    ...(candidate.targetAssetId ? { targetAssetId: candidate.targetAssetId } : {}),
    ...(candidate.scopePolicy !== undefined ? { scopePolicy: candidate.scopePolicy } : {}),
    applicableWhen: ontology ? (candidate.applicableWhen ?? []) : edit.applicableWhen,
    forbiddenWhen: ontology ? (candidate.forbiddenWhen ?? []) : edit.forbiddenWhen,
  };
}

const refKey = (ref: GrowthCandidate['sourceRefs'][number]): string => (
  [ref.kind, ref.subtype, ref.id].map(value => String(value ?? '')).join(':')
);

/** The update owner must not silently drop or replace the evidence chain. */
export function growthRefsPreserved(before: GrowthCandidate, after: GrowthCandidate): boolean {
  const keys = (refs: GrowthCandidate['sourceRefs'] | undefined) => (refs ?? []).map(refKey).sort();
  if (JSON.stringify(keys(before.sourceRefs)) !== JSON.stringify(keys(after.sourceRefs))) return false;
  const beforeEvidence = before.evidenceRefs !== undefined ? before.evidenceRefs : before.sourceRefs;
  const afterEvidence = after.evidenceRefs !== undefined ? after.evidenceRefs : after.sourceRefs;
  return JSON.stringify(keys(beforeEvidence)) === JSON.stringify(keys(afterEvidence));
}

const normalizeText = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();
const normalizeList = (value: readonly string[] | undefined) => {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const raw of value ?? []) {
    const text = normalizeText(raw);
    if (!text) continue;
    const key = text.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(text);
  }
  return list;
};

/** Readback compares the submitted content against the original record, not
 * the optimistic response: content must match and the refs must be retained. */
export function growthUpdateReadbackMatches(
  before: GrowthCandidate,
  after: GrowthCandidate,
  edit: GrowthCandidateEdit,
): boolean {
  const ontology = before.proposalTarget === 'ontology';
  return normalizeText(after.judgment) === normalizeText(edit.judgment)
    && normalizeText(after.summary) === normalizeText(edit.summary)
    && (!ontology || normalizeText(after.value) === normalizeText(before.value))
    && (!ontology || normalizeText(after.suggestedScope) === normalizeText(before.suggestedScope))
    && (ontology || normalizeText(after.value) === normalizeText(edit.value))
    && (ontology || normalizeText(after.suggestedScope) === normalizeText(edit.suggestedScope))
    && normalizeText(after.uncertainty) === normalizeText(ontology ? before.uncertainty : edit.uncertainty)
    && JSON.stringify(normalizeList(after.applicableWhen)) === JSON.stringify(normalizeList(ontology ? before.applicableWhen : edit.applicableWhen))
    && JSON.stringify(normalizeList(after.forbiddenWhen)) === JSON.stringify(normalizeList(ontology ? before.forbiddenWhen : edit.forbiddenWhen))
    && (ontology || !edit.contentCategory || after.contentCategory === edit.contentCategory)
    && growthRefsPreserved(before, after)
    // Specs the form does not edit must survive the owner's rewrite.
    && String(before.proposalTarget || '') === String(after.proposalTarget || '')
    && String(before.suggestedType || '') === String(after.suggestedType || '')
    && String(before.suggestedAction || '') === String(after.suggestedAction || '')
    && String(before.risk || '') === String(after.risk || '')
    && String(before.targetAssetId || '') === String(after.targetAssetId || '')
    && String(before.targetVersionUsed || '') === String(after.targetVersionUsed || '')
    && String(before.expiresAt || '') === String(after.expiresAt || '')
    && String(before.taskRunId || '') === String(after.taskRunId || '')
    && JSON.stringify(before.scopePolicy ?? null) === JSON.stringify(after.scopePolicy ?? null)
    && String(before.captureProvenance?.captureId || '') === String(after.captureProvenance?.captureId || '');
}

/** Any blocked ontology plan means the confirm action must stay closed until
 * the current owner rechecks it; capabilities alone do not encode this. */
export function growthOntologyRecheckRequired(candidate: GrowthCandidate): boolean {
  return (candidate.ontologyFormation?.blockedReasons ?? []).length > 0;
}

export function isSkillEvolutionPending(proposal: SkillEvolutionProposal): boolean {
  return proposal.status === 'staged' || proposal.status === 'confirmed';
}

/** Existing skill-evolution owner: the renderer only confirms/promotes a
 * prepared staged proposal; it never authors or overwrites skill content. */
export async function readSkillEvolutionProposals(skillId?: string): Promise<SkillEvolutionProposal[]> {
  return (await invokeContract({
    channel: 'skills.evolution.list',
    result: z.object({ proposals: z.array(skillEvolutionProposal) }),
  }, skillId ? { skillId, limit: 10 } : { limit: 200 })).proposals;
}

export async function confirmSkillEvolutionProposal(skillId: string, proposalId: string) {
  return (await invokeContract({
    channel: 'skills.evolution.confirm',
    result: z.object({
      result: z.object({ confirmed: z.boolean(), reason: z.string().optional() }).passthrough(),
    }),
  }, { skillId, proposalId, acknowledgedAt: new Date().toISOString() })).result;
}

export async function promoteSkillEvolutionProposal(skillId: string, proposalId: string) {
  return (await invokeContract({
    channel: 'skills.evolution.promote',
    result: z.object({
      result: z.object({
        promoted: z.boolean(),
        reason: z.string().optional(),
        version: z.string().optional(),
        revisionId: z.string().optional(),
      }).passthrough(),
    }),
  }, { skillId, proposalId, acknowledgedAt: new Date().toISOString() })).result;
}

export async function rejectSkillEvolutionProposal(
  skillId: string,
  proposalId: string,
  reason?: string,
): Promise<SkillEvolutionProposal | undefined> {
  return (await invokeContract({
    channel: 'skills.evolution.reject',
    result: z.object({
      ok,
      proposal: skillEvolutionProposal.optional(),
    }).passthrough(),
  }, {
    skillId,
    proposalId,
    ...(reason?.trim() ? { reason: reason.trim() } : {}),
  })).proposal;
}

export interface CognitionSourceMessage {
  conversationId: string;
  conversationTitle?: string;
  messageId: string;
  found: boolean;
  deleted?: boolean;
  from?: string;
  text?: string;
  at?: string;
}

/** Read-only source lookup through the existing conversation-history owner.
 * The current readable window is bounded (500); callers must show "not found
 * in the readable window" as such rather than claiming the source vanished. */
export async function readCognitionSourceMessage(conversationId: string, messageId: string): Promise<CognitionSourceMessage> {
  const page = await invokeContract({
    channel: 'conversations.history',
    result: sourceHistory,
  }, { cid: conversationId, limit: 500 });
  const message = page.history.find(row => row.id === messageId);
  return {
    conversationId,
    ...(page.conversation.title ? { conversationTitle: page.conversation.title } : {}),
    messageId,
    found: Boolean(message),
    ...(message?.deleted_at ? { deleted: true } : {}),
    ...(message?.from ? { from: message.from } : {}),
    ...(message?.text ? { text: message.text } : {}),
    ...(message?.ts ? { at: message.ts } : {}),
  };
}

export async function readCognitionInbox() {
  return (await invokeContract({
    channel: 'cognition.inbox.list', result: z.object({ ok, items: z.array(inbox) }),
  }, {})).items;
}

export async function resolveInboxItem(id: string, action: InboxAction) {
  return invokeContract({
    channel: 'cognition.inbox.resolve', result: z.object({ ok, status: z.string(), target: z.string() }),
  }, { id, action });
}

/** Real candidate queue for "需要关注"/"已处理" (same view the develop activity
 * surface reads). No new IPC channel: this reuses the allow-listed handler. */
export async function readCognitionGrowthCandidates(): Promise<GrowthCandidate[]> {
  return (await invokeContract({
    channel: 'recall.candidates.list',
    result: z.object({ ok, candidates: z.array(growthCandidate) }),
  }, { view: 'activity-queue' })).candidates;
}

/** Source evidence is read only when a candidate detail is opened. */
export async function readCognitionGrowthEvidence(candidateId: string): Promise<GrowthEvidence[]> {
  return (await invokeContract({
    channel: 'recall.reviewEvidence.read',
    result: z.object({ ok, items: z.array(growthEvidenceItem) }),
  }, { candidateId })).items;
}

export async function readCognitionGrowthCandidate(candidateId: string): Promise<GrowthCandidate> {
  return (await invokeContract({
    channel: 'recall.candidates.read',
    result: z.object({ ok, candidate: growthCandidate }),
  }, { candidateId })).candidate;
}

/** Existing confirmation action. `riskAcknowledged` is only sent after the
 * user explicitly confirms a high-risk row in the dialog. */
export async function promoteCognitionCandidate(
  candidateId: string,
  options: { riskAcknowledged?: boolean } = {},
) {
  return invokeContract({
    channel: 'recall.candidates.promote',
    result: growthPromotion,
  }, {
    candidateId,
    ...(options.riskAcknowledged === true ? { riskAcknowledged: true } : {}),
  });
}

export async function rejectCognitionCandidate(candidateId: string, note?: string) {
  return invokeContract({
    channel: 'recall.candidates.reject', result: growthWrite,
  }, { candidateId, ...(note ? { note } : {}) });
}

export async function deferCognitionCandidate(candidateId: string) {
  return invokeContract({
    channel: 'recall.candidates.defer', result: growthWrite,
  }, { candidateId });
}

/** Original candidate update owner. The payload is built by
 * `buildGrowthUpdatePayload`, so refs/specs are preserved rather than re-derived
 * in the page. */
export async function updateCognitionCandidate(input: GrowthCandidateUpdate): Promise<GrowthCandidate> {
  return (await invokeContract({
    channel: 'recall.candidates.update',
    result: z.object({ ok, candidate: growthCandidate }),
  }, input)).candidate;
}

export async function readCognitionSkills() {
  return (await invokeContract({
    channel: 'cognition.twoHomes.read', result: z.object({ ok, result: z.object({ items: z.array(skill) }) }),
  }, { home: 'skill' })).result.items;
}

export async function readCognitionSkillCandidates() {
  const skills = await listSkills();
  return skills.filter(skill => skill.source === 'custom' && !skill.ownerAgent
    && skill.category !== 'external' && !skill.cognitionOwned);
}

export function markCognitionSkill(skillId: string) {
  return invokeContract({
    channel: 'cognition.skills.mark', result: z.object({ ok }),
  }, { skillId, source: 'manual' });
}

export async function readCognitionSkillMarkdown(skillId: string): Promise<{ content: string; path?: string }> {
  const res = await invokeContract({
    channel: 'skills.read',
    result: z.object({ ok, content: z.string(), path: z.string().optional() }).passthrough(),
  }, { source: 'custom', id: skillId, file: 'SKILL.md' });
  return { content: res.content, path: res.path };
}

export async function readCognitionSkillVersions(skillId: string) {
  const { summary } = await invokeContract({
    channel: 'skills.versions.summary',
    result: z.object({ ok, summary: z.object({
      skillId: z.literal(skillId),
      version: z.string().optional(),
      versions: z.array(z.object({
        version: z.string(),
        revisionId: z.string().optional(),
        at: z.string(),
        note: z.string().optional(),
      })),
    }) }),
  }, { skillId });
  return summary;
}

export function readNightlyStatus() {
  return invokeContract({ channel: 'kstar.nightly.status', result: nightly }, {});
}

export async function readNightlyRun(runId: string) {
  return (await invokeContract({
    channel: 'kstar.nightly.run.read',
    result: z.object({ ok, run: z.object({ runId: z.literal(runId), items: z.array(runItem).optional() }) }),
  }, { runId })).run;
}

export function writeNightlySettings(patch: Partial<NightlySettings>) {
  return invokeContract({
    channel: 'kstar.nightly.settings.update', result: z.object({ ok, settings }),
  }, patch);
}

export function startNightlyRun() {
  return invokeContract({
    channel: 'kstar.nightly.run', result: z.object({ ok, accepted: z.boolean(), reason: z.string().optional() }),
  }, {});
}

export function stopNightlyRun() {
  return invokeContract({
    channel: 'kstar.nightly.stop', result: z.object({ ok, stopping: z.boolean() }),
  }, {});
}

const observabilitySummary = z.object({
  asOf: z.string(),
  retrieval: z.object({
    standingExposureCount: z.number(),
    readReceiptCount: z.number(),
    readRecordCount: z.number(),
    usageReceiptCount: z.number(),
    emptyResultCount: z.number(),
    adoptionRate: z.number().nullable(),
    sampleCount: z.number(),
  }).passthrough(),
  writeStability: z.object({
    ontologyMd: z.object({
      documentCount: z.number(),
      totalVersions: z.number(),
      rollbackCount: z.number(),
      proposalOutcomes: z.object({
        applied: z.number(),
        superseded: z.number(),
        rejected: z.number(),
        pending: z.number(),
      }).passthrough(),
      directWriteConflicts: z.number().nullable(),
      gateBlocks: z.number().nullable(),
    }).passthrough(),
    skills: z.object({
      evolutionTargets: z.object({
        applied: z.number(),
        awaitingConfirmation: z.number(),
        rejected: z.number(),
        failed: z.number(),
        rolledBack: z.number(),
        skipped: z.number(),
      }).passthrough(),
    }).passthrough(),
  }).passthrough(),
  evolutionApproval: z.object({
    proposals: z.object({
      total: z.number(),
      pendingReview: z.number(),
      applied: z.number(),
      rejected: z.number(),
      superseded: z.number(),
      approvalRate: z.number().nullable(),
      labeledApprovalCount: z.number(),
    }).passthrough(),
    reviews: z.object({
      total: z.number(),
      confirmed: z.number(),
      pending: z.number(),
      rejected: z.number(),
      skipped: z.number(),
      labeledApprovalCount: z.number(),
    }).passthrough(),
  }).passthrough(),
  regressionSafety: z.object({
    observedTotal: z.number(),
    watching: z.number(),
    healthy: z.number(),
    rolledBack: z.number(),
    rollbackBlocked: z.number(),
    rollbackRate: z.number().nullable(),
  }).passthrough(),
  latencyAndCost: z.object({
    turnCount: z.number(),
    failedTurns: z.number(),
    durationP95Ms: z.number().nullable(),
    durationSampleCount: z.number(),
    toolRetryCount: z.number(),
    toolFailureCount: z.number(),
    episodeCount: z.number(),
    requirementCount: z.number(),
  }).passthrough(),
}).passthrough();

export type ObservabilitySummary = z.output<typeof observabilitySummary>;

export async function readCognitionObservabilitySummary(): Promise<ObservabilitySummary | null> {
  const { summary } = await invokeContract({
    channel: 'cognition.observability.summary',
    result: z.object({ ok, summary: observabilitySummary.nullable().optional() }),
  }, {});
  return summary ?? null;
}
