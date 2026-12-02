/**
 * SKILL 家的本体侧记录：只存 reference（技能 id/版本 + 何时用一句），不存正文。
 * 正文随技能包留磁盘目录；本模块由 skills.ts 清单读/变更入口与结晶服务共用。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { safeId } from '../../storage';
import { userSkillsDir } from '../../paths';
import {
  parseSkillFrontmatter,
  readSkillCognitionMetaForUser,
  setSkillCognitionMetaForUser,
  type SkillCognitionSource,
} from '../skills';
import { isSkillEnabled } from '../component_enabled';
import { editCognitionDocument, loadCognitionStoreSync } from '../cognition_kernel/store';
import { emptyOntologyDocument, type OntologyRecord, type OntologyStatus } from './ontology/model';

export const SKILLS_MODULE_ID = 'mod-skills';
export const SKILL_REFERENCE_PREFIX = 'ref-skill-';
/** 只承载技能指针的系统结构模块，不进入用户的「本体」目录。 */
export const SYSTEM_ONTOLOGY_MODULE_IDS: readonly string[] = [SKILLS_MODULE_ID];

export interface SkillReferenceInput {
  skillId: string;
  assetId?: string;
  assetVersion?: number;
  /** 何时用一句；缺省从技能包 SKILL.md frontmatter 读取。 */
  description?: string;
}

export type SkillReferenceOutcome = 'created' | 'updated' | 'unchanged' | 'conflict';
type SkillReferenceStatus = 'active' | 'paused' | 'archived';

export function skillReferenceId(skillId: string): string {
  return `${SKILL_REFERENCE_PREFIX}${skillId}`;
}

function skillsModuleRecord(at: string): OntologyRecord {
  return {
    id: SKILLS_MODULE_ID,
    kind: 'module',
    version: 1,
    status: 'active',
    access: 'task',
    createdAt: at,
    updatedAt: at,
    source: { kind: 'legacy', label: 'skill-home' },
    name: '技能',
    description: 'SKILL 正文的描述与指针；正文随技能包留磁盘目录。',
    scope: { kind: 'personal' },
    scopeNote: '系统结构模块，不承载用户知识正文。',
  } as OntologyRecord;
}

function skillReferenceRecord(input: SkillReferenceInput, at: string, version: number): OntologyRecord {
  const pinned = Number.isSafeInteger(input.assetVersion) && (input.assetVersion as number) > 0;
  return {
    id: skillReferenceId(input.skillId),
    kind: 'reference',
    version,
    status: 'active',
    access: 'task',
    createdAt: at,
    updatedAt: at,
    source: {
      kind: 'legacy',
      label: 'skill-home',
      ...(input.assetId ? { refs: [{ kind: 'asset' as const, id: input.assetId }] } : {}),
    },
    moduleId: SKILLS_MODULE_ID,
    targetModuleId: SKILLS_MODULE_ID,
    targetRecordId: input.skillId,
    versionPolicy: pinned ? 'pinned' : 'current',
    ...(pinned ? { targetVersion: input.assetVersion } : {}),
    ...(input.description ? { description: input.description } : {}),
  } as OntologyRecord;
}

/** 何时用一句：技能包 frontmatter 的 description（zh 优先），失败不阻断指针写入。 */
function readSkillDescription(userId: string, skillId: string): string | undefined {
  try {
    const text = fs.readFileSync(path.join(userSkillsDir(userId), skillId, 'SKILL.md'), 'utf8');
    const parsed = parseSkillFrontmatter(text);
    const description = String(parsed.description_zh || parsed.description || '').replace(/\s+/g, ' ').trim();
    return description ? description.slice(0, 400) : undefined;
  } catch {
    return undefined;
  }
}

function readSkillReferenceRecord(userId: string, skillId: string): OntologyRecord | undefined {
  const doc = loadCognitionStoreSync(userId);
  return doc.ontology?.records[skillReferenceId(skillId)];
}

export async function upsertSkillReference(userId: string, input: SkillReferenceInput): Promise<SkillReferenceOutcome> {
  if (!safeId(input.skillId)) throw new Error('invalid skill id');
  const description = input.description ?? readSkillDescription(userId, input.skillId);
  const recordInput: SkillReferenceInput = { ...input, ...(description ? { description } : {}) };
  const at = new Date().toISOString();
  let outcome: SkillReferenceOutcome = 'unchanged';
  await editCognitionDocument(userId, (doc) => {
    const ontology = doc.ontology ?? emptyOntologyDocument(userId);
    if (!ontology.records[SKILLS_MODULE_ID]) ontology.records[SKILLS_MODULE_ID] = skillsModuleRecord(at);
    const id = skillReferenceId(input.skillId);
    const existing = ontology.records[id];
    if (existing) {
      if (existing.kind !== 'reference' || existing.source.kind !== 'legacy') {
        outcome = 'conflict';
        return false;
      }
      // 启动对账只传技能 id；不能把已迁移的资产指针与钉住版本抹掉。
      const mergedInput: SkillReferenceInput = {
        ...recordInput,
        ...(input.assetId === undefined && existing.source.refs?.[0]?.id ? { assetId: existing.source.refs[0].id } : {}),
        ...(input.assetVersion === undefined && existing.targetVersion ? { assetVersion: existing.targetVersion } : {}),
      };
      const same = existing.targetRecordId === input.skillId
        && existing.targetVersion === mergedInput.assetVersion
        && (existing.source.refs?.[0]?.id ?? undefined) === mergedInput.assetId
        && (existing.description ?? undefined) === (description ?? undefined);
      if (same) { outcome = 'unchanged'; return false; }
      ontology.records[id] = skillReferenceRecord(mergedInput, at, existing.version + 1);
      outcome = 'updated';
    } else {
      ontology.records[id] = skillReferenceRecord(recordInput, at, 1);
      outcome = 'created';
    }
    doc.ontology = ontology;
    doc.updatedAt = at;
    return;
  });
  return outcome;
}

type SkillReferenceRow = { skillId: string; record: Extract<OntologyRecord, { kind: 'reference' }> };

function skillReferenceRows(userId: string, statuses: readonly OntologyStatus[]): SkillReferenceRow[] {
  const doc = loadCognitionStoreSync(userId);
  return Object.values(doc.ontology?.records ?? {})
    .filter((record): record is Extract<OntologyRecord, { kind: 'reference' }> => record.kind === 'reference'
      && statuses.includes(record.status)
      && record.moduleId === SKILLS_MODULE_ID
      && Boolean(record.targetRecordId))
    .map((record) => ({ skillId: record.targetRecordId as string, record }));
}

/** 读活跃指针。归档指针只保留历史，不再参与知识注入与两家呈现。 */
export function readSkillReferences(userId: string): SkillReferenceRow[] {
  return skillReferenceRows(userId, ['active']);
}

/** 读已登记指针：活跃与暂停都算已登记——暂停只表示技能被停用，记录仍在。
 *  供两家呈现使用，否则停用的技能会被显示成「未登记」并误报指针缺失；
 *  知识注入仍只走 readSkillReferences。 */
export function readRegisteredSkillReferences(userId: string): SkillReferenceRow[] {
  return skillReferenceRows(userId, ['active', 'paused']);
}

async function setSkillReferenceStatus(
  userId: string,
  skillId: string,
  nextStatus: SkillReferenceStatus,
): Promise<boolean> {
  const id = skillReferenceId(skillId);
  let changed = false;
  await editCognitionDocument(userId, (doc) => {
    const ontology = doc.ontology;
    const record = ontology?.records[id];
    if (!record || record.kind !== 'reference' || record.status === nextStatus) return false;
    const at = new Date().toISOString();
    ontology!.records[id] = {
      ...record,
      status: nextStatus,
      version: record.version + 1,
      updatedAt: at,
    };
    doc.updatedAt = at;
    changed = true;
    return;
  });
  return changed;
}

/** 技能启停后同步指针状态；只处理已纳入认知的自建技能。 */
export async function syncSkillReferenceStatusForUser(
  userId: string,
  skillId: string,
  enabled: boolean,
): Promise<boolean> {
  if (!safeId(userId) || !safeId(skillId)) return false;
  const meta = readSkillCognitionMetaForUser(userId, skillId);
  if (!meta.cognitionOwned) return false;
  return setSkillReferenceStatus(userId, skillId, enabled ? 'active' : 'paused');
}

/** 纳入认知资产：只写归属标记与本体指针，不复制技能包。 */
export async function markSkillCognitionForUser(
  userId: string,
  skillId: string,
  source: SkillCognitionSource = 'manual',
): Promise<boolean> {
  if (!safeId(userId) || !safeId(skillId)) return false;
  if (!setSkillCognitionMetaForUser(userId, skillId, { cognitionOwned: true, cognitionSource: source })) {
    return false;
  }
  await upsertSkillReference(userId, { skillId });
  await syncSkillReferenceStatusForUser(userId, skillId, isSkillEnabled(userId, skillId));
  return true;
}

/** 删除/合并前归档指针；不提供“移出认知但保留技能”的状态。 */
export async function unmarkSkillCognitionForUser(userId: string, skillId: string): Promise<boolean> {
  if (!safeId(userId) || !safeId(skillId)) return false;
  if (!setSkillCognitionMetaForUser(userId, skillId, { cognitionOwned: false })) return false;
  await setSkillReferenceStatus(userId, skillId, 'archived');
  return true;
}

/** 启动对账：所有自建技能都是认知技能。补标记、建指针、同步启停；
 *  旧数据没有标记或明确 false 的，一次性迁移为 true。来源按旧资产 refs、
 *  形成前缀、手动推导；技能包删除后指针归档。 */
export async function reconcileSkillReferencesForUser(userId: string): Promise<number> {
  if (!safeId(userId)) return 0;
  let skillIds: string[] = [];
  try {
    skillIds = fs.readdirSync(userSkillsDir(userId), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && safeId(entry.name))
      .slice(0, 100)
      .map((entry) => entry.name);
  } catch {
    return 0;
  }

  let changed = 0;
  const present = new Set(skillIds);
  for (const skillId of skillIds) {
    const meta = readSkillCognitionMetaForUser(userId, skillId);
    if (!meta.cognitionOwned) {
      const ref = readSkillReferenceRecord(userId, skillId);
      const legacyRef = ref?.kind === 'reference'
        && ref.status === 'active'
        && ref.source.kind === 'legacy'
        && (ref.source.refs?.length ?? 0) > 0;
      const source: SkillCognitionSource = meta.cognitionSource === 'migrated' || meta.cognitionSource === 'formed'
        ? meta.cognitionSource
        : legacyRef ? 'migrated' : skillId.startsWith('skill-') ? 'formed' : 'manual';
      setSkillCognitionMetaForUser(userId, skillId, { cognitionOwned: true, cognitionSource: source });
      changed += 1;
    }
    const outcome = await upsertSkillReference(userId, { skillId });
    if (outcome === 'created' || outcome === 'updated') changed += 1;
    if (await setSkillReferenceStatus(userId, skillId, isSkillEnabled(userId, skillId) ? 'active' : 'paused')) {
      changed += 1;
    }
  }

  // 技能包已删除/被同步移除时，指针归档；保留记录作为历史。
  const doc = loadCognitionStoreSync(userId);
  for (const record of Object.values(doc.ontology?.records ?? {})) {
    if (record.kind !== 'reference' || !record.id.startsWith(SKILL_REFERENCE_PREFIX) || !record.targetRecordId) continue;
    if (record.status === 'archived' || present.has(record.targetRecordId)) continue;
    if (await setSkillReferenceStatus(userId, record.targetRecordId, 'archived')) changed += 1;
  }
  return changed;
}
