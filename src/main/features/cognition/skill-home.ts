/**
 * SKILL 家的本体侧记录：只存 reference（技能 id/版本 + 何时用一句），不存正文。
 * 正文随技能包留磁盘目录；指针登记表独立持久化在 `cognition/skill-references.json`，
 * 读取时对旧 `cognition-store.json` 保留只读兜底，不再向旧库回写。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

import { safeId } from '../../storage';
import { userSkillReferencesFile, userSkillsDir } from '../../paths';
import { fileEditLock } from '../../util/locks';
import {
  parseSkillFrontmatter,
  readSkillCognitionMetaForUser,
  setSkillCognitionMetaForUser,
  type SkillCognitionSource,
} from '../skills';
import { isSkillEnabled } from '../component_enabled';
import { loadCognitionStoreSync } from '../cognition_kernel/store';

export type SkillReferenceStatus = 'active' | 'paused' | 'archived';

export interface SkillReferenceSourceRef {
  kind: 'asset' | 'candidate' | 'legacy';
  id: string;
}

export interface SkillsModuleRecord {
  id: string;
  kind: 'module';
  version: number;
  status: SkillReferenceStatus;
  access: 'task' | 'owner_only';
  createdAt: string | null;
  updatedAt: string | null;
  source: { kind: 'legacy' | 'user' | 'candidate'; label: string; refs?: SkillReferenceSourceRef[] };
  name: string;
  description: string;
  scope: { kind: 'personal' | 'project' | 'workspace'; id?: string };
  scopeNote?: string;
}

export interface SkillReferenceRecord {
  id: string;
  kind: 'reference';
  version: number;
  status: SkillReferenceStatus;
  access: 'task' | 'owner_only';
  createdAt: string | null;
  updatedAt: string | null;
  source: { kind: 'legacy' | 'user' | 'candidate'; label: string; refs?: SkillReferenceSourceRef[] };
  moduleId: string;
  targetModuleId: string;
  targetRecordId?: string;
  versionPolicy: 'current' | 'pinned';
  targetVersion?: number;
  description?: string;
  affiliationSpaceId?: string;
}

type SkillReferenceStoreRecord = SkillsModuleRecord | SkillReferenceRecord;

const SKILL_REFERENCES_SCHEMA_VERSION = 1;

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
  /** 归属：缺省=不改动（更新时保留既有绑定）；null=显式通用（清除绑定）；
   *  string=绑定该空间（确认时选择）。 */
  affiliationSpaceId?: string | null;
}

export type SkillReferenceOutcome = 'created' | 'updated' | 'unchanged' | 'conflict';

export function skillReferenceId(skillId: string): string {
  return `${SKILL_REFERENCE_PREFIX}${skillId}`;
}

function skillsModuleRecord(at: string): SkillsModuleRecord {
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
  };
}

function skillReferenceRecord(input: SkillReferenceInput, at: string, version: number): SkillReferenceRecord {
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
    ...(input.affiliationSpaceId ? { affiliationSpaceId: input.affiliationSpaceId } : {}),
  };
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

interface SkillReferencesStoreDocument {
  schemaVersion: number;
  updatedAt: string;
  records: Record<string, SkillReferenceStoreRecord>;
}

function emptySkillReferencesDocument(): SkillReferencesStoreDocument {
  return {
    schemaVersion: SKILL_REFERENCES_SCHEMA_VERSION,
    updatedAt: '',
    records: {},
  };
}

function extractLegacySkillReferences(userId: string): SkillReferencesStoreDocument {
  const legacy = loadCognitionStoreSync(userId);
  const records: Record<string, SkillReferenceStoreRecord> = {};
  for (const [id, record] of Object.entries((legacy.ontology?.records ?? {}) as Record<string, unknown>)) {
    if (!record || typeof record !== 'object') continue;
    if (id === SKILLS_MODULE_ID || id.startsWith(SKILL_REFERENCE_PREFIX)) {
      records[id] = record as SkillReferenceStoreRecord;
    }
  }
  return {
    schemaVersion: SKILL_REFERENCES_SCHEMA_VERSION,
    updatedAt: legacy.updatedAt ?? '',
    records,
  };
}

function loadSkillReferencesDocumentSync(userId: string): SkillReferencesStoreDocument {
  if (!safeId(userId)) return emptySkillReferencesDocument();
  const filePath = userSkillReferencesFile(userId);
  if (!fs.existsSync(filePath)) {
    return extractLegacySkillReferences(userId);
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<SkillReferencesStoreDocument> | null;
    const rawRecords = raw && typeof raw === 'object' && raw.records && typeof raw.records === 'object'
      ? raw.records
      : {};
    return {
      schemaVersion: Number(raw?.schemaVersion) || SKILL_REFERENCES_SCHEMA_VERSION,
      updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : '',
      records: { ...rawRecords },
    };
  } catch {
    return emptySkillReferencesDocument();
  }
}

function writeSkillReferencesAtomic(filePath: string, doc: SkillReferencesStoreDocument): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

async function editSkillReferences(
  userId: string,
  mutator: (doc: SkillReferencesStoreDocument) => boolean | void,
): Promise<void> {
  const filePath = userSkillReferencesFile(userId);
  await fileEditLock(filePath).runExclusive(async () => {
    const current = loadSkillReferencesDocumentSync(userId);
    const next: SkillReferencesStoreDocument = {
      schemaVersion: SKILL_REFERENCES_SCHEMA_VERSION,
      updatedAt: current.updatedAt,
      records: { ...current.records },
    };
    const changed = mutator(next);
    if (changed === false) return;
    writeSkillReferencesAtomic(filePath, next);
  });
}

function readSkillReferenceRecord(userId: string, skillId: string): SkillReferenceStoreRecord | undefined {
  const doc = loadSkillReferencesDocumentSync(userId);
  return doc.records[skillReferenceId(skillId)];
}

export async function upsertSkillReference(userId: string, input: SkillReferenceInput): Promise<SkillReferenceOutcome> {
  if (!safeId(input.skillId)) throw new Error('invalid skill id');
  const description = input.description ?? readSkillDescription(userId, input.skillId);
  const recordInput: SkillReferenceInput = { ...input, ...(description ? { description } : {}) };
  const at = new Date().toISOString();
  let outcome: SkillReferenceOutcome = 'unchanged';
  await editSkillReferences(userId, (doc) => {
    if (!doc.records[SKILLS_MODULE_ID]) doc.records[SKILLS_MODULE_ID] = skillsModuleRecord(at);
    const id = skillReferenceId(input.skillId);
    const existing = doc.records[id];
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
        ...(input.affiliationSpaceId === undefined && existing.affiliationSpaceId ? { affiliationSpaceId: existing.affiliationSpaceId } : {}),
      };
      const same = existing.targetRecordId === input.skillId
        && existing.targetVersion === mergedInput.assetVersion
        && (existing.source.refs?.[0]?.id ?? undefined) === mergedInput.assetId
        && (existing.description ?? undefined) === (description ?? undefined)
        && (existing.affiliationSpaceId ?? undefined) === (mergedInput.affiliationSpaceId ?? undefined);
      if (same) { outcome = 'unchanged'; return false; }
      doc.records[id] = skillReferenceRecord(mergedInput, at, existing.version + 1);
      outcome = 'updated';
    } else {
      doc.records[id] = skillReferenceRecord(recordInput, at, 1);
      outcome = 'created';
    }
    doc.updatedAt = at;
    return;
  });
  return outcome;
}

type SkillReferenceRow = { skillId: string; record: SkillReferenceRecord };

function skillReferenceRows(userId: string, statuses: readonly SkillReferenceStatus[]): SkillReferenceRow[] {
  const doc = loadSkillReferencesDocumentSync(userId);
  return Object.values(doc.records)
    .filter((record): record is SkillReferenceRecord => record.kind === 'reference'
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
  await editSkillReferences(userId, (doc) => {
    const record = doc.records[id];
    if (!record || record.kind !== 'reference' || record.status === nextStatus) return false;
    const at = new Date().toISOString();
    doc.records[id] = {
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
  const doc = loadSkillReferencesDocumentSync(userId);
  for (const record of Object.values(doc.records)) {
    if (record.kind !== 'reference' || !record.id.startsWith(SKILL_REFERENCE_PREFIX) || !record.targetRecordId) continue;
    if (record.status === 'archived' || present.has(record.targetRecordId)) continue;
    if (await setSkillReferenceStatus(userId, record.targetRecordId, 'archived')) changed += 1;
  }
  return changed;
}
