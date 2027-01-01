/**
 * cognition_kernel/slots — 本体轴与资产轴槽位。
 *
 * 任务包的三轴槽位里，personal 轴由 resolve.ts 取值；本文件补另外两轴：
 *   ontology 轴：按"对象名 × 关系名"绑定本体断言（同一权威读口 readOntologyView
 *               + queryOntologyFacts，范围可见性与任务查询同规）；规则槽位按
 *               关键词绑定适用规则。缺事实 → 当前任务缺口（回答不直接形成长期资料）。
 *   asset 轴：  按类型＋标题绑定方法／规则／模板能力资产（listAbilityAssets +
 *               任务期准入，与 resolve.ts 同口）。缺资产不算缺口——如实报告即可。
 *
 */

import type { AssetSlotRef, OntologySlotRef } from './task_field_packs';
import type { MissingReason, RecallAgentReadContextLike } from './types';

const MAX_STATEMENT = 200;

export type SlotAxis = 'personal' | 'ontology' | 'asset';

export interface OntologySlotBound {
  slot: string;
  kind: 'fact' | 'rule';
  moduleId: string;
  recordId: string;
  version: number;
  /** 人可读的一句话（不进回执，只进 check 输出）。 */
  statement: string;
  /** fact＝'unknown' 表示存在记录但生效起点未确认（不当作已确认事实）。 */
  truth: 'true' | 'unknown';
  /** 命中于规则槽位时的适用状态。 */
  match?: 'matched' | 'unknown' | 'not_matched';
}

export interface OntologySlotMissing {
  slot: string;
  required: boolean;
  reason: MissingReason;
  /** 为什么缺的补充说明（同名未区分 / 未绑定主体等）。 */
  note?: string;
}

export interface OntologySlotResolution {
  bound: OntologySlotBound[];
  missing: OntologySlotMissing[];
}

export interface AssetSlotBound {
  slot: string;
  assetId: string;
  title: string;
  version: string;
}

export interface AssetSlotMissing {
  slot: string;
  required: boolean;
  reason: MissingReason;
}

export interface AssetSlotResolution {
  bound: AssetSlotBound[];
  missing: AssetSlotMissing[];
}

export interface ResolveSlotOptions {
  context?: RecallAgentReadContextLike;
  /** fact 槽位的主体绑定：slot → 主体对象名（模型从任务上下文给出，如"项目甲"）。 */
  subjects?: Record<string, string>;
  /** 查询哪一天的现实事实，缺省为今天。 */
  at?: string;
}

function clip(text: string): string {
  return text.length > MAX_STATEMENT ? text.slice(0, MAX_STATEMENT) + '…' : text;
}

/** 解析本体轴槽位（只读；ONTOLOGY.md 真源，范围可见性与任务侧本体查询一致）。 */
export async function resolveOntologySlots(
  uid: string,
  slots: readonly OntologySlotRef[],
  options: ResolveSlotOptions = {},
): Promise<OntologySlotResolution> {
  const bound: OntologySlotBound[] = [];
  const missing: OntologySlotMissing[] = [];
  if (!slots.length) return { bound, missing };

  const { ontologyMdVisibleToTask } = await import('../cognition/ontology-md/standing');
  const { listOntologiesMd, readOntologyMd } = await import('../cognition/ontology-md/store');
  const { safeMdReadRefId } = await import('../cognition/ontology-md/query');
  const summaries = listOntologiesMd(uid, { includeArchived: false });
  const allDocs = summaries
    .map((s) => readOntologyMd(uid, s.id))
    .filter((d): d is NonNullable<typeof d> => Boolean(d));
  const visibleDocs = allDocs.filter((d) => ontologyMdVisibleToTask(d.parsed.meta, options.context));
  const visibleSet = new Set(visibleDocs.map((d) => d.id));
  const matchesModuleFilter = (docId: string, filterId?: string) => {
    if (!filterId) return true;
    const norm = filterId === 'mod-personal' ? 'personal' : filterId.replace(/^mod-/, '');
    return docId === filterId || docId === norm;
  };

  for (const slot of slots) {
    const required = slot.required !== false;
    if (slot.kind === 'rule') {
      const keyword = String(slot.ruleKeyword ?? slot.slot).trim();
      for (const doc of visibleDocs) {
        if (!matchesModuleFilter(doc.id, slot.moduleId)) continue;
        const docVer = Math.max(1, Math.trunc(doc.parsed.meta.version || 1));
        for (const rule of doc.parsed.rules) {
          if (!rule.title.includes(keyword) && !rule.body.includes(keyword) && !rule.condition.includes(keyword)) continue;
          bound.push({
            slot: slot.slot,
            kind: 'rule',
            moduleId: doc.id,
            recordId: safeMdReadRefId('rule', doc.id, rule.title, rule.anchorId),
            version: docVer,
            statement: clip(`${rule.title}：${rule.body}`),
            truth: 'true',
            match: rule.unconditional ? 'matched' : 'unknown',
          });
        }
      }
      continue;
    }

    const relationName = String(slot.relation ?? '').trim();
    if (!relationName) {
      missing.push({ slot: slot.slot, required, reason: 'no_value', note: '槽位声明缺少关系名' });
      continue;
    }
    const subjectName = String(options.subjects?.[slot.slot] ?? '').trim();
    if (slot.subjectRequired !== false && !subjectName) {
      missing.push({ slot: slot.slot, required, reason: 'no_value', note: '需要先确定是哪个对象（主体）' });
      continue;
    }
    const visibleScoped = visibleDocs.filter((d) => matchesModuleFilter(d.id, slot.moduleId));
    const hiddenScoped = allDocs.filter((d) => !visibleSet.has(d.id) && matchesModuleFilter(d.id, slot.moduleId));
    const matchedEntities = subjectName
      ? visibleScoped.flatMap((doc) => doc.parsed.entities
          .filter((ent) => ent.name.trim() === subjectName)
          .map((ent) => ({ doc, ent })))
      : [];
    if (subjectName && matchedEntities.length > 1) {
      missing.push({
        slot: slot.slot,
        required,
        reason: 'no_value',
        note: `同名对象有 ${matchedEntities.length} 个，未区分身份，不能自动合并`,
      });
      continue;
    }
    const hiddenHasSubject = Boolean(
      subjectName && hiddenScoped.some((d) => d.parsed.entities.some((e) => e.name.trim() === subjectName)),
    );
    const hiddenHasRelation = hiddenScoped.some((d) => d.parsed.entities.some((e) => (
      (!subjectName || e.name.trim() === subjectName)
      && (e.relations.some((r) => r.predicate.trim() === relationName)
        || e.facts.some((f) => f.key.trim() === relationName))
    )));
    if (subjectName && matchedEntities.length === 0) {
      if (hiddenHasSubject) {
        missing.push({ slot: slot.slot, required, reason: 'not_authorized', note: '对象不在当前任务可见范围内' });
      } else {
        missing.push({ slot: slot.slot, required, reason: 'no_value', note: `没有找到对象「${subjectName}」` });
      }
      continue;
    }

    const targets = matchedEntities.length
      ? matchedEntities
      : visibleScoped.flatMap((doc) => doc.parsed.entities.map((ent) => ({ doc, ent })));
    const hits: OntologySlotBound[] = [];
    for (const { doc, ent } of targets) {
      const docVer = Math.max(1, Math.trunc(doc.parsed.meta.version || 1));
      const recId = safeMdReadRefId('entity', doc.id, ent.name, ent.anchorId);
      for (const rel of ent.relations) {
        if (rel.predicate.trim() !== relationName) continue;
        hits.push({
          slot: slot.slot,
          kind: 'fact',
          moduleId: doc.id,
          recordId: recId,
          version: docVer,
          statement: clip(`${ent.name} · ${rel.predicate} · ${rel.target}`),
          truth: rel.status === '待核对' || rel.status === '推断' ? 'unknown' : 'true',
        });
      }
      for (const fact of ent.facts) {
        if (fact.key.trim() !== relationName) continue;
        hits.push({
          slot: slot.slot,
          kind: 'fact',
          moduleId: doc.id,
          recordId: recId,
          version: docVer,
          statement: clip(`${ent.name} · ${fact.key} · ${fact.value}`),
          truth: fact.status === '待核对' || fact.status === '推断' ? 'unknown' : 'true',
        });
      }
    }
    if (!hits.length) {
      if (hiddenHasRelation) {
        missing.push({ slot: slot.slot, required, reason: 'not_authorized', note: '关系定义不在当前任务可见范围内' });
      } else {
        missing.push({ slot: slot.slot, required, reason: 'no_value' });
      }
      continue;
    }
    hits.sort((a, b) => b.version - a.version);
    bound.push(hits[0]);
  }
  return { bound, missing };
}

/** 解析方法资产轴槽位（只读；与 personal 资产同一准入口）。 */
export async function resolveAssetSlots(
  uid: string,
  slots: readonly AssetSlotRef[],
  context?: RecallAgentReadContextLike,
): Promise<AssetSlotResolution> {
  const bound: AssetSlotBound[] = [];
  const missing: AssetSlotMissing[] = [];
  if (!slots.length) return { bound, missing };
  const { listAbilityAssets } = await import('../cognition/asset-service');
  const { filterRecallAssetsForAgentRead } = await import('../cognition/asset-read-filter');
  const assets = (await listAbilityAssets(uid)).filter(a => a.status === 'active');
  let eligibleIds: Set<string> | undefined;
  try {
    const eligible = await filterRecallAssetsForAgentRead(uid, assets, (context ?? {}) as Parameters<typeof filterRecallAssetsForAgentRead>[2]);
    eligibleIds = new Set(eligible.map(a => a.id));
  } catch {
    // 准入判定失败按"全部不可用"处理：宁少取，不越权。此前 catch 后
    // eligibleIds 保持 undefined，下方 `!eligibleIds ||` 会把它反向解读成
    // 「全部放行」，与注释语义相反。
    eligibleIds = new Set();
  }
  for (const slot of slots) {
    const required = slot.required !== false;
    const title = String(slot.title ?? '').trim();
    const matches = assets.filter(a => (
      (a.type === slot.assetType || (slot.assetType === 'template' && a.type === 'skill_method'))
      && String(a.title ?? '') === title
    ));
    if (!matches.length) {
      missing.push({ slot: slot.slot, required, reason: 'no_value' });
      continue;
    }
    const eligible = matches.filter(a => !eligibleIds || eligibleIds.has(a.id));
    if (!eligible.length) {
      missing.push({ slot: slot.slot, required, reason: 'not_authorized' });
      continue;
    }
    const sorted = [...eligible].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    const asset = sorted[0];
    bound.push({ slot: slot.slot, assetId: asset.id, title: asset.title,
      version: String(asset.activeVersion ?? asset.version ?? '') });
  }
  return { bound, missing };
}
