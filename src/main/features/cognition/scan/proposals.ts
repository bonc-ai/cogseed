import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createLogger } from '../../../logger';
import { userLocalRoot, userSkillsDir } from '../../../paths';
import { readJsonl, safeId } from '../../../storage';
import { assertNotForbiddenToPersist } from '../../../util/cognition-sensitivity';
import { fileEditLock } from '../../../util/locks';
import { conversationMessageReadFile } from '../../../util/project-layout';
import { captureSessionAccountGuard } from '../../../model/core-agent/session-store';
import { evaluateCandidate, isCandidateBlocked } from '../gate';
import { markSkillCognitionForUser, unmarkSkillCognitionForUser } from '../skill-home';
import { advanceSkillForkedFromVersionForUser, deleteCustomSkillForUser } from '../../skills';
import {
  confirmSkillEvolution,
  promoteConfirmedSkillEvolution,
  proposeSkillEvolution,
} from '../../skill_evolution/service';
import {
  recordSkillRepairCooldown,
  verifySkillScriptEvolution,
  type SkillScriptScanVerdict,
} from '../../skill_evolution/script-gates';
import type { SkillEvalRunModel } from '../../skill_evolution/eval-runner';
import { parseMdRecordRef } from '../ontology-md/ref-id';
import type { OntologyMdDocument } from '../ontology-md/model';
import { mutateOntologyMd, OntologyMdError, readOntologyMd } from '../ontology-md/store';
import { captureConversationSourceScopeGuard, getConversationSourceSnapshot } from '../../chats';
import { cognitionSourceControlSnapshot, isCognitionSourceEnabled } from '../source-control';
import { notifyCognitionWrite } from '../store-events';
import { prepareTaskLearningWriteGuard } from '../task-learning-boundary';
import type { CognitionSourceRef } from '../source-service';
import { cognitionMessageSourceId } from '../source-identity';
import { cognitionScanMessageHash, detectUpstreamSkillScriptChanges } from './snapshot';
import { cognitionScanProposalPath } from './paths';
import { listCognitionScanProposals, readCognitionScanProposal, writeCognitionScanProposal } from './store';
import type { CognitionProposal } from './types';

const log = createLogger('cognition.scan.proposals');

export type CognitionScanProposalDecision = 'approve' | 'reject';

export interface CognitionScanProposalResolveOptions {
  actor?: 'user' | 'system';
  scan?: (dir: string) => Promise<SkillScriptScanVerdict>;
  evalModel?: SkillEvalRunModel;
}

export interface CognitionScanProposalUpdateInput {
  summary?: string;
  title?: string;
  body?: string;
  condition?: string;
  exception?: string;
  description?: string;
}

function proposalError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/**
 * Capture the active session account guard for skill-mutation branches.
 * When an active user exists (all production runs and session-initialized tests),
 * this strictly binds both account id and activation generation. In isolated unit
 * tests where no active user was ever initialized, it degrades without throwing
 * `'no active user'` while still failing if an active user is later switched in.
 */
function captureSkillAccountGuard(userId: string): () => void {
  try {
    return captureSessionAccountGuard(userId);
  } catch (err) {
    if (err instanceof Error && err.message.includes('no active user')) {
      return () => {
        try {
          captureSessionAccountGuard(userId);
        } catch (recheckErr) {
          if (!(recheckErr instanceof Error) || !recheckErr.message.includes('no active user')) {
            throw recheckErr;
          }
        }
      };
    }
    throw err;
  }
}

function normalizeOntologyItemKey(raw: string | undefined): string {
  return String(raw || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s*\[S\d+\]\s*/g, ' ')
    .replace(/`[^`]+`\s*$/, '')
    .trim()
    .replace(/^\[\[|\]\]$/g, '')
    .trim()
    .toLowerCase();
}

/**
 * Pure append-only `create` proposals targeting an active ONTOLOGY.md can safely
 * rebase onto a newer document version as long as the current version does not
 * already contain a colliding rule/entity/concept with the same name.
 * Modify/delete proposals remain strictly locked to their drafted document version.
 */
export function canRebaseCreateOntologyPatch(
  proposal: Pick<CognitionProposal, 'action' | 'ontologyMdPatch'>,
  target: Pick<OntologyMdDocument, 'parsed'>,
): boolean {
  if (proposal.action !== 'create' || !proposal.ontologyMdPatch) return false;
  if (target.parsed.meta.status !== 'active') return false;
  const { mutation } = proposal.ontologyMdPatch;
  if (mutation.kind === 'upsertRule') {
    if (mutation.previousTitle) return false;
    const needle = normalizeOntologyItemKey(mutation.title);
    if (!needle) return false;
    return !target.parsed.rules.some(rule => normalizeOntologyItemKey(rule.title) === needle);
  }
  if (mutation.kind === 'upsertEntity') {
    if (mutation.previousName) return false;
    const needle = normalizeOntologyItemKey(mutation.name);
    if (!needle) return false;
    return !target.parsed.entities.some(entity => normalizeOntologyItemKey(entity.name) === needle);
  }
  if (mutation.kind === 'upsertConcept') {
    if (mutation.previousName) return false;
    const needle = normalizeOntologyItemKey(mutation.name);
    if (!needle) return false;
    return !target.parsed.concepts.some(concept => normalizeOntologyItemKey(concept.name) === needle);
  }
  return false;
}

function boundedOptionalText(value: unknown, field: string, max: number, allowEmpty = false): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw proposalError('invalid_input', `invalid ${field}`);
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) throw proposalError('invalid_input', `${field} cannot be empty`);
  if (trimmed.length > max) throw proposalError('invalid_input', `${field} exceeds max length (${max})`);
  return trimmed;
}

/**
 * Edit a pending `CognitionProposal` in-place prior to approval. Runs the same
 * sensitivity and candidate security gate before persisting; resolved proposals
 * are immutable.
 */
export async function updateCognitionScanProposal(
  userId: string,
  proposalId: string,
  patch: CognitionScanProposalUpdateInput,
): Promise<CognitionProposal> {
  if (!safeId(userId) || !safeId(proposalId)) throw proposalError('invalid_input', 'invalid cognition scan proposal reference');
  const summary = boundedOptionalText(patch.summary, 'summary', 4_000);
  const title = boundedOptionalText(patch.title, 'title', 200);
  const body = boundedOptionalText(patch.body, 'body', 16_000);
  const condition = boundedOptionalText(patch.condition, 'condition', 1_000, true);
  const exception = boundedOptionalText(patch.exception, 'exception', 1_000, true);
  const description = boundedOptionalText(patch.description, 'description', 1_000);
  if (summary === undefined && title === undefined && body === undefined
    && condition === undefined && exception === undefined && description === undefined) {
    throw proposalError('invalid_input', 'no editable proposal fields supplied');
  }
  assertNotForbiddenToPersist([JSON.stringify({ summary, title, body, condition, exception, description })]);
  const gate = evaluateCandidate({ title, summary, body: [body, condition, exception, description].filter(Boolean).join('\n') });
  if (isCandidateBlocked(gate)) {
    throw proposalError('gate_blocked', `提案编辑未通过安全闸：${gate.findings.map((f) => f.rule).join(', ') || 'blocked'}`);
  }
  const updated = await fileEditLock(`${cognitionScanProposalPath(userId, proposalId)}.resolve`).runExclusive(async () => {
    const proposal = await readCognitionScanProposal(userId, proposalId);
    if (!proposal) throw proposalError('proposal_missing', 'proposal is unavailable');
    if (proposal.status !== 'pending_review') throw proposalError('proposal_not_pending', 'proposal is already resolved');
    if (proposal.skillPatches?.length || (proposal.skillPatch && /^(?:scripts\/|evals\/)/.test(proposal.skillPatch.file))) {
      throw proposalError('code_patch_not_inline_editable', 'script code proposals cannot be edited inline without re-running verification gates');
    }

    const next: CognitionProposal = {
      ...proposal,
      ...(summary !== undefined ? { summary } : {}),
    };

    if (proposal.ontologyMdPatch) {
      const mutation = { ...proposal.ontologyMdPatch.mutation };
      if (mutation.kind === 'upsertRule') {
        if (title !== undefined) {
          if (proposal.action === 'modify' && title !== mutation.title) {
            mutation.previousTitle = mutation.previousTitle ?? mutation.title;
          }
          mutation.title = title;
        }
        if (body !== undefined) mutation.body = body;
        if (condition !== undefined) mutation.condition = condition || undefined;
        if (exception !== undefined) mutation.exception = exception || undefined;
      } else if (mutation.kind === 'upsertEntity') {
        if (title !== undefined) {
          if (proposal.action === 'modify' && title !== mutation.name) {
            mutation.previousName = mutation.previousName ?? mutation.name;
          }
          mutation.name = title;
        }
        if (body !== undefined) mutation.summary = body;
      } else if (mutation.kind === 'upsertConcept') {
        if (title !== undefined) {
          if (proposal.action === 'modify' && title !== mutation.name) {
            mutation.previousName = mutation.previousName ?? mutation.name;
          }
          mutation.name = title;
        }
        if (body !== undefined) mutation.description = body;
      }
      next.ontologyMdPatch = { ...proposal.ontologyMdPatch, mutation };
      if (title !== undefined && next.target) {
        next.target = { ...next.target, title };
      }
    } else if (proposal.createRecord) {
      const createRecord = { ...proposal.createRecord };
      if (title !== undefined) createRecord.name = title;
      if (description !== undefined) createRecord.description = description;
      if (body !== undefined) createRecord.body = body;
      next.createRecord = createRecord;
    } else if (proposal.skillPatch) {
      const skillPatch = { ...proposal.skillPatch };
      if (body !== undefined) {
        if (skillPatch.find !== undefined) skillPatch.replace = body;
        else skillPatch.content = body;
      }
      next.skillPatch = skillPatch;
    }

    await writeCognitionScanProposal(userId, next);
    log.info('cognition scan proposal updated', { userId, proposalId });
    return next;
  });
  notifyCognitionWrite(userId, 'cognition-scan', 'update', proposalId);
  return updated;
}

async function captureMarkdownScanSources(userId: string, proposal: CognitionProposal) {
  const account = captureSessionAccountGuard(userId);
  const refs: CognitionSourceRef[] = [...new Set(proposal.evidence.conversationIds)].map(id => ({
    kind: 'conversation', subtype: 'session', taxonomyVersion: 2, id,
  }));
  const witnesses = proposal.ontologyMdSourceMessages;
  if (!refs.length || !witnesses?.length) throw proposalError('source_changed', 'scan evidence is unavailable');
  const conversationIds = new Set(refs.map(ref => ref.id));
  if (!witnesses.every(witness => safeId(witness.messageId) && conversationIds.has(witness.conversationId))) {
    throw proposalError('source_changed', 'scan evidence is unavailable');
  }
  const assertMessages = async () => {
    for (const cid of conversationIds) {
      const expected = witnesses.filter(witness => witness.conversationId === cid);
      if (!expected.length) throw proposalError('source_changed', 'scan evidence is unavailable');
      const rows = await readJsonl<Record<string, unknown>>(conversationMessageReadFile(userId, cid), 0);
      const byId = new Map(rows.map(row => [row.id, row]));
      if (expected.some(witness => {
        const row = byId.get(witness.messageId);
        return !row || cognitionScanMessageHash(row) !== witness.contentHash;
      })) throw proposalError('source_changed', 'scan evidence changed');
    }
  };
  const guards: Array<() => void> = [];
  for (const ref of refs) {
    const source = await getConversationSourceSnapshot(userId, ref.id);
    if (!source || !(await isCognitionSourceEnabled(userId, ref))) throw proposalError('source_changed', 'scan evidence is unavailable');
    const assertScope = captureConversationSourceScopeGuard(userId, source.conversation);
    const revision = cognitionSourceControlSnapshot(userId, ref);
    guards.push(() => {
      assertScope();
      if (cognitionSourceControlSnapshot(userId, ref) !== revision) throw proposalError('source_changed', 'scan evidence changed');
    });
  }
  await assertMessages();
  const messageRefs: CognitionSourceRef[] = witnesses.map(({ conversationId, messageId }) => ({
    kind: 'conversation', subtype: 'message', taxonomyVersion: 2,
    id: cognitionMessageSourceId(conversationId, messageId), locator: { conversationId, messageId },
  }));
  const learning = await prepareTaskLearningWriteGuard(userId, { sourceRefs: [...refs, ...messageRefs] });
  return async () => {
    await assertMessages();
    await learning.assertCurrent();
    account();
    for (const guard of guards) guard();
  };
}

/** Only currently reviewable proposals belong on the approval surface. */
export async function listOpenCognitionScanProposals(userId: string): Promise<CognitionProposal[]> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  return (await listCognitionScanProposals(userId)).filter((proposal) => proposal.status === 'pending_review');
}

/** Recent resolved (applied / rejected / superseded) scan proposals for the approval history view. */
export async function listResolvedCognitionScanProposals(userId: string, limit = 50): Promise<CognitionProposal[]> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  const bounded = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
  const timestampOf = (proposal: CognitionProposal): number => {
    const parsed = Date.parse(proposal.resolvedAt || proposal.createdAt || '');
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return (await listCognitionScanProposals(userId))
    .filter((proposal) => proposal.status !== 'pending_review')
    .sort((a, b) => timestampOf(b) - timestampOf(a))
    .slice(0, bounded);
}

/**
 * A human decision is the only write path for scan proposals. Approve applies
 * the action through the owning layer: ontology mutations via mutateOntologyMd
 * (`ontologyMdPatch` or `md-rule:` delete fallback), skill removal by deleting
 * the package, and skill patches via the existing evolution gates. Baseline
 * versions are re-checked at apply time; a changed asset fails with baseline_changed.
 */
export async function resolveCognitionScanProposal(
  userId: string,
  proposalId: string,
  decision: CognitionScanProposalDecision,
  options: CognitionScanProposalResolveOptions = {},
): Promise<CognitionProposal> {
  if (!safeId(userId) || !safeId(proposalId)) throw new Error('invalid cognition scan proposal reference');
  if (decision !== 'approve' && decision !== 'reject') throw new Error('invalid cognition scan proposal decision');
  const resolved = await fileEditLock(`${cognitionScanProposalPath(userId, proposalId)}.resolve`).runExclusive(async () => {
    const proposal = await readCognitionScanProposal(userId, proposalId);
    if (!proposal) throw proposalError('proposal_missing', 'proposal is unavailable');
    if (proposal.status !== 'pending_review') throw proposalError('proposal_not_pending', 'proposal is already resolved');
    const at = new Date().toISOString();
    if (decision === 'reject') {
      const rejected: CognitionProposal = {
        ...proposal,
        status: 'rejected',
        resolvedAt: at,
        resolution: { decision, actor: options.actor || 'user', at },
      };
      await writeCognitionScanProposal(userId, rejected);
      if (proposal.target?.kind === 'skill' && proposal.skillErrorFingerprint) {
        recordSkillRepairCooldown(userId, {
          skillId: proposal.target.id,
          fingerprint: proposal.skillErrorFingerprint,
          reason: 'user_rejected',
        });
      }
      return rejected;
    }
    if (proposal.ontologyMdPatch) {
      const { ontologyId, expectedVersion, mutation } = proposal.ontologyMdPatch;
      if (options.actor === 'system') throw proposalError('approval_required', 'Markdown scan proposals require user approval');
      const account = captureSessionAccountGuard(userId);
      try {
        const target = readOntologyMd(userId, ontologyId);
        if (!target) throw new OntologyMdError('not_found', 'ontology unavailable');
        if (!Number.isSafeInteger(expectedVersion) || !expectedVersion) throw proposalError('baseline_changed', 'missing ontology version');
        const effectiveExpectedVersion =
          target.parsed.meta.version !== expectedVersion && canRebaseCreateOntologyPatch(proposal, target)
            ? target.parsed.meta.version
            : expectedVersion;
        const isStructuralDuplicateRule = proposal.action === 'archive_delete'
          && mutation.kind === 'deleteRule'
          && !proposal.ontologyMdSourceMessages?.length
          && proposal.evidence.structuralIssueKeys.some(key => key.startsWith('duplicate_rule:'));
        const isNonConversationEvidence = (proposal.evidence.conversationIds.length === 0
          && !proposal.ontologyMdSourceMessages?.length
          && (proposal.evidence.reviewIds.length > 0
            || proposal.evidence.usageReceiptIds.length > 0
            || proposal.evidence.structuralIssueKeys.length > 0))
          || (Boolean(proposal.sourceEnvelopeId)
            && proposal.evidence.reviewIds.length > 0
            && !proposal.ontologyMdSourceMessages?.length);
        const assertCurrent = (isStructuralDuplicateRule || isNonConversationEvidence)
          ? () => { account(); }
          : await captureMarkdownScanSources(userId, proposal);
        const sourceRef = `scan:${proposal.id}`;
        const recovered = target.versions.find(row => row.sourceRef === sourceRef);
        const appliedVersion = recovered?.version ?? (await mutateOntologyMd(userId, ontologyId, mutation, {
          expectedVersion: effectiveExpectedVersion, expectedRaw: target.raw, assertCurrent, preserveAuthority: true,
          actor: 'user', sourceRef, summary: proposal.summary || `审批应用扫描提案 ${proposal.id}`,
        })).parsed.meta.version;
        account();
        const applied: CognitionProposal = {
          ...proposal,
          status: 'applied',
          resolvedAt: at,
          resolution: {
            decision,
            actor: options.actor || 'user',
            at,
            ontologyRevision: appliedVersion,
            reason: `ontology_md_mutated:${ontologyId}@v${appliedVersion}`,
          },
        };
        await writeCognitionScanProposal(userId, applied, () => { account(); return true; });
        log.info('cognition scan ontology-md patch applied', {
          userId, proposalId, ontologyId, version: appliedVersion,
        });
        return applied;
      } catch (err) {
        if (err instanceof OntologyMdError && err.code === 'version_conflict') {
          throw proposalError('baseline_changed', 'target ontology changed since the scan; run the scan again');
        }
        if (err instanceof OntologyMdError && err.code === 'not_found') {
          throw proposalError('target_missing', 'target ontology is no longer available');
        }
        if (!(err instanceof OntologyMdError) && typeof (err as { code?: unknown })?.code === 'string') throw err;
        throw proposalError('invalid_patch', err instanceof Error ? err.message : 'ontology-md patch failed');
      }
    }
    if (proposal.action === 'archive_delete' && proposal.target?.kind === 'skill') {
      const account = captureSkillAccountGuard(userId);
      account();
      const removed = await unmarkSkillCognitionForUser(userId, proposal.target.id);
      if (!removed) throw proposalError('target_missing', 'skill is no longer a cognition asset');
      account();
      const deleted = await deleteCustomSkillForUser(userId, proposal.target.id);
      if (!deleted) throw proposalError('target_missing', 'skill package could not be deleted');
      account();
      const applied: CognitionProposal = {
        ...proposal,
        status: 'applied',
        resolvedAt: at,
        resolution: {
          decision,
          actor: options.actor || 'user',
          at,
          reason: 'skill_deleted',
        },
      };
      await writeCognitionScanProposal(userId, applied, () => { account(); return true; });
      log.info('cognition scan skill deleted', {
        userId, proposalId, skillId: proposal.target.id,
      });
      return applied;
    }
    if (proposal.action === 'merge' && proposal.target?.kind === 'skill') {
      if (!proposal.mergeInto || proposal.mergeInto.kind !== 'skill' || !proposal.skillPatch) {
        throw proposalError('unsupported_target', 'skill merge approval requires a keeper skill and a body patch');
      }
      const account = captureSkillAccountGuard(userId);
      // 合并补丁写进保留方（skillPatch 在扫描时已按保留方正文校验过 find），
      // 复用技能演进三道门与版本化晋升；晋升成功后再把副本移出认知。
      account();
      const staged = await proposeSkillEvolution(userId, {
        skillId: proposal.mergeInto.id,
        rationale: proposal.summary,
        patch: proposal.skillPatch,
        evidenceRefs: [],
      }, { ...(options.scan ? { scan: options.scan } : {}) });
      if (staged.status !== 'staged') {
        throw proposalError('skill_patch_rejected', staged.reasons.join(', ') || 'skill merge patch did not pass its gates');
      }
      account();
      const confirmed = await confirmSkillEvolution(userId, proposal.mergeInto.id, staged.proposalId, { userId }, {
        rendererAcknowledgement: { acknowledgedAt: at },
      });
      if (!confirmed.confirmed) {
        throw proposalError('skill_confirmation_failed', confirmed.reason || 'skill confirmation failed');
      }
      account();
      const promotion = await promoteConfirmedSkillEvolution(userId, proposal.mergeInto.id, staged.proposalId, {
        acknowledgedAt: at,
      }, {
        ...(options.scan ? { scan: options.scan } : {}),
        ...(options.evalModel ? { evalModel: options.evalModel } : {}),
      });
      if (!promotion.promoted) {
        throw proposalError('skill_promotion_failed', promotion.reason || 'skill merge promotion failed');
      }
      account();
      const removed = await unmarkSkillCognitionForUser(userId, proposal.target.id);
      if (!removed) {
        throw proposalError('target_missing', 'merged duplicate skill is no longer a cognition asset');
      }
      account();
      const deleted = await deleteCustomSkillForUser(userId, proposal.target.id);
      if (!deleted) throw proposalError('target_missing', 'merged duplicate skill package could not be deleted');
      account();
      const applied: CognitionProposal = {
        ...proposal,
        status: 'applied',
        resolvedAt: at,
        resolution: {
          decision,
          actor: options.actor || 'user',
          at,
          skillEvolutionProposalId: staged.proposalId,
          ...(promotion.version ? { skillVersion: promotion.version } : {}),
          reason: `skill_body_merged_into:${proposal.mergeInto.id}`,
        },
      };
      await writeCognitionScanProposal(userId, applied, () => { account(); return true; });
      log.info('cognition scan skills merged', {
        userId, proposalId, keeper: proposal.mergeInto.id, removed: proposal.target.id, version: promotion.version,
      });
      return applied;
    }
    if (proposal.action === 'merge') {
      throw proposalError('unsupported_target', 'merge approval requires skill targets');
    }
    if (proposal.action === 'modify' && proposal.target?.kind === 'skill' && proposal.skillPatches?.length) {
      const account = captureSkillAccountGuard(userId);
      const sourceEnvelopeId = typeof proposal.sourceEnvelopeId === 'string' && safeId(proposal.sourceEnvelopeId)
        ? proposal.sourceEnvelopeId
        : undefined;
      let effectiveSkillId = proposal.target.id;
      let forkedCustomId: string | undefined;
      let promoted = false;

      try {
        if (proposal.skillForkSource) {
          account();
          const { forkOfficialSkillToCustom, forkSystemSkillToCustom } = await import('../../marketplace/fork-to-custom');
          const forked = proposal.skillForkSource.sourceKind === 'system'
            ? await forkSystemSkillToCustom(userId, proposal.skillForkSource.sourceSkillId, { confirmed: true })
            : await forkOfficialSkillToCustom(userId, proposal.skillForkSource.sourceSkillId, { confirmed: true });
          effectiveSkillId = forked.customId;
          forkedCustomId = forked.customId;
          account();
          await markSkillCognitionForUser(userId, effectiveSkillId, 'manual');
        }

        const baselineDir = path.join(userSkillsDir(userId), effectiveSkillId);
        account();
        const gateCheck = await verifySkillScriptEvolution({
          userId,
          skillId: effectiveSkillId,
          baselineDir,
          patches: proposal.skillPatches,
          ...(options.scan ? { scan: options.scan } : {}),
        });
        if (!gateCheck.ok) {
          throw proposalError('skill_script_gate_failed', gateCheck.failureSummary || 'skill script verification gates failed');
        }
        account();
        const staged = await proposeSkillEvolution(userId, {
          skillId: effectiveSkillId,
          rationale: proposal.summary,
          patches: proposal.skillPatches,
          evidenceRefs: sourceEnvelopeId ? [sourceEnvelopeId] : [],
          ...(sourceEnvelopeId ? { source: { kind: 'bot_envelope' as const, envelopeId: sourceEnvelopeId } } : {}),
        }, { ...(options.scan ? { scan: options.scan } : {}) });
        if (staged.status !== 'staged') {
          throw proposalError('skill_patch_rejected', staged.reasons.join(', ') || 'skill script patches did not pass gates');
        }
        account();
        const confirmed = await confirmSkillEvolution(userId, effectiveSkillId, staged.proposalId, { userId }, {
          rendererAcknowledgement: { acknowledgedAt: at },
        });
        if (!confirmed.confirmed) {
          throw proposalError('skill_confirmation_failed', confirmed.reason || 'skill confirmation failed');
        }
        account();
        const promotion = await promoteConfirmedSkillEvolution(userId, effectiveSkillId, staged.proposalId, {
          acknowledgedAt: at,
        }, {
          ...(options.scan ? { scan: options.scan } : {}),
          ...(options.evalModel ? { evalModel: options.evalModel } : {}),
        });
        if (!promotion.promoted) {
          throw proposalError('skill_promotion_failed', promotion.reason || 'skill script promotion failed');
        }
        promoted = true;
        account();
        const applied: CognitionProposal = {
          ...proposal,
          status: 'applied',
          resolvedAt: at,
          resolution: {
            decision,
            actor: options.actor || 'user',
            at,
            skillEvolutionProposalId: staged.proposalId,
            ...(promotion.version ? { skillVersion: promotion.version } : {}),
            reason: forkedCustomId
              ? `skill_forked_and_script_promoted:${forkedCustomId}`
              : 'skill_script_patch_promoted',
          },
        };
        await writeCognitionScanProposal(userId, applied, () => { account(); return true; });
        log.info('cognition scan skill script patch promoted', {
          userId, proposalId, skillId: effectiveSkillId, forked: Boolean(forkedCustomId),
          version: promotion.version, evolutionProposalId: staged.proposalId,
        });
        return applied;
      } catch (err) {
        if (!promoted && forkedCustomId) {
          await unmarkSkillCognitionForUser(userId, forkedCustomId).catch(() => undefined);
          await deleteCustomSkillForUser(userId, forkedCustomId).catch(() => undefined);
          if (safeId(forkedCustomId)) {
            await fsp.rm(path.join(userLocalRoot(userId), 'skill-evolution', forkedCustomId), { recursive: true, force: true }).catch(() => undefined);
            await fsp.rm(path.join(userLocalRoot(userId), 'skills', 'versions', `${forkedCustomId}.json`), { force: true }).catch(() => undefined);
          }
        }
        throw err;
      }
    }
    if (proposal.action === 'modify' && proposal.target?.kind === 'skill' && proposal.skillPatch) {
      const account = captureSkillAccountGuard(userId);
      const skillId = proposal.target.id;
      const sourceEnvelopeId = typeof proposal.sourceEnvelopeId === 'string' && safeId(proposal.sourceEnvelopeId)
        ? proposal.sourceEnvelopeId
        : undefined;
      account();
      const staged = await proposeSkillEvolution(userId, {
        skillId,
        rationale: proposal.summary,
        patch: proposal.skillPatch,
        evidenceRefs: sourceEnvelopeId ? [sourceEnvelopeId] : [],
        ...(sourceEnvelopeId ? { source: { kind: 'bot_envelope' as const, envelopeId: sourceEnvelopeId } } : {}),
      }, { ...(options.scan ? { scan: options.scan } : {}) });
      if (staged.status !== 'staged') {
        throw proposalError('skill_patch_rejected', staged.reasons.join(', ') || 'skill patch did not pass its gates');
      }
      account();
      const confirmed = await confirmSkillEvolution(userId, skillId, staged.proposalId, { userId }, {
        rendererAcknowledgement: { acknowledgedAt: at },
      });
      if (!confirmed.confirmed) {
        throw proposalError('skill_confirmation_failed', confirmed.reason || 'skill confirmation failed');
      }
      account();
      const promotion = await promoteConfirmedSkillEvolution(userId, skillId, staged.proposalId, {
        acknowledgedAt: at,
      }, {
        ...(options.scan ? { scan: options.scan } : {}),
        ...(options.evalModel ? { evalModel: options.evalModel } : {}),
      });
      if (!promotion.promoted) {
        throw proposalError('skill_promotion_failed', promotion.reason || 'skill promotion failed');
      }
      // 上游整合晋升后仅当上游 scripts/* 无差异时才推进派生基线，避免吞掉未整合的脚本更新。
      let upstreamScriptsPending = false;
      if (proposal.upstream) {
        account();
        const changedScripts = detectUpstreamSkillScriptChanges(userId, skillId);
        if (changedScripts.length > 0) {
          upstreamScriptsPending = true;
        } else {
          advanceSkillForkedFromVersionForUser(userId, skillId, proposal.upstream.toVersion);
        }
      }
      account();
      const applied: CognitionProposal = {
        ...proposal,
        status: 'applied',
        resolvedAt: at,
        resolution: {
          decision,
          actor: options.actor || 'user',
          at,
          skillEvolutionProposalId: staged.proposalId,
          ...(promotion.version ? { skillVersion: promotion.version } : {}),
          reason: proposal.upstream
            ? (upstreamScriptsPending
              ? `upstream_skill_md_integrated_scripts_pending:${proposal.upstream.contentId}@${proposal.upstream.toVersion}`
              : `upstream_integrated:${proposal.upstream.contentId}@${proposal.upstream.toVersion}`)
            : 'skill_patch_promoted',
        },
      };
      await writeCognitionScanProposal(userId, applied, () => { account(); return true; });
      log.info('cognition scan skill patch promoted', {
        userId, proposalId, skillId, version: promotion.version, evolutionProposalId: staged.proposalId,
      });
      return applied;
    }
    if (proposal.action === 'create') {
      const record = proposal.createRecord;
      if (record?.kind === 'skill') {
        const account = captureSkillAccountGuard(userId);
        // 新技能走技能库的用户创建通道（等同手动建技能），再按常规纳入认知；
        // 不伪造 KSTAR 形成出处，批准动作本身就是来源。
        let skillId = typeof record.skillId === 'string' ? record.skillId.trim().toLowerCase() : '';
        if (/^[0-9]/.test(skillId)) skillId = `skill-${skillId}`.slice(0, 60).replace(/-+$/, '');
        const name = typeof record.name === 'string' ? record.name : '';
        const description = typeof record.description === 'string' ? record.description : '';
        const body = typeof record.body === 'string' ? record.body : '';
        if (!/^[a-z][a-z0-9-]{1,59}$/.test(skillId) || !name || !description || body.length < 40) {
          throw proposalError('unsupported_create', 'skill create requires a slug, display name, description and a body');
        }
        account();
        const { createCustomSkillForUser, writeCustomSkillFileCheckedForUser } = await import('../../skills');
        const created = await createCustomSkillForUser(userId, skillId, description);
        if (!created) throw proposalError('unsupported_create', 'skill package could not be created');
        let finalized = false;
        try {
          account();
          const written = writeCustomSkillFileCheckedForUser(userId, skillId, 'SKILL.md',
            `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
          if (!written.ok) {
            const detail = written.reason
              || written.report?.violations?.map((v) => v.rule).filter(Boolean).join(', ')
              || 'rejected';
            throw proposalError('unsupported_create', `skill body was rejected: ${detail}`);
          }
          account();
          if (!(await markSkillCognitionForUser(userId, skillId, 'manual'))) {
            throw proposalError('unsupported_create', 'skill could not be joined to cognition');
          }
          finalized = true;
          account();
          const applied: CognitionProposal = {
            ...proposal,
            status: 'applied',
            resolvedAt: at,
            resolution: {
              decision,
              actor: options.actor || 'user',
              at,
              reason: `skill_created_from_scan:${skillId}`,
            },
          };
          await writeCognitionScanProposal(userId, applied, () => { account(); return true; });
          log.info('cognition scan skill created', { userId, proposalId, skillId });
          return applied;
        } catch (err) {
          if (!finalized) {
            await deleteCustomSkillForUser(userId, skillId).catch(() => undefined);
          }
          throw err;
        }
      }
      throw proposalError('unsupported_create', 'create approval requires ontologyMdPatch or a skill createRecord');
    }
    if (proposal.action === 'modify') {
      throw proposalError('unsupported_target', 'modify approval requires an ontologyMdPatch or skillPatch');
    }
    if (proposal.action !== 'archive_delete') {
      throw proposalError('unsupported_action', 'this proposal action has no approval translator yet');
    }
    if (!proposal.target || proposal.target.kind !== 'ontology') {
      throw proposalError('unsupported_target', 'archive approval requires an ontology target');
    }
    const parsed = parseMdRecordRef(proposal.target.id);
    if (!parsed || parsed.kind !== 'rule') {
      throw proposalError('invalid_patch', 'archive approval requires an md-rule target or ontologyMdPatch');
    }
    if (options.actor === 'system') throw proposalError('approval_required', 'Markdown scan proposals require user approval');
    const account = captureSessionAccountGuard(userId);
    let currentDoc: ReturnType<typeof readOntologyMd>;
    try {
      currentDoc = readOntologyMd(userId, parsed.docId);
    } catch (err) {
      throw proposalError('invalid_patch', err instanceof Error ? err.message : 'invalid ontology target');
    }
    if (!currentDoc) throw proposalError('target_missing', 'target ontology is no longer available');
    if (proposal.targetVersion !== undefined && currentDoc.parsed.meta.version !== proposal.targetVersion) {
      throw proposalError('baseline_changed', 'target ontology changed since the scan; run the scan again');
    }
    const targetRule = currentDoc.parsed.rules.find(
      (r) => (r.anchorId && r.anchorId === parsed.label) || r.title.trim() === parsed.label,
    );
    if (!targetRule) {
      throw proposalError('target_missing', 'target rule is no longer available');
    }
    try {
      const hasReferencedEvidence = Boolean(
        proposal.ontologyMdSourceMessages?.length
        || proposal.evidence.conversationIds.length
        || proposal.evidence.reviewIds.length
        || proposal.evidence.usageReceiptIds.length,
      );
      const isStructuralDuplicateRule = !hasReferencedEvidence
        && (proposal.evidence.structuralIssueKeys.some(key => key.startsWith('duplicate_rule:'))
          || proposal.evidence.structuralIssueKeys.length === 0);
      const isNonConversationEvidence = (proposal.evidence.conversationIds.length === 0
        && !proposal.ontologyMdSourceMessages?.length
        && (proposal.evidence.reviewIds.length > 0
          || proposal.evidence.usageReceiptIds.length > 0
          || proposal.evidence.structuralIssueKeys.length > 0))
        || (Boolean(proposal.sourceEnvelopeId)
          && proposal.evidence.reviewIds.length > 0
          && !proposal.ontologyMdSourceMessages?.length);
      const assertCurrent = (isStructuralDuplicateRule || isNonConversationEvidence)
        ? () => { account(); }
        : await captureMarkdownScanSources(userId, proposal);
      const sourceRef = `scan:${proposal.id}`;
      const recovered = currentDoc.versions.find(row => row.sourceRef === sourceRef);
      const appliedVersion = recovered?.version ?? (await mutateOntologyMd(
        userId,
        parsed.docId,
        { kind: 'deleteRule', ruleTitle: targetRule.anchorId || targetRule.title },
        {
          expectedVersion: proposal.targetVersion ?? currentDoc.parsed.meta.version,
          expectedRaw: currentDoc.raw,
          assertCurrent,
          preserveAuthority: true,
          actor: 'user',
          sourceRef,
          summary: proposal.summary || `审批应用扫描提案 ${proposal.id}`,
        },
      )).parsed.meta.version;
      account();
      const applied: CognitionProposal = {
        ...proposal,
        status: 'applied',
        resolvedAt: at,
        resolution: {
          decision,
          actor: options.actor || 'user',
          at,
          ontologyRevision: appliedVersion,
          reason: `ontology_md_mutated:${parsed.docId}@v${appliedVersion}`,
        },
      };
      await writeCognitionScanProposal(userId, applied, () => { account(); return true; });
      log.info('cognition scan md-rule deleted', {
        userId, proposalId, ontologyId: parsed.docId, target: proposal.target.id, version: appliedVersion,
      });
      return applied;
    } catch (err) {
      if (err instanceof OntologyMdError && err.code === 'version_conflict') {
        throw proposalError('baseline_changed', 'target ontology changed since the scan; run the scan again');
      }
      if (err instanceof OntologyMdError && err.code === 'not_found') {
        throw proposalError('target_missing', 'target ontology is no longer available');
      }
      if (!(err instanceof OntologyMdError) && typeof (err as { code?: unknown })?.code === 'string') throw err;
      throw proposalError('invalid_patch', err instanceof Error ? err.message : 'ontology-md delete failed');
    }
  });
  notifyCognitionWrite(userId, 'cognition-scan', 'update', proposalId);
  return resolved;
}
