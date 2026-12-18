/**
 * profile-block.ts — 背景块的资产库内容源（2026-09-19 合并实施·清单 #7）。
 *
 * 「我的画像＋核心偏好」从资产库渲染（type=personal、active），按使用次数
 * 取头部若干条。迁移期间，USER.md/MEMORY.md 中未迁移的独立记录由调用方
 * 继续渲染；关联镜像则服从资产的状态和范围，不从旧文件绕过门控。
 *
 * 预算对齐原 USER 档（1500 字量级）：条数封顶 + 单条截断 + 总长封顶。
 */

import { loadCognitionStoreSync } from '../cognition_kernel/store';
import type { CognitionStoreDocument } from '../cognition_kernel/object-model';
import { hasAnyOntologyMd, readOntologyMd } from '../cognition/ontology-md/store';
import type { RecallAbilityAssetRecord } from './candidate-service';
import type { RecallAgentReadContext } from './prompt-injection';

export const PROFILE_BLOCK_MAX_ENTRIES = 6;
export const PROFILE_ENTRY_MAX_CHARS = 500;
export const PROFILE_BLOCK_TOTAL_CHARS = 1_600;
const PROFILE_MODULE_ID = 'mod-personal';
const INACTIVE_MD_FACT_STATUS_RE = /^(?:历史|停用|已停用|归档|已归档|过期|已过期|待核对|未知|paused|archived|corrected|unknown|historical)$/i;
const SELF_ENTITY_NAMES = new Set(['本人', '用户', '我']);

interface LegacyOntologyRecord {
  id: string;
  kind: string;
  moduleId?: string;
  subjectId?: string;
  definitionId?: string;
  name?: string;
  status?: string;
  access?: string;
  certainty?: string;
  updatedAt?: string | null;
  object?: { kind?: string; value?: unknown; id?: string };
}

function finalizeEntries(texts: readonly string[]): string[] {
  return texts
    .slice(0, PROFILE_BLOCK_MAX_ENTRIES)
    .map((text) => String(text || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((text) => (text.length > PROFILE_ENTRY_MAX_CHARS ? `${text.slice(0, PROFILE_ENTRY_MAX_CHARS - 1)}…` : text))
    .reduce<{ entries: string[]; total: number }>((acc, text) => {
      if (acc.total + text.length > PROFILE_BLOCK_TOTAL_CHARS) return acc;
      return { entries: [...acc.entries, text], total: acc.total + text.length };
    }, { entries: [], total: 0 })
    .entries;
}

function ontologyMdProfileFacts(userId: string): { texts: string[]; hasFacts: boolean } {
  const mdDoc = readOntologyMd(userId, 'personal');
  if (!mdDoc) return { texts: [], hasFacts: false };
  const { meta, entities } = mdDoc.parsed;
  if (!entities.length) return { texts: [], hasFacts: false };
  if (meta.status !== 'active' || meta.access !== 'task') {
    return { texts: [], hasFacts: true };
  }
  const texts: string[] = [];
  for (const entity of entities) {
    const entityName = entity.name.trim();
    const isSelf = SELF_ENTITY_NAMES.has(entityName) || entity.anchorId === 'ent-user';
    for (const fact of entity.facts) {
      if (fact.status && INACTIVE_MD_FACT_STATUS_RE.test(fact.status.trim())) continue;
      const value = fact.value.trim();
      if (!value) continue;
      const key = fact.key.trim();
      if (isSelf || !entityName) {
        texts.push(key ? `${key}：${value}` : value);
      } else {
        texts.push(key ? `${entityName} · ${key}：${value}` : `${entityName}：${value}`);
      }
    }
    const summary = entity.summary.trim();
    if (summary) {
      texts.push(entityName ? `${entityName}：${summary}` : summary);
    }
  }
  return { texts, hasFacts: true };
}

/** 个人画像事实只认本体：personal 模块里关于用户本人的 active assertion。
 *  有任何个人事实记录时就不回退旧资产——全部暂停/归档时画像应为空，
 *  不能让兼容资产绕过本体状态继续注入。 */
function ontologyProfileFacts(doc: CognitionStoreDocument): { texts: string[]; hasFacts: boolean } {
  const records = (doc.ontology as { records?: Record<string, LegacyOntologyRecord> } | undefined)?.records;
  if (!records) return { texts: [], hasFacts: false };
  // 个人画像只认 mod-personal；共享事实等其它 personal 作用域模块不并入画像。
  const personalModuleIds = new Set([PROFILE_MODULE_ID]);
  const facts = Object.values(records).filter((record) => (
    record?.kind === 'assertion'
    && typeof record.moduleId === 'string'
    && personalModuleIds.has(record.moduleId)
    && record.subjectId === 'ent-user'
  ));
  if (!facts.length) return { texts: [], hasFacts: false };
  const active = facts
    .filter((record) => record.status === 'active' && record.access === 'task' && record.certainty !== 'unknown')
    .filter((record) => {
      const module = record.moduleId ? records[record.moduleId] : undefined;
      return module?.kind === 'module' && module.status === 'active' && module.access === 'task';
    })
    .sort((left, right) => (Date.parse(right.updatedAt || '') || 0) - (Date.parse(left.updatedAt || '') || 0)
      || left.id.localeCompare(right.id));
  const texts = active.map((record) => {
    const definition = record.definitionId ? records[record.definitionId] : undefined;
    if (!definition || definition.kind !== 'definition' || definition.status !== 'active') return '';
    const obj = record.object;
    if (!obj) return '';
    const value = obj.kind === 'literal'
      ? String(obj.value ?? '')
      : (() => {
          const entity = obj.id ? records[obj.id] : undefined;
          return entity?.kind === 'entity' ? String(entity.name || '') : '';
        })();
    if (!value.trim()) return '';
    const label = String(definition.name || '').trim();
    return label ? `${label}：${value.trim()}` : value.trim();
  }).filter(Boolean);
  return { texts, hasFacts: true };
}

export async function loadAssetProfileEntriesWithAvailability(
  userId: string,
  deps: {
    listAssets?: (userId: string) => Promise<RecallAbilityAssetRecord[]>;
    usageCounts?: (userId: string) => Promise<ReadonlyMap<string, number>>;
    readContext?: RecallAgentReadContext;
  } = {},
): Promise<{ entries: string[]; hasPersonalAssets: boolean }> {
  if (hasAnyOntologyMd(userId)) {
    const mdProfile = ontologyMdProfileFacts(userId);
    if (mdProfile.hasFacts) {
      return { entries: finalizeEntries(mdProfile.texts), hasPersonalAssets: true };
    }
    const { listAbilityAssets } = await import('./asset-service');
    const listAssets = deps.listAssets || ((uid: string) => listAbilityAssets(uid));
    const records = await listAssets(userId);
    return { entries: [], hasPersonalAssets: records.some((asset) => asset.type === 'personal') };
  }
  const doc = loadCognitionStoreSync(userId);
  const ontologyProfile = ontologyProfileFacts(doc);
  if (ontologyProfile.hasFacts) {
    return { entries: finalizeEntries(ontologyProfile.texts), hasPersonalAssets: true };
  }
  // 画像只认本体 personal assertion；没有个人事实就保持为空，不再回退旧资产。
  const { listAbilityAssets } = await import('./asset-service');
  const listAssets = deps.listAssets || ((uid: string) => listAbilityAssets(uid));
  const records = await listAssets(userId);
  return { entries: [], hasPersonalAssets: records.some((asset) => asset.type === 'personal') };
}

export async function loadAssetProfileEntries(
  userId: string,
  deps: Parameters<typeof loadAssetProfileEntriesWithAvailability>[1] = {},
): Promise<string[]> {
  return (await loadAssetProfileEntriesWithAvailability(userId, deps)).entries;
}
