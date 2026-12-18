/**
 * Unified 4-way Skill Evolution Policy (`SKILL处理规则.md`).
 *
 * Classifies every skill into one of four governance categories so KSTAR review,
 * task-time edits, and nightly scans treat all sources consistently:
 *   1. `self_built`: user custom skills (`cloud/skills/<id>`) -> `evolve_direct`
 *   2. `platform_or_system_capability`: marketplace or open builtin capabilities -> `fork_then_evolve`
 *   3. `system_protocol`: internal system protocol skills (creators/installer/etc.) -> `advise_only`
 *   4. `external_or_private`: ~/.claude, ~/.codex, ws-*, or agent-private skills -> `use_only`
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  agentEvolvedSkillsDir,
  agentPrivateSkillsDir,
  userMarketplaceAgentSkillsDir,
  userMarketplaceSkillsDir,
  userSkillsDir,
  userSystemSkillsDir,
} from '../../../paths';
import { safeId } from '../../../storage';
import { AGENT_BUILTIN_CAPABILITIES } from '../../agent_builtin_capabilities';
import { isSelfBuiltSkillForUser } from '../../skills';

export type SkillEvolutionClass =
  | 'self_built'
  | 'platform_or_system_capability'
  | 'system_protocol'
  | 'external_or_private';

export type SkillEvolutionAction =
  | 'evolve_direct'
  | 'fork_then_evolve'
  | 'advise_only'
  | 'use_only';

export interface SkillEvolutionPolicy {
  skillId: string;
  sourceClass: SkillEvolutionClass;
  action: SkillEvolutionAction;
  allowAutoPatch: boolean;
  allowForkToCognition: boolean;
  reason: string;
}

const CAPABILITY_NAMES = new Set(AGENT_BUILTIN_CAPABILITIES.map((cap) => cap.name));

function normalizeSkillId(rawSkillId: string): string {
  return String(rawSkillId || '').trim().replace(/^skill:/i, '');
}

function resolveCandidateSkillIds(rawSkillId: string): string[] {
  const base = normalizeSkillId(rawSkillId);
  if (!base) return [];
  if (/^skill-/i.test(base) && base.length > 6) {
    return [base, base.slice(6)];
  }
  return [base];
}

function hasSkillMarkdown(rootDir: string, skillId: string): boolean {
  const base = path.resolve(rootDir);
  const candidate = path.resolve(base, skillId, 'SKILL.md');
  if (!candidate.startsWith(base + path.sep)) return false;
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function classifySkillEvolutionPolicy(
  userId: string,
  rawSkillId: string,
  opts: { agentId?: string } = {},
): SkillEvolutionPolicy {
  const candidates = resolveCandidateSkillIds(rawSkillId);
  const primaryId = candidates[0] ?? '';
  if (
    !primaryId
    || primaryId.startsWith('claude:')
    || primaryId.startsWith('codex:')
    || primaryId.startsWith('ws-')
    || !safeId(primaryId)
  ) {
    return {
      skillId: primaryId,
      sourceClass: 'external_or_private',
      action: 'use_only',
      allowAutoPatch: false,
      allowForkToCognition: false,
      reason: 'external_or_workspace_skill',
    };
  }

  for (const skillId of candidates) {
    if (!safeId(skillId)) continue;

    // Self-built cognitive skills in <uid>/cloud/skills/<id> can evolve directly via KSTAR.
    if (isSelfBuiltSkillForUser(userId, skillId) || (safeId(userId) && hasSkillMarkdown(userSkillsDir(userId), skillId))) {
      return {
        skillId,
        sourceClass: 'self_built',
        action: 'evolve_direct',
        allowAutoPatch: true,
        allowForkToCognition: false,
        reason: 'self_built_cognition_skill',
      };
    }

    if (safeId(userId) && hasSkillMarkdown(userSystemSkillsDir(userId), skillId)) {
      if (CAPABILITY_NAMES.has(skillId)) {
        return {
          skillId,
          sourceClass: 'platform_or_system_capability',
          action: 'fork_then_evolve',
          allowAutoPatch: false,
          allowForkToCognition: true,
          reason: 'system_capability_requires_fork',
        };
      }
      return {
        skillId,
        sourceClass: 'system_protocol',
        action: 'advise_only',
        allowAutoPatch: false,
        allowForkToCognition: false,
        reason: 'system_protocol_advise_only',
      };
    }

    if (safeId(userId) && hasSkillMarkdown(userMarketplaceSkillsDir(userId), skillId)) {
      return {
        skillId,
        sourceClass: 'platform_or_system_capability',
        action: 'fork_then_evolve',
        allowAutoPatch: false,
        allowForkToCognition: true,
        reason: 'marketplace_skill_requires_fork',
      };
    }

    if (safeId(userId) && opts.agentId && safeId(opts.agentId)) {
      const privateRoots = [
        agentPrivateSkillsDir(userId, opts.agentId),
        agentEvolvedSkillsDir(userId, opts.agentId),
        userMarketplaceAgentSkillsDir(userId, opts.agentId),
      ];
      if (privateRoots.some((root) => hasSkillMarkdown(root, skillId))) {
        return {
          skillId,
          sourceClass: 'external_or_private',
          action: 'use_only',
          allowAutoPatch: false,
          allowForkToCognition: false,
          reason: 'agent_private_skill_use_only',
        };
      }
    }
  }

  return {
    skillId: primaryId,
    sourceClass: 'external_or_private',
    action: 'use_only',
    allowAutoPatch: false,
    allowForkToCognition: false,
    reason: 'external_or_agent_private_skill',
  };
}
