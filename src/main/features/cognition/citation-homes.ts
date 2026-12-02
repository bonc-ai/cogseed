/**
 * 引用行归属解析：把历史遗留的资产引用（aa-*）映射到两家世界。
 *
 * 引用卡是"本轮关联了哪些知识"的呈现，不再代表旧资产库。本体对象按同 id
 * 命中（迁移保留原 id）；模板类迁出的资产按 SKILL 指针的 source.refs 命中。
 * 解析不到（未迁移/已删除）返回 null，界面保留原文案，不臆造归属。
 */
import * as fs from 'node:fs';

import { cognitionStorePath, loadCognitionStoreSync } from '../cognition_kernel/store';
import { findSkillAlias, legacyAssetAliasFor, primaryOntologyRecord } from './object-compat';

export interface CitationHomeInfo {
  home: 'ontology' | 'skill';
  /** 展示用类别（本体·陈述 / 本体·规则 / 本体·模板包 / SKILL）。 */
  homeLabel: string;
  homeKind?: 'assertion' | 'rule' | 'bundle';
  /** 跳转目标：本体对象 id / 技能 id。 */
  homeId?: string;
  /** 本体记录 id（对象关联的规则/断言），供 cognition_ontology_query 直读。 */
  recordId?: string;
  /** 新家标题（本体对象标题 / SKILL.md H1）。 */
  title?: string;
}

function kindLabel(kind: string): string {
  if (kind === 'rule') return '本体·规则';
  if (kind === 'bundle') return '本体·模板包';
  return '本体·陈述';
}

export function resolveCitationHome(userId: string, assetId: string): CitationHomeInfo | null {
  if (!assetId) return null;
  if (!fs.existsSync(cognitionStorePath(userId))) return null;
  let doc;
  try {
    doc = loadCognitionStoreSync(userId);
  } catch {
    return null;
  }
  const object = doc.objects?.[assetId];
  if (object) {
    // 归位后的对象可能以规则记录出现在本体模块里；引用标签跟随实际落点，
    // 不能再用对象旧 kind 把规则显示成陈述。
    const record = primaryOntologyRecord(doc, object);
    const kind = record?.kind === 'rule' || (!record && object.kind === 'rule') ? 'rule' : 'assertion';
    return {
      home: 'ontology',
      homeLabel: kindLabel(kind),
      homeKind: kind,
      homeId: assetId,
      ...(record ? { recordId: record.id } : {}),
      ...(object.title ? { title: String(object.title) } : {}),
    };
  }
  const alias = legacyAssetAliasFor(doc, assetId);
  if (alias) {
    const record = doc.ontology?.records?.[alias.recordId];
    if (!record || record.kind === 'module') return null;
    const kind = record.kind === 'rule' ? 'rule' : 'assertion';
    const title = alias.title || ('name' in record && record.name ? record.name : record.id);
    return {
      home: 'ontology',
      homeLabel: kindLabel(kind),
      homeKind: kind,
      homeId: record.id,
      recordId: record.id,
      title,
    };
  }
  const skillAlias = findSkillAlias(userId, assetId);
  if (skillAlias) {
    return {
      home: 'skill',
      homeLabel: 'SKILL',
      homeKind: 'bundle',
      homeId: skillAlias.skillId,
      title: skillAlias.title,
    };
  }
  return null;
}

/** 引用行归属：由记录自带的 home/homeKind 直接给出，不再在渲染层猜类型。 */
export function citationHomeForAsset(asset: {
  home?: 'ontology' | 'skill';
  homeKind?: 'assertion' | 'rule' | 'bundle';
  type?: string;
  title: string;
}): CitationHomeInfo {
  if (asset.home === 'skill') return { home: 'skill', homeLabel: 'SKILL', title: asset.title };
  const kind = asset.homeKind ?? (asset.type === 'rule' ? 'rule' : asset.type === 'template' || asset.type === 'skill_method' ? 'bundle' : 'assertion');
  return { home: 'ontology', homeLabel: kindLabel(kind), title: asset.title };
}

/** 给历史消息的 recall_citations 补 home/home_label/home_title（只读增强）。 */
export function enrichHistoryCitationHomes<T extends { recall_citations?: unknown }>(
  userId: string,
  history: T[],
): T[] {
  if (!Array.isArray(history) || !history.length) return history;
  return history.map((message) => {
    const citations = (message as { recall_citations?: unknown }).recall_citations;
    if (!Array.isArray(citations) || !citations.length) return message;
    const enriched = citations.map((citation) => {
      if (!citation || typeof citation !== 'object') return citation;
      const raw = citation as Record<string, unknown>;
      const assetId = String(raw.asset_id || raw.assetId || '');
      const info = resolveCitationHome(userId, assetId);
      return info
        ? {
            ...raw,
            home: info.home,
            home_label: info.homeLabel,
            ...(info.homeKind ? { home_kind: info.homeKind } : {}),
            ...(info.homeId ? { home_id: info.homeId } : {}),
            ...(info.recordId ? { record_id: info.recordId } : {}),
            ...(info.title ? { home_title: info.title } : {}),
          }
        : raw;
    });
    return { ...message, recall_citations: enriched };
  });
}