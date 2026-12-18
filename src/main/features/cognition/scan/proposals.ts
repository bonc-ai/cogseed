import { createLogger } from '../../../logger';
import { readJsonl, safeId } from '../../../storage';
import { fileEditLock } from '../../../util/locks';
import { conversationMessageReadFile } from '../../../util/project-layout';
import { captureSessionAccountGuard } from '../../../model/core-agent/session-store';
import { markSkillCognitionForUser, unmarkSkillCognitionForUser } from '../skill-home';
import { advanceSkillForkedFromVersionForUser, deleteCustomSkillForUser } from '../../skills';
import {
  confirmSkillEvolution,
  promoteConfirmedSkillEvolution,
  proposeSkillEvolution,
} from '../../skill_evolution/service';
import type { SkillEvalRunModel } from '../../skill_evolution/eval-runner';
import { parseMdRecordRef } from '../ontology-md/ref-id';
import { mutateOntologyMd, OntologyMdError, readOntologyMd } from '../ontology-md/store';
import { captureConversationSourceScopeGuard, getConversationSourceSnapshot } from '../../chats';
import { cognitionSourceControlSnapshot, isCognitionSourceEnabled } from '../../recall/source-control';
import { prepareTaskLearningWriteGuard } from '../../recall/task-learning-boundary';
import type { CognitionSourceRef } from '../../recall/source-service';
import { cognitionMessageSourceId } from '../../recall/source-identity';
import { cognitionScanMessageHash } from './snapshot';
import { cognitionScanProposalPath } from './paths';
import { listCognitionScanProposals, readCognitionScanProposal, writeCognitionScanProposal } from './store';
import type { CognitionProposal } from './types';

const log = createLogger('cognition.scan.proposals');

export type CognitionScanProposalDecision = 'approve' | 'reject';

export interface CognitionScanProposalResolveOptions {
  actor?: 'user' | 'system';
  scan?: (dir: string) => Promise<{ blocked: boolean; detail?: string }>;
  evalModel?: SkillEvalRunModel;
}

function proposalError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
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
  return fileEditLock(`${cognitionScanProposalPath(userId, proposalId)}.resolve`).runExclusive(async () => {
    const proposal = await readCognitionScanProposal(userId, proposalId);
    if (!proposal) throw proposalError('proposal_missing', 'proposal is unavailable');
    const { isKstarOntologyMdProposalId, resolveKstarOntologyMdProposal } = await import('../../kstar/evolution-ontology-md');
    // Use the reserved KSTAR proposal identity so a changed work-order or
    // patch field cannot route the proposal to generic scan approval.
    if (isKstarOntologyMdProposalId(proposalId) || proposal.workOrderId.startsWith('kstar-')) {
      return resolveKstarOntologyMdProposal(userId, proposal, decision, options.actor ?? 'user');
    }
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
        const isStructuralDuplicateRule = proposal.action === 'archive_delete'
          && mutation.kind === 'deleteRule'
          && !proposal.ontologyMdSourceMessages?.length
          && proposal.evidence.structuralIssueKeys.some(key => key.startsWith('duplicate_rule:'));
        const isNonConversationEvidence = proposal.evidence.conversationIds.length === 0
          && !proposal.ontologyMdSourceMessages?.length
          && (proposal.evidence.reviewIds.length > 0
            || proposal.evidence.usageReceiptIds.length > 0
            || proposal.evidence.structuralIssueKeys.length > 0);
        const assertCurrent = (isStructuralDuplicateRule || isNonConversationEvidence)
          ? () => { account(); }
          : await captureMarkdownScanSources(userId, proposal);
        const sourceRef = `scan:${proposal.id}`;
        const recovered = target.versions.find(row => row.sourceRef === sourceRef);
        const appliedVersion = recovered?.version ?? (await mutateOntologyMd(userId, ontologyId, mutation, {
          expectedVersion, expectedRaw: target.raw, assertCurrent, preserveAuthority: true,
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
      const removed = await unmarkSkillCognitionForUser(userId, proposal.target.id);
      if (!removed) throw proposalError('target_missing', 'skill is no longer a cognition asset');
      const deleted = await deleteCustomSkillForUser(userId, proposal.target.id);
      if (!deleted) throw proposalError('target_missing', 'skill package could not be deleted');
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
      await writeCognitionScanProposal(userId, applied);
      log.info('cognition scan skill deleted', {
        userId, proposalId, skillId: proposal.target.id,
      });
      return applied;
    }
    if (proposal.action === 'merge' && proposal.target?.kind === 'skill') {
      if (!proposal.mergeInto || proposal.mergeInto.kind !== 'skill' || !proposal.skillPatch) {
        throw proposalError('unsupported_target', 'skill merge approval requires a keeper skill and a body patch');
      }
      // 合并补丁写进保留方（skillPatch 在扫描时已按保留方正文校验过 find），
      // 复用技能演进三道门与版本化晋升；晋升成功后再把副本移出认知。
      const staged = await proposeSkillEvolution(userId, {
        skillId: proposal.mergeInto.id,
        rationale: proposal.summary,
        patch: proposal.skillPatch,
        evidenceRefs: [],
      }, { ...(options.scan ? { scan: options.scan } : {}) });
      if (staged.status !== 'staged') {
        throw proposalError('skill_patch_rejected', staged.reasons.join(', ') || 'skill merge patch did not pass its gates');
      }
      const confirmed = await confirmSkillEvolution(userId, proposal.mergeInto.id, staged.proposalId, { userId }, {
        rendererAcknowledgement: { acknowledgedAt: at },
      });
      if (!confirmed.confirmed) {
        throw proposalError('skill_confirmation_failed', confirmed.reason || 'skill confirmation failed');
      }
      const promotion = await promoteConfirmedSkillEvolution(userId, proposal.mergeInto.id, staged.proposalId, {
        acknowledgedAt: at,
      }, {
        ...(options.scan ? { scan: options.scan } : {}),
        ...(options.evalModel ? { evalModel: options.evalModel } : {}),
      });
      if (!promotion.promoted) {
        throw proposalError('skill_promotion_failed', promotion.reason || 'skill merge promotion failed');
      }
      const removed = await unmarkSkillCognitionForUser(userId, proposal.target.id);
      if (!removed) {
        throw proposalError('target_missing', 'merged duplicate skill is no longer a cognition asset');
      }
      const deleted = await deleteCustomSkillForUser(userId, proposal.target.id);
      if (!deleted) throw proposalError('target_missing', 'merged duplicate skill package could not be deleted');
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
      await writeCognitionScanProposal(userId, applied);
      log.info('cognition scan skills merged', {
        userId, proposalId, keeper: proposal.mergeInto.id, removed: proposal.target.id, version: promotion.version,
      });
      return applied;
    }
    if (proposal.action === 'merge') {
      throw proposalError('unsupported_target', 'merge approval requires skill targets');
    }
    if (proposal.action === 'modify' && proposal.target?.kind === 'skill' && proposal.skillPatch) {
      const skillId = proposal.target.id;
      const staged = await proposeSkillEvolution(userId, {
        skillId,
        rationale: proposal.summary,
        patch: proposal.skillPatch,
        evidenceRefs: [],
      }, { ...(options.scan ? { scan: options.scan } : {}) });
      if (staged.status !== 'staged') {
        throw proposalError('skill_patch_rejected', staged.reasons.join(', ') || 'skill patch did not pass its gates');
      }
      const confirmed = await confirmSkillEvolution(userId, skillId, staged.proposalId, { userId }, {
        rendererAcknowledgement: { acknowledgedAt: at },
      });
      if (!confirmed.confirmed) {
        throw proposalError('skill_confirmation_failed', confirmed.reason || 'skill confirmation failed');
      }
      const promotion = await promoteConfirmedSkillEvolution(userId, skillId, staged.proposalId, {
        acknowledgedAt: at,
      }, {
        ...(options.scan ? { scan: options.scan } : {}),
        ...(options.evalModel ? { evalModel: options.evalModel } : {}),
      });
      if (!promotion.promoted) {
        throw proposalError('skill_promotion_failed', promotion.reason || 'skill promotion failed');
      }
      // 上游整合晋升后把副本派生基线推进到已整合版本，避免重复提案同一更新。
      if (proposal.upstream) {
        advanceSkillForkedFromVersionForUser(userId, skillId, proposal.upstream.toVersion);
      }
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
            ? `upstream_integrated:${proposal.upstream.contentId}@${proposal.upstream.toVersion}`
            : 'skill_patch_promoted',
        },
      };
      await writeCognitionScanProposal(userId, applied);
      log.info('cognition scan skill patch promoted', {
        userId, proposalId, skillId, version: promotion.version, evolutionProposalId: staged.proposalId,
      });
      return applied;
    }
    if (proposal.action === 'create') {
      const record = proposal.createRecord;
      if (record?.kind === 'skill') {
        // 新技能走技能库的用户创建通道（等同手动建技能），再按常规纳入认知；
        // 不伪造 KSTAR 形成出处，批准动作本身就是来源。
        const skillId = typeof record.skillId === 'string' ? record.skillId : '';
        const name = typeof record.name === 'string' ? record.name : '';
        const description = typeof record.description === 'string' ? record.description : '';
        const body = typeof record.body === 'string' ? record.body : '';
        if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(skillId) || !name || !description || body.length < 40) {
          throw proposalError('unsupported_create', 'skill create requires a slug, display name, description and a body');
        }
        const { createCustomSkillForUser, writeCustomSkillFileCheckedForUser } = await import('../../skills');
        const created = await createCustomSkillForUser(userId, skillId, description);
        if (!created) throw proposalError('unsupported_create', 'skill package could not be created');
        const written = writeCustomSkillFileCheckedForUser(userId, skillId, 'SKILL.md',
          `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
        if (!written.ok) throw proposalError('unsupported_create', `skill body was rejected: ${written.reason}`);
        if (!(await markSkillCognitionForUser(userId, skillId, 'manual'))) {
          throw proposalError('unsupported_create', 'skill could not be joined to cognition');
        }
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
        await writeCognitionScanProposal(userId, applied);
        log.info('cognition scan skill created', { userId, proposalId, skillId });
        return applied;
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
      const isNonConversationEvidence = proposal.evidence.conversationIds.length === 0
        && !proposal.ontologyMdSourceMessages?.length
        && (proposal.evidence.reviewIds.length > 0
          || proposal.evidence.usageReceiptIds.length > 0
          || proposal.evidence.structuralIssueKeys.length > 0);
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
}
