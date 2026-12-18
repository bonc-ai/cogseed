/**
 * 两家知识读 + 候选写的对外联调接口。
 *
 * 两个永久家：ontology（陈述性知识：结构化本体记录 + 扁平 assertion/rule）
 * 与 skill（程序性知识：SKILL 正文留磁盘目录，本体只存 reference 描述+指针）。
 * 认知资产是盖在两家的管理+呈现层，不拥有第三套存储。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { userSkillsDir } from '../../paths';
import { safeId } from '../../storage';
import { listCognitionSkillsForUser, type SkillCognitionSource } from '../skills';
import { readSkillVersionEnvelope } from '../skills/version-store';
import { readSkillTaskUsage, type SkillTaskUsageSummary } from './skill-task-usage';
import type { CandidatePool } from '../cognition_kernel/types';
import type { RecallCandidateStatus, SaveRecallCandidateInput } from '../recall/candidate-service';
import { resolveCapabilityDomain } from './capability-router';
import { submitCognitionCandidate } from './candidate-submission';
import { readRegisteredSkillReferences, type SkillReferenceRecord } from './skill-home';
import { readCognitionSkillForkInfo } from './skill-fork-status';
import { listOntologiesMd, readOntologyMd } from './ontology-md/store';
import { safeMdReadRefId } from './ontology-md/query';

export type KnowledgeHomeId = 'ontology' | 'skill';

export interface TwoHomesReadQuery {
  home?: KnowledgeHomeId;
  /** 本体记录 kind（assertion/rule/definition/entity）或 skill。 */
  kinds?: string[];
  query?: string;
  limit?: number;
  context?: { taskText?: string; workspaceId?: string; projectId?: string };
}

export interface SkillVersionSummaryEntry {
  version: string;
  at: string;
  operation: string;
  canRollback: boolean;
  proposalId?: string;
}

export interface SkillVersionSummary {
  count: number;
  current?: string;
  lastAt?: string;
  versions: SkillVersionSummaryEntry[];
}

export interface TwoHomesReadItem {
  id: string;
  home: KnowledgeHomeId;
  kind: string;
  title: string;
  /** SKILL 正文 H1；与技能包 name 不同时用于展示。 */
  displayTitle?: string;
  description: string;
  version: string;
  status: string;
  /** 认知归属来源：形成/迁移/手动。只对 SKILL 条目有意义。 */
  source?: SkillCognitionSource;
  pointer?: { kind: 'ontology_record' | 'skill'; id: string; version?: string };
  /** 本体侧活跃指针；没有指针的已标记技能会在 issues 中报告。 */
  reference?: { id: string; versionPolicy?: string; targetVersion?: number };
  /** 本体指针首次建立时间，用于「纳入认知」日期。 */
  includedAt?: string;
  /** 任务使用账本：按技能汇总的任务数、最近一次与最近版本。 */
  usage?: SkillTaskUsageSummary;
  /** 版本账本摘要；没有记录时 count 为 0。 */
  versionSummary?: SkillVersionSummary;
  forkedFrom?: { contentId: string; version: string; source: 'marketplace' | 'system'; originalName: string };
  upstreamPending?: { fromVersion: string; toVersion: string };
  updatedAt: string;
}

export interface TwoHomesReadResult {
  items: TwoHomesReadItem[];
  counts: { ontology: number; skill: number };
  issues?: string[];
}

export interface TwoHomesCandidateInput {
  home: KnowledgeHomeId;
  /** 调用方声明的能力域（技能 id / 本体模块 id）。只用于核对声明与实际
   *  内容判定是否一致，不覆盖内容判定——归属按能力域由代码闸定。 */
  capabilityDomain?: string;
  candidate: SaveRecallCandidateInput;
  pool?: CandidatePool;
}

export interface TwoHomesCandidateResult {
  candidateId: string;
  home: KnowledgeHomeId;
  pool: CandidatePool;
  status: RecallCandidateStatus;
}

function splitSkillMd(text: string): { name?: string; description?: string; body: string } {
  if (!text.startsWith('---')) return { body: text };
  const end = text.indexOf('---', 3);
  if (end === -1) return { body: text };
  const meta = text.slice(3, end);
  const name = /^name:\s*"?([^"\n]+)"?\s*$/m.exec(meta)?.[1]?.trim();
  const description = /^description:\s*"?([^"\n]*)"?\s*$/m.exec(meta)?.[1]?.trim();
  return { ...(name ? { name } : {}), ...(description ? { description } : {}), body: text.slice(end + 3).replace(/^\n+/, '') };
}

/** SKILL 正文 H1 只用于展示；技能包 name 才是稳定标识。 */
export function skillH1(uid: string, skillId: string): string | undefined {
  try {
    const text = fs.readFileSync(path.join(userSkillsDir(uid), skillId, 'SKILL.md'), 'utf8');
    const body = splitSkillMd(text).body;
    return /^#\s+(.+)$/m.exec(body)?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function skillVersionSummary(envelope: Awaited<ReturnType<typeof readSkillVersionEnvelope>>): {
  version: string;
  summary: SkillVersionSummary;
} {
  const records = [...envelope.records].sort((left, right) => right.at.localeCompare(left.at));
  const current = records.find((record) => record.revisionId === envelope.currentRevisionId) || records[0];
  return {
    version: current?.version || '',
    summary: {
      count: records.length,
      ...(current?.version ? { current: current.version } : {}),
      ...(current?.at ? { lastAt: current.at } : {}),
      versions: records.slice(0, 5).map((record) => ({
        version: record.version,
        at: record.at,
        operation: String(record.operation || ''),
        canRollback: record.canRollback === true,
        ...(record.source?.proposalId ? { proposalId: record.source.proposalId } : {}),
      })),
    },
  };
}

export async function readTwoHomes(
  userId: string,
  query: TwoHomesReadQuery = {},
): Promise<TwoHomesReadResult> {
  if (!safeId(userId)) return { items: [], counts: { ontology: 0, skill: 0 }, issues: ['invalid user'] };
  const issues: string[] = [];
  const items: TwoHomesReadItem[] = [];

  if (!query.home || query.home === 'ontology') {
    for (const summary of listOntologiesMd(userId, { includeArchived: true })) {
      const mdDoc = readOntologyMd(userId, summary.id);
      if (!mdDoc) continue;
      const { meta, rules, entities, concepts } = mdDoc.parsed;
      const ver = String(Math.max(1, meta.version || 1));
      const updatedAt = meta.updatedAt || meta.createdAt || '';
      for (const rule of rules) {
        const rid = safeMdReadRefId('rule', mdDoc.id, rule.title, rule.anchorId);
        items.push({
          id: rid,
          home: 'ontology',
          kind: 'rule',
          title: rule.title,
          description: rule.body,
          version: ver,
          status: meta.status,
          pointer: { kind: 'ontology_record', id: rid, version: ver },
          updatedAt,
        });
      }
      for (const ent of entities) {
        const rid = safeMdReadRefId('entity', mdDoc.id, ent.name, ent.anchorId);
        const descParts = [
          ent.summary,
          ...ent.relations.map((r) => `${r.predicate} → ${r.target}`),
          ...ent.facts.map((f) => `${f.key}：${f.value}`),
        ].filter(Boolean);
        items.push({
          id: rid,
          home: 'ontology',
          kind: 'entity',
          title: ent.name,
          description: descParts.join('；') || ent.entityType || ent.name,
          version: ver,
          status: meta.status,
          pointer: { kind: 'ontology_record', id: rid, version: ver },
          updatedAt,
        });
      }
      for (const concept of concepts) {
        const rid = safeMdReadRefId('concept', mdDoc.id, concept.name, concept.anchorId);
        items.push({
          id: rid,
          home: 'ontology',
          kind: 'definition',
          title: concept.name,
          description: concept.boundary ? `${concept.description}（${concept.boundary}）` : concept.description,
          version: ver,
          status: meta.status,
          pointer: { kind: 'ontology_record', id: rid, version: ver },
          updatedAt,
        });
      }
    }
  }

  if (!query.home || query.home === 'skill') {
    // 呈现侧按「已登记」读指针（活跃 + 暂停）：技能停用后记录仍在，不能显示成未登记。
    const references = new Map<string, SkillReferenceRecord>();
    for (const { skillId, record } of readRegisteredSkillReferences(userId)) {
      if (record.kind === 'reference') references.set(skillId, record);
    }
    const usageBySkill = await readSkillTaskUsage(userId);
    const seen = new Set<string>();
    for (const entry of await listCognitionSkillsForUser(userId)) {
      seen.add(entry.id);
      const reference = references.get(entry.id);
      if (!reference) issues.push(`skill reference missing for cognition skill: ${entry.id}`);
      const h1 = skillH1(userId, entry.id);
      const versionSnapshot = skillVersionSummary(await readSkillVersionEnvelope(userId, entry.id));
      const fork = readCognitionSkillForkInfo(userId, entry.id);
      items.push({
        id: entry.id,
        home: 'skill',
        kind: 'skill',
        title: entry.name || entry.id,
        ...(h1 && h1 !== (entry.name || entry.id) ? { displayTitle: h1 } : {}),
        description: entry.description_zh || entry.description_en || '',
        version: versionSnapshot.version,
        status: entry.enabled === false ? 'paused' : 'active',
        ...(entry.cognitionSource ? { source: entry.cognitionSource } : {}),
        pointer: { kind: 'skill', id: entry.id },
        ...(reference ? {
          reference: {
            id: reference.id,
            ...(reference.versionPolicy ? { versionPolicy: reference.versionPolicy } : {}),
            ...(reference.targetVersion ? { targetVersion: reference.targetVersion } : {}),
          },
          ...(reference.createdAt ? { includedAt: reference.createdAt } : {}),
        } : {}),
        ...(usageBySkill[entry.id] ? { usage: usageBySkill[entry.id] } : {}),
        versionSummary: versionSnapshot.summary,
        ...(fork ? { forkedFrom: fork.forkedFrom } : {}),
        ...(fork?.upstreamPending ? { upstreamPending: fork.upstreamPending } : {}),
        updatedAt: reference?.updatedAt ?? '',
      });
    }
    // 已登记指针（活跃或暂停）必须指向已纳入认知的技能包；包缺失如实报告。
    for (const [skillId] of references) {
      if (seen.has(skillId)) continue;
      issues.push(`skill reference points to missing package: ${skillId}`);
    }
  }

  const kinds = query.kinds?.length ? new Set(query.kinds) : null;
  const text = query.query?.trim().toLowerCase();
  let filtered = items.filter((item) => {
    if (kinds && !kinds.has(item.kind)) return false;
    if (!text) return true;
    return `${item.title}\n${item.description}\n${item.id}`.toLowerCase().includes(text);
  });
  const counts = {
    ontology: filtered.filter((item) => item.home === 'ontology').length,
    skill: filtered.filter((item) => item.home === 'skill').length,
  };
  filtered = filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (query.limit && query.limit > 0) filtered = filtered.slice(0, Math.min(query.limit, 500));
  return { items: filtered, counts, ...(issues.length ? { issues } : {}) };
}

function skillLike(input: SaveRecallCandidateInput): boolean {
  return input.suggestedType === 'template' || input.suggestedType === 'skill_method';
}

export async function submitTwoHomesCandidate(
  userId: string,
  input: TwoHomesCandidateInput,
): Promise<TwoHomesCandidateResult> {
  if (input.home === 'skill' && !skillLike(input.candidate)) {
    throw new Error('skill 家的候选必须声明 template/skill_method 类型');
  }
  if (input.home === 'ontology' && skillLike(input.candidate)) {
    throw new Error('template/skill_method 候选应进入 skill 家');
  }
  if (input.candidate.proposalTarget !== undefined && input.candidate.proposalTarget !== input.home) {
    throw new Error(`candidate target ${input.candidate.proposalTarget} disagrees with declared home ${input.home}`);
  }
  // 两家提交口必须把家写成生产目标；否则底层会按历史候选拒绝。
  const candidate = { ...input.candidate, proposalTarget: input.home };
  // 声明的家必须与内容判定一致；不一致直接拒绝，不静默改道到另一个家。
  const domain = resolveCapabilityDomain(candidate);
  if (domain !== 'unknown' && domain !== input.home) {
    throw new Error(`declared home ${input.home} disagrees with content domain ${domain}`);
  }
  const saved = await submitCognitionCandidate(userId, candidate);
  return {
    candidateId: saved.id,
    home: input.home,
    pool: input.pool ?? 'recall',
    status: saved.status,
  };
}
