/**
 * Dual-home Harness Skill bridge for `ONTOLOGY.md` <-> `SKILL.md`.
 *
 * Resolves installed skill metadata directly from disk (avoiding `#core-agent` imports)
 * and surfaces compact L1.5 pointers whenever matched ontology rules, entities, or
 * module links point to `[[skill:<slug>]]`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  agentEvolvedSkillsDir,
  agentPrivateSkillsDir,
  userMarketplaceSkillsDir,
  userSkillsDir,
  userSystemSkillsDir,
} from '../../../paths';
import { safeId } from '../../../storage';
import { isSkillEnabled } from '../../component_enabled';
import { isContentDisabled } from '../../marketplace/installed-version';
import { parseSkillFrontmatter } from '../../skills';
import type { OntologyMdTaskScope } from '../ontology-md/task-scope';
import { normalizeOntologySearchText, ontologySearchScore } from '../ontology-shared/search-text';
import { classifyWikiTarget } from '../ontology-md/model';
import { ontologyMdVisibleToTask } from '../ontology-md/standing';
import { listOntologiesMd, readOntologyMd } from '../ontology-md/store';
import { safeMdReadRefId } from '../ontology-md/ref-id';

export const DEFAULT_MAX_LINKED_SKILLS = 4;
export const DEFAULT_MAX_LINKED_SKILL_CHARS = 700;

export interface HarnessSkillMeta {
  skillId: string;
  title: string;
  description: string;
  version?: string;
  location: 'custom' | 'marketplace' | 'system' | 'agent_private';
}

export interface HarnessSkillPointer {
  skillId: string;
  title: string;
  description: string;
  sourceOntologyId: string;
  sourceLabel: string;
  location: HarnessSkillMeta['location'];
}

export interface ResolveSkillMetaOptions {
  disabledSkillIds?: ReadonlySet<string>;
  allowedSkillIds?: ReadonlySet<string>;
  agentId?: string;
  /** Read-only UI deep-link resolution may jump to user-owned skills regardless of ownerAgent. */
  allowAnyOwnerAgent?: boolean;
}

export interface CollectLinkedSkillOptions extends ResolveSkillMetaOptions {
  turnText: string;
  scope?: OntologyMdTaskScope;
  matchedRuleIds?: readonly string[];
  excludeRecordIds?: ReadonlySet<string>;
  maxPointers?: number;
}

function cleanText(value: unknown, max: number): string {
  const clean = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

function isSkillPermitted(
  userId: string,
  skillId: string,
  opts: ResolveSkillMetaOptions,
): boolean {
  if (!safeId(skillId)) return false;
  if (opts.disabledSkillIds?.has(skillId)) return false;
  if (opts.allowedSkillIds && !opts.allowedSkillIds.has(skillId)) return false;
  try {
    if (!isSkillEnabled(userId, skillId) || isContentDisabled(userId, skillId)) return false;
  } catch {
    // Allow isolated tests without marketplace state files to proceed.
  }
  return true;
}

function resolveCandidateSkillIds(rawSkillId: string): string[] {
  const base = String(rawSkillId || '').trim().replace(/^skill:/i, '');
  if (!base) return [];
  if (/^skill-/i.test(base) && base.length > 6) {
    return [base, base.slice(6)];
  }
  return [base];
}

/** Resolve metadata for one installed custom or marketplace skill without touching `#core-agent`. */
export function resolveInstalledSkillMeta(
  userId: string,
  rawSkillId: string,
  opts: ResolveSkillMetaOptions = {},
): HarnessSkillMeta | null {
  const candidateIds = resolveCandidateSkillIds(rawSkillId).filter((id) => isSkillPermitted(userId, id, opts));
  if (!candidateIds.length) return null;

  const candidates: Array<{ root: string; location: HarnessSkillMeta['location'] }> = [
    { root: userSkillsDir(userId), location: 'custom' },
    { root: userMarketplaceSkillsDir(userId), location: 'marketplace' },
    { root: userSystemSkillsDir(userId), location: 'system' },
    ...(opts.agentId && safeId(opts.agentId)
      ? [
          { root: agentPrivateSkillsDir(userId, opts.agentId), location: 'agent_private' as const },
          { root: agentEvolvedSkillsDir(userId, opts.agentId), location: 'agent_private' as const },
        ]
      : []),
  ];

  for (const skillId of candidateIds) {
    for (const candidate of candidates) {
      const base = path.resolve(candidate.root);
      const skillMd = path.resolve(base, skillId, 'SKILL.md');
      if (!skillMd.startsWith(base + path.sep)) continue;
      try {
        if (!fs.existsSync(skillMd)) continue;
        const resolvedRoot = fs.realpathSync(base);
        const resolvedFile = fs.realpathSync(skillMd);
        if (!resolvedFile.startsWith(resolvedRoot + path.sep)) return null;
        const raw = fs.readFileSync(resolvedFile, 'utf8');
        const fm = parseSkillFrontmatter(raw) as Record<string, unknown>;
        const ownerAgent = typeof fm.ownerAgent === 'string' ? fm.ownerAgent.trim() : '';
        if (ownerAgent && !opts.allowAnyOwnerAgent && ownerAgent !== opts.agentId) return null;
        const title = cleanText(fm.name, 80) || skillId;
        const description = cleanText(fm.description, 220);
        const version = cleanText(fm.version, 40) || undefined;
        return {
          skillId,
          title,
          description,
          ...(version ? { version } : {}),
          location: candidate.location,
        };
      } catch {
        continue;
      }
    }
  }
  return null;
}

function skillTargetFromRaw(raw: string): string | null {
  const parsed = classifyWikiTarget(raw);
  if (parsed.targetKind !== 'skill') return null;
  const slug = parsed.target.trim();
  return safeId(slug) ? slug : null;
}

/** Collect deduplicated installed skills referenced by matched `ONTOLOGY.md` rules, entities, or links. */
export function collectLinkedSkillPointers(
  userId: string,
  options: CollectLinkedSkillOptions,
): HarnessSkillPointer[] {
  const turnText = String(options.turnText || '').trim();
  const normalizedTurn = normalizeOntologySearchText(turnText);
  const turnLower = turnText.toLowerCase();
  const matchedRuleSet = new Set(options.matchedRuleIds || []);
  const maxPointers = Math.max(0, options.maxPointers ?? DEFAULT_MAX_LINKED_SKILLS);
  if (maxPointers === 0 || (!normalizedTurn && matchedRuleSet.size === 0)) return [];

  const summaries = listOntologiesMd(userId, { includeArchived: false });
  const pointers: HarnessSkillPointer[] = [];
  const seenSkills = new Set<string>();

  const pushSkill = (rawSkillId: string, sourceOntologyId: string, sourceLabel: string): void => {
    if (pointers.length >= maxPointers) return;
    const skillId = rawSkillId.trim();
    if (!skillId || seenSkills.has(skillId)) return;
    const meta = resolveInstalledSkillMeta(userId, skillId, {
      ...options,
      ...(options.agentId ?? options.scope?.agentId ? { agentId: options.agentId ?? options.scope?.agentId } : {}),
    });
    if (!meta) return;
    seenSkills.add(meta.skillId);
    pointers.push({
      skillId: meta.skillId,
      title: meta.title,
      description: meta.description,
      sourceOntologyId,
      sourceLabel,
      location: meta.location,
    });
  };

  for (const summary of summaries) {
    if (pointers.length >= maxPointers) break;
    const doc = readOntologyMd(userId, summary.id);
    if (!doc) continue;
    const { meta, rules, entities } = doc.parsed;
    if (!ontologyMdVisibleToTask(meta, options.scope)) continue;

    // 1. Rules matched by L1.5 pointers or lexical condition/title overlap in this turn.
    for (const rule of rules) {
      if (pointers.length >= maxPointers) break;
      const skillTargets = rule.links.map(skillTargetFromRaw).filter((v): v is string => Boolean(v));
      if (!skillTargets.length) continue;

      const recordId = safeMdReadRefId('rule', doc.id, rule.title, rule.anchorId);
      if (options.excludeRecordIds?.has(recordId)) continue;
      const matched = matchedRuleSet.has(recordId)
        || (normalizedTurn.length >= 2 && ontologySearchScore([rule.title, rule.condition], normalizedTurn) > 0);
      if (!matched) continue;

      for (const target of skillTargets) {
        pushSkill(target, doc.id, `${meta.title || doc.id} · ${rule.title}`);
      }
    }

    // 2. Entities explicitly mentioned in this turn carrying `skill:` relations.
    for (const entity of entities) {
      if (pointers.length >= maxPointers) break;
      if (!entity.name || entity.name.length < 2) continue;
      if (!turnLower.includes(entity.name.toLowerCase())) continue;
      for (const rel of entity.relations) {
        if (rel.targetKind !== 'skill') continue;
        const slug = rel.target.trim();
        if (safeId(slug)) {
          pushSkill(slug, doc.id, `${entity.name} (${rel.predicate})`);
        }
      }
    }

    // 3. Top-level ontology links when the ontology module itself is mentioned in the turn.
    const moduleMatched = (meta.title && meta.title.length >= 2 && turnLower.includes(meta.title.toLowerCase()))
      || (doc.id.length >= 3 && turnLower.includes(doc.id.toLowerCase()));
    if (moduleMatched) {
      for (const link of meta.links) {
        const slug = skillTargetFromRaw(link.target);
        if (slug) {
          pushSkill(slug, doc.id, `${meta.title || doc.id}${link.relation ? ` · ${link.relation}` : ''}`);
        }
      }
    }
  }

  return pointers;
}

/** Render linked ontology-referenced skills as a compact prompt pointer block within budget. */
export function renderLinkedSkillPointerBlock(
  pointers: readonly HarnessSkillPointer[],
  maxChars = DEFAULT_MAX_LINKED_SKILL_CHARS,
): string {
  if (!pointers.length) return '';
  const lines: string[] = [];
  let usedChars = 0;

  for (const pointer of pointers) {
    const desc = pointer.description ? `: ${pointer.description}` : '';
    const line = `- \`${pointer.skillId}\` (${pointer.title})${desc} [via ${pointer.sourceLabel}]`;
    if (lines.length > 0 && usedChars + line.length + 1 > maxChars) break;
    if (lines.length === 0 && line.length > maxChars) {
      lines.push(cleanText(line, maxChars));
      break;
    }
    lines.push(line);
    usedChars += line.length + 1;
  }

  return lines.join('\n');
}
