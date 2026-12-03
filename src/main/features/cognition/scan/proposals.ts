import { createLogger } from '../../../logger';
import { safeId } from '../../../storage';
import { fileEditLock } from '../../../util/locks';
import { markSkillCognitionForUser, unmarkSkillCognitionForUser } from '../skill-home';
import { advanceSkillForkedFromVersionForUser, deleteCustomSkillForUser } from '../../skills';
import { commitOntologyCommand } from '../ontology/service';
import {
  confirmSkillEvolution,
  promoteConfirmedSkillEvolution,
  proposeSkillEvolution,
} from '../../skill_evolution/service';
import type { SkillEvalRunModel } from '../../skill_evolution/eval-runner';
import { readOntologyDocument } from '../ontology/service';
import { normalizeOntologyPatch, validateOntologyPatch } from './patch-guard';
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

/** Only currently reviewable proposals belong on the approval surface. */
export async function listOpenCognitionScanProposals(userId: string): Promise<CognitionProposal[]> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  return (await listCognitionScanProposals(userId)).filter((proposal) => proposal.status === 'pending_review');
}

/**
 * A human decision is the only write path for scan proposals. Approve applies
 * the action through the owning command layer: ontology archive/merge/modify/
 * create via commitOntologyCommand, skill removal by deleting the package,
 * skill patches via the existing evolution gates. Baseline versions
 * are re-checked at apply time; a changed asset fails with baseline_changed.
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
      if (!proposal.target || proposal.target.kind !== 'ontology' || !proposal.mergeInto || proposal.mergeInto.kind !== 'ontology') {
        throw proposalError('unsupported_target', 'merge approval requires two ontology targets');
      }
      const document = readOntologyDocument(userId);
      const source = document.records[proposal.target.id];
      const target = document.records[proposal.mergeInto.id];
      if (!source || !target) throw proposalError('target_missing', 'one merge target is no longer available');
      if (source.status !== 'active' || target.status !== 'active') throw proposalError('target_not_active', 'merge targets must both be active');
      if ((proposal.targetVersion !== undefined && source.version !== proposal.targetVersion)
        || (proposal.mergeIntoVersion !== undefined && target.version !== proposal.mergeIntoVersion)) {
        throw proposalError('baseline_changed', 'merge targets changed since the scan; run the scan again');
      }
      const commandId = `scan-${proposal.id}`;
      const receipt = await commitOntologyCommand(userId, {
        commandId,
        expectedRevision: document.revision,
        actions: [{
          intent: 'merge',
          recordId: proposal.target.id,
          expectedVersion: source.version,
          targetId: proposal.mergeInto.id,
          expectedTargetVersion: target.version,
          sourceLabel: `Cognition scan approval ${proposal.id}`,
        }],
      });
      const ontologyRevision = receipt.receipt?.revision ?? readOntologyDocument(userId).revision;
      const applied: CognitionProposal = {
        ...proposal,
        status: 'applied',
        resolvedAt: at,
        resolution: { decision, actor: options.actor || 'user', at, commandId, ontologyRevision },
      };
      await writeCognitionScanProposal(userId, applied);
      log.info('cognition scan proposal merged', {
        userId, proposalId, source: proposal.target.id, target: proposal.mergeInto.id, revision: ontologyRevision,
      });
      return applied;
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
      if (!record || !['rule', 'entity', 'assertion', 'skill'].includes(String(record.kind))
        || (record.kind !== 'assertion' && record.kind !== 'skill' && typeof record.name !== 'string')
        || (record.kind !== 'skill' && (typeof record.moduleId !== 'string' || !record.moduleId))) {
        throw proposalError('unsupported_create', 'create approval requires a bounded rule, entity, assertion or skill record');
      }
      if (record.kind === 'skill') {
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
      const moduleId = typeof record.moduleId === 'string' ? record.moduleId : '';
      if (!moduleId) throw proposalError('unsupported_create', 'create requires a module id');
      const document = readOntologyDocument(userId);
      const module = document.records[moduleId];
      if (!module || module.kind !== 'module' || module.status !== 'active') {
        throw proposalError('target_missing', 'create module is no longer active');
      }
      if (record.kind === 'rule' && typeof record.requirement !== 'string') {
        throw proposalError('unsupported_create', 'rule create requires a requirement');
      }
      if (record.kind === 'entity') {
        if (typeof record.typeId !== 'string' || typeof record.description !== 'string') {
          throw proposalError('unsupported_create', 'entity create requires typeId and description');
        }
        const type = document.records[record.typeId];
        if (!type || type.kind !== 'definition' || type.status !== 'active' || type.definitionKind !== 'type') {
          throw proposalError('target_missing', 'entity type is no longer active');
        }
      }
      if (record.kind === 'assertion') {
        if (typeof record.subjectId !== 'string' || typeof record.definitionId !== 'string') {
          throw proposalError('unsupported_create', 'assertion create requires subjectId and definitionId');
        }
        const subject = document.records[record.subjectId];
        const definition = document.records[record.definitionId];
        if (!subject || subject.kind !== 'entity' || subject.status !== 'active'
          || !definition || definition.kind !== 'definition' || definition.status !== 'active'
          || definition.definitionKind !== 'attribute' || definition.valueType !== 'text') {
          throw proposalError('target_missing', 'assertion subject or text attribute is no longer active');
        }
      }
      const commandId = `scan-${proposal.id}`;
      const recordId = `scan-${proposal.id.slice(4)}`;
      const receipt = await commitOntologyCommand(userId, {
        commandId,
        expectedRevision: document.revision,
        actions: [{
          intent: 'create',
          recordId,
          record,
          sourceLabel: `Cognition scan approval ${proposal.id}`,
        }],
      });
      const ontologyRevision = receipt.receipt?.revision ?? readOntologyDocument(userId).revision;
      const applied: CognitionProposal = {
        ...proposal,
        status: 'applied',
        resolvedAt: at,
        resolution: { decision, actor: options.actor || 'user', at, commandId, ontologyRevision },
      };
      await writeCognitionScanProposal(userId, applied);
      log.info('cognition scan proposal created', {
        userId, proposalId, recordId, revision: ontologyRevision,
      });
      return applied;
    }
    if (proposal.action === 'modify') {
      if (!proposal.target || proposal.target.kind !== 'ontology' || !proposal.patch) {
        throw proposalError('unsupported_target', 'modify approval requires an ontology target and patch');
      }
      const document = readOntologyDocument(userId);
      const record = document.records[proposal.target.id];
      if (!record) throw proposalError('target_missing', 'target is no longer available');
      if (record.status !== 'active') throw proposalError('target_not_active', 'target is no longer active');
      if (proposal.targetVersion !== undefined && record.version !== proposal.targetVersion) {
        throw proposalError('baseline_changed', 'target changed since the scan; run the scan again');
      }
      const allowed = record.kind === 'rule'
        ? new Set(['name', 'requirement', 'conversationGuidance', 'applicableWhen', 'forbiddenWhen', 'exception'])
        : record.kind === 'entity' ? new Set(['description', 'aliases']) : new Set<string>();
      const keys = Object.keys(proposal.patch);
      if (!keys.length || keys.some((key) => !allowed.has(key))) {
        throw proposalError('unsupported_patch', 'patch fields are not allowed for this asset');
      }
      const patch = normalizeOntologyPatch(proposal.patch);
      const merged = validateOntologyPatch(record, patch);
      if (merged.ok === false) {
        const detail = merged.issues.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message)).join('; ');
        throw proposalError('invalid_patch', `proposal patch does not fit the target record${detail ? ` (${detail})` : ''}`);
      }
      const commandId = `scan-${proposal.id}`;
      const receipt = await commitOntologyCommand(userId, {
        commandId,
        expectedRevision: document.revision,
        actions: [{
          intent: 'update',
          recordId: proposal.target.id,
          expectedVersion: record.version,
          patch,
          sourceLabel: `Cognition scan approval ${proposal.id}`,
        }],
      });
      const ontologyRevision = receipt.receipt?.revision ?? readOntologyDocument(userId).revision;
      const applied: CognitionProposal = {
        ...proposal,
        patch,
        status: 'applied',
        resolvedAt: at,
        resolution: { decision, actor: options.actor || 'user', at, commandId, ontologyRevision },
      };
      await writeCognitionScanProposal(userId, applied);
      log.info('cognition scan proposal modified', {
        userId, proposalId, target: proposal.target.id, revision: ontologyRevision,
      });
      return applied;
    }
    if (proposal.action !== 'archive_delete') {
      throw proposalError('unsupported_action', 'this proposal action has no approval translator yet');
    }
    if (!proposal.target || proposal.target.kind !== 'ontology') {
      throw proposalError('unsupported_target', 'archive approval requires an ontology target');
    }
    const document = readOntologyDocument(userId);
    const record = document.records[proposal.target.id];
    if (!record) throw proposalError('target_missing', 'target is no longer available');
    if (record.status !== 'active') throw proposalError('target_not_active', 'target is no longer active');
    if (proposal.targetVersion !== undefined && record.version !== proposal.targetVersion) {
      throw proposalError('baseline_changed', 'target changed since the scan; run the scan again');
    }
    const commandId = `scan-${proposal.id}`;
    const receipt = await commitOntologyCommand(userId, {
      commandId,
      expectedRevision: document.revision,
      actions: [{
        intent: 'archive',
        recordId: proposal.target.id,
        expectedVersion: record.version,
        sourceLabel: `Cognition scan approval ${proposal.id}`,
      }],
    });
    const ontologyRevision = receipt.receipt?.revision ?? readOntologyDocument(userId).revision;
    const applied: CognitionProposal = {
      ...proposal,
      status: 'applied',
      resolvedAt: at,
      resolution: {
        decision,
        actor: options.actor || 'user',
        at,
        commandId,
        ontologyRevision,
      },
    };
    await writeCognitionScanProposal(userId, applied);
    log.info('cognition scan proposal applied', {
      userId, proposalId, action: proposal.action, target: proposal.target.id, revision: ontologyRevision,
    });
    return applied;
  });
}
