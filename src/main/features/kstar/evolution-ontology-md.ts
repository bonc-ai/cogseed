/**
 * KSTAR Markdown evolution drafts one bounded update from verified evidence.
 * Owner approvals and automatic source-scoped documents share the same patch
 * renderer and version store, with a durable binding before publication.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '../../logger';
import { assertNotForbiddenToPersist } from '../../util/cognition-sensitivity';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { fileEditLock } from '../../util/locks';
import { readKstarJsonRecord, replaceKstarJsonRecord } from './episode-store';
import { stampDraftResolution } from './evolution-card';
import type { KstarJsonRecord } from './types';
import {
  assertKstarOntologyEvolutionSourceCurrent, kstarFormationCaptureKey, normalizeKstarFormationProvenance,
  withKstarFormationSourceLocks, type KstarFormationProvenance,
} from '../recall/kstar-formation-provenance';
import { listOntologiesMd, mutateOntologyMd, readOntologyMd, readOntologyMdVersion, type OntologyMdMutation } from '../cognition/ontology-md/store';
import type { ParsedOntologyMd } from '../cognition/ontology-md/model';
import { safeMdReadRefId } from '../cognition/ontology-md/ref-id';
import { isKstarOntologyMdId } from '../cognition/ontology-md/task-scope';
import { isKstarReviewEvolutionReady } from './review-service';
import { cognitionScanProposalPath } from '../cognition/scan/paths';
import { readCognitionScanProposal, writeCognitionScanProposal } from '../cognition/scan/store';
import type { CognitionProposal } from '../cognition/scan/types';
import type { OntologyEvolutionInput, OntologyEvolutionOptions, OntologyEvolutionResult } from './evolution-ontology';

const log = createLogger('kstar.evolution-ontology-md');

export function formatMdEvolutionCommandId(cardId: string, ontologyId: string, prevVersion: number): string {
  return `md-evo:${cardId}:${ontologyId}:v${prevVersion}`;
}

export function parseMdEvolutionCommandId(commandId: string): {
  cardId: string;
  ontologyId: string;
  prevVersion: number;
} | null {
  const m = /^md-evo:([^:]+):([^:]+):v(\d+)$/.exec(String(commandId || '').trim());
  if (!m) return null;
  const prevVersion = Number(m[3]);
  if (!Number.isInteger(prevVersion) || prevVersion < 1) return null;
  return { cardId: m[1], ontologyId: m[2], prevVersion };
}

export function buildOntologyMdEvolutionPrompt(): string {
  return [
    'You draft ONE small, well-grounded update to the user\'s Markdown ontology (`ONTOLOGY.md`) from a KSTAR task retrospective.',
    'Return ONLY strict JSON (no markdown fences, no prose):',
    '- If no durable ontology change is justified: {"skip":true}',
    '- Otherwise:',
    '{"ontologyId":"personal","summary":"用简体中文写一句清晰的变化说明","evidence":["..."],"mutation":{...}}',
    'Supported `mutation` shapes (choose ONE):',
    '1. Add/update a rule: {"kind":"upsertRule","title":"短标题","previousTitle":"可选原标题","condition":"可选适用条件，通用规则留空","body":"规则正文，可用[[实体]]或[[skill:slug]]","exception":"可选例外"}',
    '2. Remove an obsolete rule: {"kind":"deleteRule","ruleTitle":"原标题"}',
    '3. Add/update an entity: {"kind":"upsertEntity","name":"实体名","entityType":"类型","summary":"简介","relations":[{"predicate":"关系","target":"目标","status":"当前"}],"facts":[{"key":"属性","value":"值","status":"当前"}]}',
    '4. Add/update a concept boundary: {"kind":"upsertConcept","name":"概念名","description":"含义","boundary":"边界提醒"}',
    'Rules:',
    '- Use ONLY supplied `evidence` labels and ONLY existing active `ontologyId` values.',
    '- Write a concrete `condition` when the rule only applies to a specific task/topic/entity; leave `condition` empty only for universal cross-task principles.',
    '- Never include secrets, tokens, or unverified guesses. Reuse exact existing titles when updating.',
  ].join('\n');
}

function parseJsonLoose(raw: string): unknown {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1)) as unknown;
    throw new Error('unparsable json');
  }
}

function validateMutation(raw: unknown): OntologyMdMutation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const kind = String(m.kind || '');
  if (kind === 'upsertRule') {
    const title = String(m.title || '').trim();
    const body = String(m.body || '').trim();
    if (!title || !body || title.length > 120 || body.length > 4_000) return null;
    const previousTitle = typeof m.previousTitle === 'string' && m.previousTitle.trim() ? m.previousTitle.trim() : undefined;
    const condition = typeof m.condition === 'string' && m.condition.trim() ? m.condition.trim().slice(0, 300) : undefined;
    const exception = typeof m.exception === 'string' && m.exception.trim() ? m.exception.trim().slice(0, 400) : undefined;
    return {
      kind: 'upsertRule',
      title,
      ...(previousTitle ? { previousTitle } : {}),
      body,
      ...(condition ? { condition } : {}),
      ...(exception ? { exception } : {}),
    };
  }
  if (kind === 'deleteRule') {
    const ruleTitle = String(m.ruleTitle || m.title || '').trim();
    if (!ruleTitle) return null;
    return { kind: 'deleteRule', ruleTitle };
  }
  if (kind === 'upsertEntity') {
    const name = String(m.name || '').trim();
    if (!name || name.length > 120) return null;
    const relations = Array.isArray(m.relations)
      ? m.relations.flatMap((r) => {
        if (!r || typeof r !== 'object') return [];
        const row = r as Record<string, unknown>;
        const predicate = String(row.predicate || '').trim();
        const target = String(row.target || '').trim();
        if (!predicate || !target) return [];
        return [{
          predicate,
          target,
          ...(row.targetKind === 'skill' || row.targetKind === 'ontology' || row.targetKind === 'entity'
            ? { targetKind: row.targetKind as 'skill' | 'ontology' | 'entity' } : {}),
          ...(typeof row.status === 'string' && row.status.trim() ? { status: row.status.trim() } : {}),
        }];
      }).slice(0, 30)
      : undefined;
    const facts = Array.isArray(m.facts)
      ? m.facts.flatMap((f) => {
        if (!f || typeof f !== 'object') return [];
        const row = f as Record<string, unknown>;
        const key = String(row.key || '').trim();
        const value = String(row.value || '').trim();
        if (!key || !value) return [];
        return [{ key, value, ...(typeof row.status === 'string' && row.status.trim() ? { status: row.status.trim() } : {}) }];
      }).slice(0, 30)
      : undefined;
    return {
      kind: 'upsertEntity',
      name,
      ...(typeof m.entityType === 'string' && m.entityType.trim() ? { entityType: m.entityType.trim().slice(0, 60) } : {}),
      ...(typeof m.summary === 'string' && m.summary.trim() ? { summary: m.summary.trim().slice(0, 800) } : {}),
      ...(relations ? { relations } : {}),
      ...(facts ? { facts } : {}),
    };
  }
  if (kind === 'upsertConcept') {
    const name = String(m.name || '').trim();
    const description = String(m.description || '').trim();
    if (!name || !description || name.length > 80 || description.length > 500) return null;
    return {
      kind: 'upsertConcept',
      name,
      description,
      ...(typeof m.boundary === 'string' && m.boundary.trim() ? { boundary: m.boundary.trim().slice(0, 300) } : {}),
    };
  }
  return null;
}

export function recordIdForMutation(
  ontologyId: string,
  mutation: OntologyMdMutation,
  parsed?: ParsedOntologyMd,
): string {
  switch (mutation.kind) {
    case 'upsertRule': {
      const hit = parsed?.rules.find((r) => r.title === mutation.title || (mutation.previousTitle && r.title === mutation.previousTitle));
      return safeMdReadRefId('rule', ontologyId, mutation.title, hit?.anchorId);
    }
    case 'deleteRule': {
      const hit = parsed?.rules.find((r) => r.title === mutation.ruleTitle);
      return safeMdReadRefId('rule', ontologyId, mutation.ruleTitle, hit?.anchorId);
    }
    case 'upsertEntity': {
      const hit = parsed?.entities.find((e) => e.name === mutation.name);
      return safeMdReadRefId('entity', ontologyId, mutation.name, hit?.anchorId);
    }
    case 'upsertConcept': {
      const hit = parsed?.concepts.find((c) => c.name === mutation.name);
      return safeMdReadRefId('concept', ontologyId, mutation.name, hit?.anchorId);
    }
    default: return `md:${ontologyId}`;
  }
}

function titleForMutation(mutation: OntologyMdMutation): string {
  switch (mutation.kind) {
    case 'upsertRule': return mutation.title;
    case 'deleteRule': return mutation.ruleTitle;
    case 'upsertEntity': return mutation.name;
    case 'upsertConcept': return mutation.name;
    default: return '本体更新';
  }
}

type VerifiedSource = Awaited<ReturnType<typeof assertKstarOntologyEvolutionSourceCurrent>>;
type ActiveDocument = NonNullable<ReturnType<typeof readOntologyMd>>;

const DRAFTS = 'ontology-md-drafts';

interface DraftBinding extends KstarJsonRecord {
  proof: KstarFormationProvenance;
  targetRawSha256: string;
  proposal: CognitionProposal;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const proposalIdFor = (proof: KstarFormationProvenance) => `csp-${hash(kstarFormationCaptureKey(proof)).slice(0, 24)}`;
const versionRefFor = (binding: DraftBinding) => `kstar:${binding.id}:${hash(JSON.stringify(binding.proposal))}`;

export function isKstarOntologyMdProposalId(id: string): boolean {
  return /^csp-[a-f0-9]{24}$/.test(id);
}

function proposalError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function pendingContent(proposal: CognitionProposal): CognitionProposal {
  const { resolvedAt: _at, resolution: _decision, ...content } = proposal;
  return { ...content, status: 'pending_review' };
}

async function readDraft(userId: string, id: string): Promise<DraftBinding | null> {
  const raw = await readKstarJsonRecord(userId, DRAFTS, id);
  if (!raw) return null;
  const draft = raw as DraftBinding;
  const proof = normalizeKstarFormationProvenance(draft.proof);
  const patch = draft.proposal?.ontologyMdPatch;
  if (!proof || proposalIdFor(proof) !== id || draft.proposal.id !== id
    || draft.proposal.workOrderId !== `kstar-${proof.cardId}` || draft.proposal.status !== 'pending_review'
    || proof.target !== 'ontology' || proof.approvalMode === 'auto'
    || !/^[a-f0-9]{64}$/.test(draft.targetRawSha256)
    || !patch || isKstarOntologyMdId(patch.ontologyId) || !Number.isSafeInteger(patch.expectedVersion) || patch.expectedVersion! < 1
    || !isDeepStrictEqual(validateMutation(patch.mutation), patch.mutation)) {
    throw proposalError('proposal_binding_invalid', 'Stored KSTAR Markdown proof is invalid.');
  }
  return { ...draft, proof };
}

/** The private format has one document scope and no assistant ACL. On the
 * BOT an assistant-bound KSTAR source (`sourceOrigin` present) requires
 * `owner_only` documents; non-assistant-bound KSTAR tasks target `task`
 * documents. A workspace/project intersection cannot be expressed by one
 * Markdown document. */
function isEligibleTarget(
  doc: ActiveDocument,
  scope: { workspaceId?: string; projectId?: string },
  requireOwnerOnly: boolean,
): boolean {
  const meta = doc.parsed.meta;
  const expectedAccess = requireOwnerOnly ? 'owner_only' : 'task';
  if (isKstarOntologyMdId(doc.id) || meta.status !== 'active' || meta.access !== expectedAccess || (scope.workspaceId && scope.projectId)) return false;
  if (scope.workspaceId) return meta.scope === 'workspace' && meta.scopeId === scope.workspaceId;
  if (scope.projectId) return meta.scope === 'project' && meta.scopeId === scope.projectId;
  return meta.scope === 'personal' && !meta.scopeId;
}

function checkTarget(userId: string, binding: DraftBinding, scope: VerifiedSource): ActiveDocument {
  const { ontologyId, expectedVersion } = binding.proposal.ontologyMdPatch!;
  const doc = readOntologyMd(userId, ontologyId);
  if (!doc || !isEligibleTarget(doc, scope, Boolean(binding.proof.sourceOrigin)) || doc.parsed.meta.version !== expectedVersion
    || hash(doc.raw) !== binding.targetRawSha256) {
    throw proposalError('baseline_changed', 'The Markdown document changed since the KSTAR proposal was prepared.');
  }
  return doc;
}

function resultForProposal(
  proposal: CognitionProposal,
  proof: KstarFormationProvenance,
  parsed?: ParsedOntologyMd,
): OntologyEvolutionResult {
  const patch = proposal.ontologyMdPatch!;
  return {
    status: proposal.status === 'applied' ? 'applied' : proposal.status === 'pending_review' ? 'awaiting_confirmation' : 'skipped',
    candidateId: proposal.id,
    commandId: formatMdEvolutionCommandId(proof.cardId, patch.ontologyId, patch.expectedVersion!),
    baselineRevision: patch.expectedVersion,
    recordIds: [recordIdForMutation(patch.ontologyId, patch.mutation, parsed)],
    ...(proposal.resolution?.ontologyRevision !== undefined ? { appliedRevision: proposal.resolution.ontologyRevision } : {}),
    requiresTReview: patch.mutation.kind === 'upsertConcept',
  };
}

/** Background auto-evolution is retired: all ONTOLOGY.md updates stage as
 * pending_review CognitionProposals for explicit user confirmation. */
export async function evolveOntologyMdFromReview(
  userId: string,
  input: OntologyEvolutionInput,
  options: OntologyEvolutionOptions,
  context: { lesson: string; labels: string[]; proof: KstarFormationProvenance; workspaceId?: string; projectId?: string },
): Promise<OntologyEvolutionResult> {
  const captureAccount = captureSessionAccountGuard(userId);
  const current = () => {
    options.signal?.throwIfAborted();
    captureAccount();
    return true;
  };
  const id = proposalIdFor(context.proof);
  const lock = () => fileEditLock(`${cognitionScanProposalPath(userId, id)}.resolve`);

  async function recoverOrPublish(binding: DraftBinding, newDraft: boolean) {
    current();
    if (binding.proof.grantEpoch !== context.proof.grantEpoch) {
      throw proposalError('proposal_binding_invalid', 'The KSTAR draft grant changed.');
    }
    const saved = await readCognitionScanProposal(userId, binding.id);
    if (saved && !isDeepStrictEqual(pendingContent(saved), binding.proposal)) {
      throw proposalError('proposal_binding_invalid', 'The stored KSTAR proposal content changed.');
    }
    const currentParsed = readOntologyMd(userId, binding.proposal.ontologyMdPatch!.ontologyId)?.parsed;
    if (saved?.status !== undefined && saved.status !== 'pending_review') return resultForProposal(saved, binding.proof, currentParsed);
    return withKstarFormationSourceLocks(userId, binding.proof, async () => {
      const source = await assertKstarOntologyEvolutionSourceCurrent(userId, binding.proof, { acceptPendingReview: true, newDraft });
      const doc = checkTarget(userId, binding, source);
      current();
      if (!saved) await writeCognitionScanProposal(userId, binding.proposal, current);
      return resultForProposal(binding.proposal, binding.proof, doc.parsed);
    });
  }

  try {
    const recovered = await readDraft(userId, id);
    if (recovered) return await lock().runExclusive(() => recoverOrPublish(recovered, false));
    const requireOwnerOnly = Boolean(context.proof.sourceOrigin);
    const docs = listOntologiesMd(userId)
      .filter(item => (requireOwnerOnly ? item.access === 'owner_only' : item.access === 'task'))
      .map(item => readOntologyMd(userId, item.id))
      .filter((doc): doc is ActiveDocument => !!doc && isEligibleTarget(doc, context, requireOwnerOnly))
      .slice(0, 8);
    if (!docs.length) return { status: 'skipped', reason: 'no_visible_ontology' };
    if (!options.runModel) return { status: 'blocked', reason: 'externally_authorized_model_dispatch_required' };
    const labels = new Set(context.labels);
    const message = JSON.stringify({
      taskGoal: input.episode.t.userGoal,
      review: {
        outcome: input.review.outcome, attribution: input.review.attribution,
        reason: input.review.reason, lesson: context.lesson, confidence: input.review.confidence,
      },
      evidence: context.labels,
      ontologies: docs.map(doc => ({
        id: doc.id, title: doc.parsed.meta.title, version: doc.parsed.meta.version,
        scope: doc.parsed.meta.scope, markdown: doc.raw.slice(0, 8_000),
      })),
      ...(options.effectEvidence ? { effectEvidence: options.effectEvidence } : {}),
    });
    let raw: unknown;
    try {
      current();
      raw = parseJsonLoose(await options.runModel({ systemPrompt: buildOntologyMdEvolutionPrompt(), message }));
    } catch {
      return { status: 'failed', reason: options.signal?.aborted ? 'cancelled' : 'model_unavailable' };
    }
    current();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { status: 'blocked', reason: 'invalid_ontology_md_proposal' };
    const row = raw as Record<string, unknown>;
    if (row.skip === true) return { status: 'skipped', reason: 'model_declined' };
    const doc = docs.find(item => item.id === row.ontologyId);
    const summary = typeof row.summary === 'string' ? row.summary.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
    const evidence = Array.isArray(row.evidence)
      ? [...new Set(row.evidence.filter((item): item is string => typeof item === 'string' && labels.has(item)))] : [];
    const mutation = validateMutation(row.mutation);
    if (!doc || !summary || !evidence.length || !mutation) return { status: 'blocked', reason: 'invalid_ontology_md_proposal' };
    try { assertNotForbiddenToPersist([summary, JSON.stringify(mutation)]); }
    catch { return { status: 'blocked', reason: 'forbidden_sensitive_content' }; }
    const version = doc.parsed.meta.version;
    const proposal: CognitionProposal = {
      id,
      workOrderId: `kstar-${context.proof.cardId}`,
      action: mutation.kind === 'deleteRule' ? 'archive_delete'
        : mutation.kind === 'upsertRule' && !mutation.previousTitle && !doc.parsed.rules.some(rule => rule.title === mutation.title)
          ? 'create' : 'modify',
      target: { kind: 'ontology', id: recordIdForMutation(doc.id, mutation, doc.parsed), title: titleForMutation(mutation), moduleId: doc.id, version },
      targetVersion: version,
      ontologyMdPatch: { ontologyId: doc.id, expectedVersion: version, mutation },
      summary,
      evidence: { conversationIds: [], reviewIds: [input.review.id], usageReceiptIds: [], structuralIssueKeys: [] },
      evidenceLabels: evidence,
      evidenceDetails: [{
        kind: 'review', id: input.review.id, outcome: input.review.outcome, attribution: input.review.attribution,
        confidence: input.review.confidence, text: context.lesson.slice(0, 300),
      }],
      status: 'pending_review',
      createdAt: new Date().toISOString(),
    };
    const binding: DraftBinding = { schemaVersion: 1, ownerId: userId, id, proof: context.proof, proposal, targetRawSha256: hash(doc.raw) };
    return await lock().runExclusive(async () => {
      const existing = await readDraft(userId, id);
      if (existing) {
        if (!isDeepStrictEqual(existing.proposal.ontologyMdPatch, proposal.ontologyMdPatch)
          || existing.proposal.summary !== summary || !isDeepStrictEqual(existing.proposal.evidenceLabels, evidence)) {
          throw proposalError('proposal_binding_invalid', 'KSTAR Markdown already has a different verified draft.');
        }
        return recoverOrPublish(existing, false);
      }
      return withKstarFormationSourceLocks(userId, binding.proof, async () => {
        const source = await assertKstarOntologyEvolutionSourceCurrent(userId, binding.proof, { acceptPendingReview: true, newDraft: true });
        checkTarget(userId, binding, source);
        current();
        await replaceKstarJsonRecord(userId, DRAFTS, binding, { expectedRecord: null, isCurrent: current });
        await writeCognitionScanProposal(userId, proposal, current);
        return resultForProposal(proposal, binding.proof, doc.parsed);
      });
    });
  } catch (error) {
    log.warn('kstar ontology-md draft held by source or target fence', { cardId: input.card.id });
    return { status: 'blocked', reason: (error as Error).message };
  }
}

/** Called within the scan proposal owner lock. Repeating the same decision
 * returns its existing receipt, including a version written before a crash. */
export async function resolveKstarOntologyMdProposal(
  userId: string,
  proposal: CognitionProposal,
  decision: 'approve' | 'reject',
  actor: 'user' | 'system',
): Promise<CognitionProposal> {
  if (actor !== 'user') throw proposalError('approval_required', 'KSTAR Markdown publication requires a user decision.');
  const assertAccount = captureSessionAccountGuard(userId);
  const isCurrent = () => { assertAccount(); return true; };
  const binding = await readDraft(userId, proposal.id);
  if (!binding || !isDeepStrictEqual(pendingContent(proposal), binding.proposal)) {
    throw proposalError('proposal_binding_invalid', 'The stored KSTAR proposal no longer matches its original draft.');
  }
  const proof = binding.proof;
  const patch = binding.proposal.ontologyMdPatch!;
  const commandId = formatMdEvolutionCommandId(proof.cardId, patch.ontologyId, patch.expectedVersion!);
  async function writeResolution(version?: number): Promise<CognitionProposal> {
    const at = new Date().toISOString();
    const saved: CognitionProposal = {
      ...proposal, status: decision === 'approve' ? 'applied' : 'rejected', resolvedAt: at,
      resolution: { decision, actor, at, ...(version !== undefined ? { commandId, ontologyRevision: version } : {}) },
    };
    await writeCognitionScanProposal(userId, saved, isCurrent);
    return saved;
  }
  if (proposal.status !== 'pending_review' && proposal.resolution?.decision !== decision)
    throw proposalError('proposal_not_pending', 'The KSTAR proposal already has a different decision.');
  let saved = proposal;
  if (proposal.status === 'pending_review' && decision === 'approve') {
    const written = readOntologyMd(userId, patch.ontologyId)?.versions
      .find(version => version.version === patch.expectedVersion! + 1 && version.sourceRef === versionRefFor(binding));
    if (written && readOntologyMdVersion(userId, patch.ontologyId, written.version) !== null) {
      saved = await writeResolution(written.version);
    } else {
      const pendingReview = await withKstarFormationSourceLocks(userId, proof, async () => {
        const source = await assertKstarOntologyEvolutionSourceCurrent(userId, proof, { acceptPendingReview: true });
        if (!source.card.targets.some(target => target.kind === 'ontology' && target.candidateId === proposal.id
          && target.commandId === commandId && target.status === 'awaiting_confirmation')) {
          throw proposalError('proposal_not_ready', 'The KSTAR evolution card has not linked this proposal.');
        }
        checkTarget(userId, binding, source);
        assertAccount();
        return source.review;
      });
      if (proof.draftPendingReviewConfirmation) {
        const { confirmKstarReviewForDraftApproval } = await import('./task-closure');
        assertAccount();
        await confirmKstarReviewForDraftApproval(userId, pendingReview.episodeId, proposal.id, 'user', { expectedReview: pendingReview, isCurrent });
      }
      saved = await withKstarFormationSourceLocks(userId, proof, async () => {
        const source = await assertKstarOntologyEvolutionSourceCurrent(userId, proof);
        const document = checkTarget(userId, binding, source);
        const updated = await mutateOntologyMd(userId, patch.ontologyId, patch.mutation, {
          expectedVersion: patch.expectedVersion, expectedRaw: document.raw, preserveAuthority: true, assertCurrent: assertAccount,
          actor, summary: proposal.summary, sourceRef: versionRefFor(binding),
        });
        return writeResolution(updated.parsed.meta.version);
      });
    }
  }
  if (proposal.status === 'pending_review' && decision === 'reject') saved = await writeResolution();
  if (saved.status === 'rejected' && proof.draftPendingReviewConfirmation) {
    const { isKstarReviewEvolutionReady } = await import('./review-service');
    const unchanged = await withKstarFormationSourceLocks(userId, proof, () =>
      assertKstarOntologyEvolutionSourceCurrent(userId, proof, { acceptPendingReview: true }))
      .then(source => source.review, () => null);
    if (unchanged && !isKstarReviewEvolutionReady(unchanged)) {
      const { skipKstarReviewForDraftRejection } = await import('./task-closure');
      assertAccount();
      await skipKstarReviewForDraftRejection(userId, unchanged.episodeId, saved.id, { expectedReview: unchanged, isCurrent });
    }
  }
  assertAccount();
  await stampDraftResolution(userId, proof.requirementId, {
    status: saved.status === 'applied' ? 'applied' : 'no_change',
    candidateId: saved.id, appliedRevision: saved.resolution?.ontologyRevision,
  });
  return saved;
}
