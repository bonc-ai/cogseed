/**
 * One cognition scan chain: one snapshot, one work order per in-use asset,
 * one conclusion per work order, one receipt. Proposals are pending review;
 * this module never writes ontology or skill content.
 */
export type CognitionScanTrigger = 'nightly' | 'manual' | 'catchup';
export type CognitionScanRunStatus = 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'held';
export type CognitionAssetKind = 'ontology' | 'skill';
export type CognitionWorkOrderConclusion = 'no_change' | 'modify' | 'merge' | 'archive_delete' | 'create';
export type CognitionProposalAction = Exclude<CognitionWorkOrderConclusion, 'no_change'>;

export interface CognitionAssetRef {
  kind: CognitionAssetKind;
  id: string;
  title: string;
  moduleId?: string;
  typeId?: string;
  version?: number;
}

export interface CognitionScanEvidence {
  conversationIds: string[];
  reviewIds: string[];
  usageReceiptIds: string[];
  structuralIssueKeys: string[];
}

/** Compact, user-readable copy of one cited evidence item. Stored at proposal
 * creation so the approval view can list concrete evidence without re-reading
 * reviews or chats; older proposals simply lack it and fall back to counts. */
export interface CognitionEvidenceDetail {
  kind: 'review' | 'conversation' | 'usage' | 'structural';
  id: string;
  title?: string;
  outcome?: string;
  attribution?: string;
  confidence?: number;
  turns?: number;
  text: string;
}

export interface CognitionWorkOrder {
  id: string;
  /** Null means a new piece of knowledge with no existing asset to attach to. */
  asset: CognitionAssetRef | null;
  conclusion: CognitionWorkOrderConclusion;
  reason: string;
  evidence: CognitionScanEvidence;
  proposalId?: string;
  at: string;
}

export interface CognitionProposal {
  id: string;
  workOrderId: string;
  action: CognitionProposalAction;
  target: CognitionAssetRef | null;
  targetVersion?: number;
  /** Merge source archives into this surviving asset. */
  mergeInto?: CognitionAssetRef;
  mergeIntoVersion?: number;
  /** Bounded ontology patch; validated again inside the approval writer. */
  patch?: Record<string, unknown>;
  /** Bounded SKILL patch; the approval writer runs the existing three gates. */
  skillPatch?: { file: string; find?: string; replace?: string; content?: string };
  /** Upstream integration provenance: the official original this cognition copy forks from.
   *  Present only on integration proposals; approval advances the copy's forked_from baseline. */
  upstream?: { contentId: string; fromVersion: string; toVersion: string };
  /** Rule/entity/assertion record created only after approval. */
  createRecord?: Record<string, unknown>;
  summary: string;
  evidence: CognitionScanEvidence;
  /** Exact evidence labels the model relied on; audit only. */
  evidenceLabels?: string[];
  /** Readable copy of the cited evidence, used by the approval view. */
  evidenceDetails?: CognitionEvidenceDetail[];
  status: 'pending_review' | 'applied' | 'rejected' | 'superseded';
  createdAt: string;
  resolvedAt?: string;
  resolution?: {
    decision: 'approve' | 'reject';
    actor: 'user' | 'system';
    at: string;
    commandId?: string;
    ontologyRevision?: number;
    skillEvolutionProposalId?: string;
    skillVersion?: string;
    reason?: string;
  };
}

export interface CognitionScanSnapshotSummary {
  ontologyRecords: number;
  skills: number;
  conversations: number;
  assets: number;
}

export interface CognitionScanCounts {
  workOrders: number;
  noChange: number;
  proposals: number;
  skipped: number;
  failed: number;
}

export interface CognitionScanReceipt {
  schemaVersion: 1;
  ownerId: string;
  id: string;
  runId: string;
  trigger: CognitionScanTrigger;
  startedAt: string;
  finishedAt?: string;
  status: CognitionScanRunStatus;
  reason?: string;
  window: { from: string | null; to: string };
  snapshot: CognitionScanSnapshotSummary;
  counts: CognitionScanCounts;
  workOrders: CognitionWorkOrder[];
  proposals: CognitionProposal[];
  errors: string[];
}

export interface CognitionScanRuntime {
  schemaVersion: 1;
  ownerId: string;
  id: 'runtime';
  running: boolean;
  runId?: string;
  trigger?: CognitionScanTrigger;
  startedAt?: string;
  finishedAt?: string;
  phase?: 'snapshot' | 'work-orders' | 'judging' | 'finalizing';
  total: number;
  done: number;
  currentAssetId?: string;
  stopRequested: boolean;
  updatedAt: string;
}

export interface CognitionScanState {
  schemaVersion: 1;
  ownerId: string;
  id: 'state';
  lastSuccessfulRunAt?: string;
  lastRunId?: string;
  /** New conversations at or before this point were covered by a prior scan. */
  lastConversationAt?: string;
}

export interface CognitionScanStatus {
  state: CognitionScanState;
  runtime: CognitionScanRuntime;
  lastRun: CognitionScanReceipt | null;
}

export interface CognitionScanOptions {
  signal?: AbortSignal;
  /** Tests and callers may inject a deterministic clock. */
  now?: Date;
  conversationLimit?: number;
  /** Externally authorized model dispatch; absent means no semantic judgment. */
  runModel?: (input: { systemPrompt: string; message: string }) => Promise<string>;
  /** Per-run ceiling for semantic asset judgments. */
  maxSemanticAssets?: number;
  /** Per-run ceiling for new-rule extraction from unmatched conversations. */
  maxSemanticCreates?: number;
}
