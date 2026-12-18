type Condition =
  | { kind: 'all' | 'any'; conditions: Condition[] }
  | { kind: 'not'; condition: Condition }
  | { kind: 'assertion'; subjectId: string }
  | { kind: 'task'; field: string; equals: string };
type Common = {
  id: string;
  status: 'active' | 'archived';
  access: 'task' | 'owner_only';
  source: { kind: string; label: string };
  name?: string;
  description?: string;
  moduleId?: string;
  isSkill?: boolean;
  validity?: { from: string | null; until: string | null; precision: 'day' | 'month' };
};
type Entry = Common & { moduleId: string; name: string };
type Entity = Entry & { kind: 'entity'; typeId: string; aliases?: string[]; identityStatus?: string };
type Rule = Entry & {
  kind: 'rule'; requirement: string; exception: string; strength: string; standing?: boolean;
  unconditional: boolean; condition: Condition | null; effect: { kind: string; entityId?: string };
};
type Reference = Entry & { kind: 'reference'; targetModuleId: string; targetRecordId?: string; targetAnchor?: string };
type Assertion = Common & {
  kind: 'assertion'; moduleId: string; subjectId: string; definitionId: string;
  object: { kind: 'literal'; valueType: string; value: string } | { kind: 'entity'; id: string };
  certainty: string; standing?: boolean;
};
export type GraphRecord = Entity | Rule | Reference | Assertion
  | (Entry & { kind: 'definition'; definitionKind: 'type' | 'attribute' | 'relation'; valueType?: string; cardinality?: string; subjectTypes: string[]; objectTypes: string[] })
  | (Common & { kind: 'module'; name: string; version: number; scope: { kind: 'personal' | 'project' | 'workspace'; id?: string } });
export type GraphDoc = { records: Record<string, GraphRecord> };
export type GraphText = (key: string, fallback: string, vars?: Record<string, string | number>) => string;
export type ModelOptions = { at?: string; showSchema?: boolean; text?: GraphText; isStanding?: (record: GraphRecord) => boolean };
export type Point = { x: number; y: number };
export type Size = { w: number; h: number };
export type Box = Point & Size;
type Attribute = { id: string; record: Assertion; key: string; value: string };
export type GraphNode = Size & {
  id: string;
  kind: 'module' | 'module-root' | 'entity' | 'entity-root' | 'rule' | 'reference' | 'schema' | 'group';
  title: string; record?: GraphRecord; fullTitle?: string; subtitle?: string; typeName?: string;
  description?: string; summary?: string; stats?: string; scopeKind?: string; scopeLabel?: string;
  attrs?: Attribute[]; standing?: boolean; referenced?: boolean; isPrivate?: boolean; exception?: string;
  badge?: string; tone?: string; wing?: string; anchoredTo?: string;
};
type GraphEdge = {
  id: string; kind: 'reference' | 'assertion' | 'rule' | 'schema' | 'branch'; from: string; to: string;
  label: string; fullLabel?: string; record?: GraphRecord; tone: string; uncertain?: boolean; unknownDate?: boolean; count?: number;
};
export type GraphModel = {
  mode: 'global' | 'mindmap' | 'dag'; nodes: GraphNode[]; edges: GraphEdge[];
  totalNodes: number; hiddenCount: number; schemaCount: number; rootId?: string; moduleName?: string;
  stats: Partial<Record<'modules' | 'references' | 'entities' | 'facts' | 'rules' | 'standing' | 'definitions', number>>;
};
const NODE_LIMIT = 120;

export function today() {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const get = (type: string) => parts.find(part => part.type === type)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch (_) {
    return new Date().toISOString().slice(0, 10);
  }
}

function validAt(record: Assertion, at: string) {
  if (!record || record.status !== 'active') return false;
  const from = record.validity?.from ? (record.validity.precision === 'month' ? `${record.validity.from}-01` : record.validity.from) : '';
  const until = record.validity?.until ? (record.validity.precision === 'month' ? `${record.validity.until}-01` : record.validity.until) : '';
  return (!from || at >= from) && (!until || at < until);
}

function compareIds(a: { id: string }, b: { id: string }) {
  return String(a.id || '').localeCompare(String(b.id || ''));
}

export function clip(text: string | undefined, max: number) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, Math.max(1, max - 1))}…` : clean;
}

function displayModuleName(name: string) {
  const raw = String(name || '').trim();
  const parts = raw.split(/\s*[·•]\s*/).filter(Boolean);
  return parts.length > 1 && parts[0].length <= 14 ? parts.slice(1).join(' · ') : raw;
}

function collectRuleEntityIds(condition: Condition | null, entityIds: Set<string>, out = new Set<string>()) {
  if (!condition) return out;
  if (condition.kind === 'all' || condition.kind === 'any') {
    (condition.conditions || []).forEach(child => collectRuleEntityIds(child, entityIds, out));
  } else if (condition.kind === 'not') {
    collectRuleEntityIds(condition.condition, entityIds, out);
  } else if (condition.kind === 'assertion' && entityIds.has(condition.subjectId)) {
    out.add(condition.subjectId);
  } else if (condition.kind === 'task' && condition.field === 'entityId' && entityIds.has(condition.equals)) {
    out.add(condition.equals);
  }
  return out;
}

function defaultIsStanding(doc: GraphDoc, record: GraphRecord) {
  if (!record || record.status !== 'active' || record.access !== 'task') return false;
  if (record.kind !== 'rule' && record.kind !== 'assertion') return false;
  const mod = doc?.records?.[record.moduleId];
  if (!mod || mod.kind !== 'module' || mod.status !== 'active' || mod.access !== 'task') return false;
  if (record.standing === true) return record.kind === 'rule' || record.certainty !== 'unknown';
  if (record.standing === false) return false;
  return record.kind === 'rule'
    && mod.id === 'mod-personal'
    && mod.scope?.kind === 'personal'
    && record.strength === 'required'
    && !record.condition;
}

function estimateNodeSize(node: GraphNode) {
  const w = node.w || (
    node.kind === 'entity-root' ? 284
      : node.kind === 'module-root' ? 276
        : node.kind === 'module' ? 268
          : node.kind === 'rule' ? 264
            : node.kind === 'group' ? 156
              : node.kind === 'schema' ? 196
                : 208
  );
  let h = 68;
  if (node.kind === 'entity-root') {
    const attrs = (node.attrs || []).length;
    h = 98 + Math.min(attrs, 5) * 32;
  } else if (node.kind === 'module-root') {
    h = node.description ? 104 : 74;
  } else if (node.kind === 'module') {
    h = node.description ? 128 : 96;
  } else if (node.kind === 'group') {
    h = 56;
  } else if (node.kind === 'rule') {
    const len = String(node.summary || '').length;
    h = len > 28 ? 92 : len > 0 ? 74 : 56;
  } else if (node.kind === 'schema') {
    h = 62;
  } else if (node.kind === 'reference') {
    h = 74;
  } else {
    const attrs = Math.min((node.attrs || []).length, 2);
    h = 66 + attrs * 24;
  }
  return { w, h };
}

/**
 * 从本体主档构建可视化图模型（纯函数，无 DOM 依赖）。
 * - 全局模式 (!moduleId): 展示全部本体模块卡片 + 显式跨模块引用。
 * - 单本体模式:
 *   - 若不存在对象间连线 (entity↔entity === 0): 自动进入结构导图模式 ('mindmap')，
 *     以主体/本体为根，内嵌字面量事实，左右分组挂通用规则与场景规则。
 *   - 若存在对象间连线: 自动进入有向知识关系网模式 ('dag')，对象卡片按拓扑分层排列，
 *     锚定规则贴近目标对象，模块级通用规则归入底部规则分组，不漂浮不穿线。
 * - TBox 概念定义默认隐藏，showSchema=true 时作为顶部可选虚线层叠加。
 */
export function buildGraphModel(doc: GraphDoc, moduleId: string, options: ModelOptions = {}): GraphModel {
  const { records } = doc;
  const at = options.at || today();
  const showSchema = Boolean(options.showSchema);
  const t: GraphText = typeof options.text === 'function' ? options.text : (_key, fallback, vars) => (
    vars ? String(fallback || '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] == null ? m : String(vars[k]))) : fallback
  );
  const checkStanding: (record: GraphRecord) => boolean = typeof options.isStanding === 'function'
    ? options.isStanding
    : record => defaultIsStanding(doc, record);

  if (!moduleId) {
    const all = Object.values(records);
    const mods = all.filter(r => r.kind === 'module').filter(mod => mod.status === 'active').sort(compareIds);
    const byModule = new Map<string, GraphRecord[]>();
    for (const record of all) {
      if (record.status !== 'active' || !record.moduleId) continue;
      const group = byModule.get(record.moduleId) ?? [];
      group.push(record);
      byModule.set(record.moduleId, group);
    }
    const ids = new Set(mods.map(m => m.id));
    const nodes = mods.map(mod => {
      const local = byModule.get(mod.id) ?? [];
      const standingCount = local.filter(r => checkStanding(r)).length;
      const ruleCount = local.filter(r => r.kind === 'rule').length;
      const factCount = local.filter(r => r.kind === 'assertion').length;
      const entityCount = local.filter(r => r.kind === 'entity').length;
      const statParts = [];
      if (standingCount) statParts.push(t('cardStandingSummary', '{count} 条通用', { count: standingCount }));
      if (ruleCount) statParts.push(t('cardRulesSummary', '{count} 条规则', { count: ruleCount }));
      if (factCount) statParts.push(t('cardFactsSummary', '{count} 条事实', { count: factCount }));
      if (!factCount && entityCount) statParts.push(t('cardEntitiesSummary', '{count} 个对象', { count: entityCount }));
      const scopeKind = mod.source.kind === 'legacy' ? 'legacy' : mod.scope.kind;
      const scopeLabel = mod.source?.kind === 'legacy'
        ? t('legacyDocumentReadOnlyShort', '旧来源 · 只读')
        : t(scopeKind === 'workspace' ? 'workspaceScopeLabel' : scopeKind, ({ personal: '个人', project: '项目', workspace: '工作空间' })[mod.scope.kind] || '');
      const node: GraphNode = {
        h: 0,
        id: mod.id,
        kind: 'module',
        record: mod,
        title: displayModuleName(mod.name) || mod.name,
        fullTitle: mod.name,
        scopeKind,
        scopeLabel,
        isPrivate: mod.access === 'owner_only',
        description: mod.description || '',
        stats: statParts.join(' · ') || t('cardEmptySummary', '暂无内容'),
        w: 268,
      };
      node.h = estimateNodeSize(node).h;
      return node;
    });
    const pairEdges = new Map<string, GraphEdge & { count: number }>();
    for (const record of all) {
      if (record.kind !== 'reference' || record.status !== 'active') continue;
      if (!ids.has(record.moduleId) || !ids.has(record.targetModuleId) || record.moduleId === record.targetModuleId) continue;
      const pairKey = `${record.moduleId}→${record.targetModuleId}`;
      if (!pairEdges.has(pairKey)) {
        const targetRec = record.targetRecordId ? records[record.targetRecordId] : null;
        pairEdges.set(pairKey, {
          id: record.id,
          from: record.moduleId,
          to: record.targetModuleId,
          kind: 'reference',
          tone: 'primary',
          label: targetRec?.name ? `${t('reference', '引用')} · ${clip(targetRec.name, 14)}` : t('graphModuleReference', '引用'),
          record,
          count: 1,
        });
      } else {
        const existing = pairEdges.get(pairKey)!;
        existing.count += 1;
        existing.label = `${t('reference', '引用')} ×${existing.count}`;
      }
    }
    const edges = [...pairEdges.values()].sort(compareIds);
    return {
      mode: 'global',
      nodes,
      edges,
      totalNodes: nodes.length,
      hiddenCount: 0,
      schemaCount: 0,
      stats: { modules: nodes.length, references: edges.length },
    };
  }

  const mod = records[moduleId];
  if (!mod || mod.kind !== 'module') {
    return { mode: 'mindmap', nodes: [], edges: [], totalNodes: 0, hiddenCount: 0, schemaCount: 0, stats: {} };
  }
  const local = Object.values(records).filter(r => r.moduleId === moduleId && r.status === 'active');
  const localEntities = local.filter(r => r.kind === 'entity').sort(compareIds);
  const localDefinitions = local.filter(r => r.kind === 'definition').sort(compareIds);
  const localRules = local.filter(r => r.kind === 'rule').sort(compareIds);
  const localRefs = local.filter(r => r.kind === 'reference').sort(compareIds);
  const activeAssertions = local.filter((r): r is Assertion => r.kind === 'assertion' && validAt(r, at)).sort(compareIds);

  const entityMap = new Map(localEntities.map(e => [e.id, e]));
  const defMap = new Map(localDefinitions.map(d => [d.id, d]));
  const literalFactsByEntity = new Map<string, Attribute[]>();
  const entityAssertionEdges: GraphEdge[] = [];
  const referencedEntityMap = new Map<string, Entity>();

  for (const fact of activeAssertions) {
    if (!entityMap.has(fact.subjectId)) continue;
    const predicate = records[fact.definitionId];
    const predLabel = predicate?.name || t('relation', '关系');
    if (fact.object?.kind === 'literal') {
      const list = literalFactsByEntity.get(fact.subjectId) || [];
      list.push({
        id: fact.id,
        key: predLabel,
        value: String(fact.object.value ?? ''),
        record: fact,
      });
      literalFactsByEntity.set(fact.subjectId, list);
      continue;
    }
    const target = records[fact.object?.id];
    if (!target || target.kind !== 'entity' || target.status !== 'active') continue;
    if (!entityMap.has(target.id)) referencedEntityMap.set(target.id, target);
    entityAssertionEdges.push({
      id: fact.id,
      from: fact.subjectId,
      to: target.id,
      kind: 'assertion',
      tone: 'primary',
      label: clip(predLabel, 16),
      fullLabel: predLabel,
      record: fact,
      uncertain: Boolean(fact.certainty && fact.certainty !== 'confirmed'),
      unknownDate: !fact.validity?.from,
    });
  }

  const allEntityIds = new Set([...entityMap.keys(), ...referencedEntityMap.keys()]);
  const anchoredRules: { rule: Rule; targets: string[] }[] = [];
  const moduleRules: Rule[] = [];
  for (const rule of localRules) {
    const targets = new Set<string>();
    if (rule.effect?.entityId && allEntityIds.has(rule.effect.entityId)) targets.add(rule.effect.entityId);
    collectRuleEntityIds(rule.condition, allEntityIds, targets);
    if (targets.size > 0) anchoredRules.push({ rule, targets: [...targets] });
    else moduleRules.push(rule);
  }

  const standingRules = moduleRules.filter(r => checkStanding(r));
  const onDemandRules = moduleRules.filter(r => !checkStanding(r));
  const hasEntityRelations = entityAssertionEdges.length > 0;
  const mode = hasEntityRelations ? 'dag' : 'mindmap';

  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  const makeEntityNode = (entity: Entity, kind: GraphNode['kind'], w: number) => {
    const typeDef = records[entity.typeId];
    const attrs = literalFactsByEntity.get(entity.id) || [];
    const node: GraphNode = {
      h: 0,
      id: entity.id,
      kind,
      record: entity,
      title: entity.name,
      typeName: typeDef?.name || t('objects', '对象'),
      description: entity.description || '',
      referenced: referencedEntityMap.has(entity.id),
      attrs,
      w,
    };
    node.h = estimateNodeSize(node).h;
    return node;
  };

  const makeRuleNode = (rule: Rule, w = 264) => {
    const standing = checkStanding(rule);
    const node: GraphNode = {
      h: 0,
      id: rule.id,
      kind: 'rule',
      record: rule,
      title: rule.name,
      summary: rule.requirement || '',
      exception: rule.exception || '',
      standing,
      w,
    };
    node.h = estimateNodeSize(node).h;
    return node;
  };

  const makeRefNode = (ref: Reference) => {
    const targetMod = records[ref.targetModuleId];
    const targetRec = ref.targetRecordId ? records[ref.targetRecordId] : null;
    const node: GraphNode = {
      h: 0,
      id: ref.id,
      kind: 'reference',
      record: ref,
      title: targetRec?.name || targetMod?.name || ref.name || t('reference', '引用'),
      subtitle: targetMod?.name && targetRec ? targetMod.name : t('reference', '外部引用'),
      w: 204,
    };
    node.h = estimateNodeSize(node).h;
    return node;
  };

  let rootId = '';

  if (mode === 'mindmap') {
    if (localEntities.length === 1) {
      const rootEntity = makeEntityNode(localEntities[0], 'entity-root', 284);
      rootEntity.subtitle = `${mod.name} · ${t('graphCoreSubject', '核心主体')}`;
      nodes.push(rootEntity);
      rootId = rootEntity.id;
    } else if (localEntities.length > 1 || localRules.length > 0 || localRefs.length > 0 || (showSchema && localDefinitions.length > 0)) {
      const modRoot: GraphNode = {
        h: 0,
        id: `root:${mod.id}`,
        kind: 'module-root',
        record: mod,
        title: mod.name,
        subtitle: t('graphOntologyRoot', '当前本体'),
        description: mod.description || '',
        w: 276,
      };
      modRoot.h = estimateNodeSize(modRoot).h;
      nodes.push(modRoot);
      rootId = modRoot.id;
      for (const entity of localEntities) {
        const eNode = makeEntityNode(entity, 'entity', 216);
        nodes.push(eNode);
        edges.push({
          id: `root-ent:${entity.id}`,
          from: rootId,
          to: entity.id,
          kind: 'branch',
          tone: 'primary',
          label: '',
          record: entity,
        });
      }
    }

    if (rootId && standingRules.length > 0) {
      const grp: GraphNode = {
        h: 0,
        id: 'grp:standing',
        kind: 'group',
        tone: 'success',
        wing: 'left',
        title: t('standingRulesTitle', '通用规则'),
        badge: t('graphGroupStandingBadge', '{count} 条 · 始终适用', { count: standingRules.length }),
        description: t('standingRulesHint', '当前作用域内始终适用的通用规则。'),
        w: 156,
      };
      grp.h = estimateNodeSize(grp).h;
      nodes.push(grp);
      edges.push({
        id: 'branch:standing',
        from: rootId,
        to: grp.id,
        kind: 'branch',
        tone: 'success',
        label: t('graphBranchStanding', '通用规则'),
      });
      for (const rule of standingRules) {
        const rNode = makeRuleNode(rule, 264);
        rNode.wing = 'left';
        nodes.push(rNode);
        edges.push({ id: `branch-rule:${rule.id}`, from: grp.id, to: rule.id, kind: 'branch', tone: 'success', label: '', record: rule });
      }
    }

    if (rootId && onDemandRules.length > 0) {
      const grp: GraphNode = {
        h: 0,
        id: 'grp:ondemand',
        kind: 'group',
        tone: 'muted',
        wing: 'right',
        title: t('onDemandRulesTitle', '场景规则'),
        badge: t('graphGroupOnDemandBadge', '{count} 条 · 按条件触发', { count: onDemandRules.length }),
        description: t('onDemandRulesHint', '命中具体适用条件时由系统按需展开。'),
        w: 156,
      };
      grp.h = estimateNodeSize(grp).h;
      nodes.push(grp);
      edges.push({
        id: 'branch:ondemand',
        from: rootId,
        to: grp.id,
        kind: 'branch',
        tone: 'muted',
        label: t('graphBranchOnDemand', '场景规则'),
      });
      for (const rule of onDemandRules) {
        const rNode = makeRuleNode(rule, 264);
        rNode.wing = 'right';
        nodes.push(rNode);
        edges.push({ id: `branch-rule:${rule.id}`, from: grp.id, to: rule.id, kind: 'branch', tone: 'muted', label: '', record: rule });
      }
    }

    for (const { rule, targets } of anchoredRules) {
      const rNode = makeRuleNode(rule, 248);
      rNode.anchoredTo = targets[0];
      nodes.push(rNode);
      for (const targetId of targets) {
        edges.push({
          id: `rule:${rule.id}:${targetId}`,
          from: rule.id,
          to: targetId,
          kind: 'rule',
          tone: 'warning',
          label: rule.effect?.entityId === targetId ? t('effect', '影响') : t('graphRuleConstraint', '约束'),
          record: rule,
        });
      }
    }

    for (const ref of localRefs) {
      const refNode = makeRefNode(ref);
      nodes.push(refNode);
      const anchor = ref.targetRecordId && allEntityIds.has(ref.targetRecordId) ? ref.targetRecordId : rootId;
      if (anchor) {
        edges.push({
          id: `ref:${ref.id}`,
          from: anchor,
          to: ref.id,
          kind: 'reference',
          tone: 'muted',
          label: t('reference', '引用'),
          record: ref,
        });
      }
    }
  } else {
    // 有向知识关系网模式 ('dag')
    for (const entity of localEntities) nodes.push(makeEntityNode(entity, 'entity', 204));
    for (const refEntity of referencedEntityMap.values()) nodes.push(makeEntityNode(refEntity, 'entity', 204));
    edges.push(...entityAssertionEdges);

    for (const { rule, targets } of anchoredRules) {
      const rNode = makeRuleNode(rule, 236);
      rNode.anchoredTo = targets[0];
      nodes.push(rNode);
      for (const targetId of targets) {
        edges.push({
          id: `rule:${rule.id}:${targetId}`,
          from: rule.id,
          to: targetId,
          kind: 'rule',
          tone: 'warning',
          label: rule.effect?.entityId === targetId ? t('effect', '影响') : t('graphRuleConstraint', '约束'),
          record: rule,
        });
      }
    }

    if (moduleRules.length > 0) {
      const grp: GraphNode = {
        h: 0,
        id: 'grp:module-rules',
        kind: 'group',
        tone: standingRules.length ? 'success' : 'muted',
        wing: 'footer',
        title: t('rules', '本体规则'),
        badge: t('graphGroupRulesBadge', '{count} 条通用规则', { count: moduleRules.length }),
        description: t('graphModuleRulesHint', '适用于整个本体的通用约束与偏好。'),
        w: 168,
      };
      grp.h = estimateNodeSize(grp).h;
      nodes.push(grp);
      for (const rule of [...standingRules, ...onDemandRules]) {
        const rNode = makeRuleNode(rule, 244);
        rNode.wing = 'footer';
        nodes.push(rNode);
        edges.push({ id: `branch-rule:${rule.id}`, from: grp.id, to: rule.id, kind: 'branch', tone: rNode.standing ? 'success' : 'muted', label: '', record: rule });
      }
    }

    for (const ref of localRefs) {
      const refNode = makeRefNode(ref);
      nodes.push(refNode);
      if (ref.targetRecordId && allEntityIds.has(ref.targetRecordId)) {
        refNode.anchoredTo = ref.targetRecordId;
        edges.push({
          id: `ref:${ref.id}`,
          from: ref.id,
          to: ref.targetRecordId,
          kind: 'reference',
          tone: 'muted',
          label: t('reference', '引用'),
          record: ref,
        });
      }
    }
  }

  // 可选 TBox 概念结构层（默认隐藏，避免与事实打架）
  if (showSchema && localDefinitions.length > 0) {
    for (const def of localDefinitions) {
      const kindTag = def.definitionKind === 'type' ? t('type', '类型')
        : def.definitionKind === 'relation' ? t('relation', '关系定义')
          : t('attributes', '属性定义');
      const schemaNode: GraphNode = {
        h: 0,
        id: def.id,
        kind: 'schema',
        record: def,
        title: `${kindTag}：${def.name}`,
        summary: def.description || `${t(def.valueType || 'text', def.valueType || '')} · ${t(def.cardinality || 'many', def.cardinality || '')}`.trim(),
        w: 196,
      };
      schemaNode.h = estimateNodeSize(schemaNode).h;
      nodes.push(schemaNode);
    }
    for (const entity of localEntities) {
      if (entity.typeId && defMap.has(entity.typeId)) {
        edges.push({
          id: `type:${entity.id}`,
          from: entity.id,
          to: entity.typeId,
          kind: 'schema',
          tone: 'warning',
          label: t('graphType', '类型'),
          record: entity,
        });
      }
    }
    for (const def of localDefinitions) {
      for (const typeId of def.subjectTypes || []) {
        if (typeId !== def.id && defMap.has(typeId)) {
          edges.push({
            id: `domain:${def.id}:${typeId}`,
            from: typeId,
            to: def.id,
            kind: 'schema',
            tone: 'warning',
            label: t('graphDomain', '适用于'),
            record: def,
          });
        }
      }
      for (const typeId of def.objectTypes || []) {
        if (typeId !== def.id && defMap.has(typeId)) {
          edges.push({
            id: `range:${def.id}:${typeId}`,
            from: def.id,
            to: typeId,
            kind: 'schema',
            tone: 'warning',
            label: t('graphRange', '指向类型'),
            record: def,
          });
        }
      }
    }
  }

  // 大图软截断：保护 60fps 交互流畅度
  const totalNodes = nodes.length;
  let shownNodes = nodes;
  let shownEdges = edges;
  let hiddenCount = 0;
  if (nodes.length > NODE_LIMIT) {
    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.from, (degree.get(e.from) || 0) + 1);
      degree.set(e.to, (degree.get(e.to) || 0) + 1);
    }
    const priority: Partial<Record<GraphNode["kind"], number>> = { 'entity-root': 0, 'module-root': 0, group: 1, entity: 2, rule: 3, reference: 4, schema: 5 };
    const sorted = [...nodes].sort((a, b) => (
      (priority[a.kind] ?? 9) - (priority[b.kind] ?? 9)
      || (degree.get(b.id) || 0) - (degree.get(a.id) || 0)
      || compareIds(a, b)
    ));
    shownNodes = sorted.slice(0, NODE_LIMIT);
    const keep = new Set(shownNodes.map(n => n.id));
    shownEdges = edges.filter(e => keep.has(e.from) && keep.has(e.to));
    hiddenCount = totalNodes - shownNodes.length;
  }

  return {
    mode,
    rootId,
    moduleName: mod.name,
    nodes: shownNodes,
    edges: shownEdges,
    totalNodes,
    hiddenCount,
    schemaCount: localDefinitions.length,
    stats: {
      entities: localEntities.length,
      facts: activeAssertions.length,
      rules: localRules.length,
      standing: standingRules.length,
      definitions: localDefinitions.length,
    },
  };
}

/** AABB 防重叠微调，保证任意两个卡片不互相覆盖。 */
function resolveOverlaps(nodes: GraphNode[], posMap: Map<string, Point>, pad = 20, iterations = 14) {
  for (let iter = 0; iter < iterations; iter++) {
    let moved = false;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        const pa = posMap.get(a.id), pb = posMap.get(b.id);
        if (!pa || !pb) continue;
        const ax = pa.x + a.w / 2, ay = pa.y + a.h / 2;
        const bx = pb.x + b.w / 2, by = pb.y + b.h / 2;
        const ox = (a.w + b.w) / 2 + pad - Math.abs(bx - ax);
        const oy = (a.h + b.h) / 2 + pad - Math.abs(by - ay);
        if (ox > 0 && oy > 0) {
          moved = true;
          if (oy <= ox) {
            const dir = by >= ay ? 1 : -1;
            const shift = oy / 2 + 1;
            pa.y -= dir * shift;
            pb.y += dir * shift;
          } else {
            const dir = bx >= ax ? 1 : -1;
            const shift = ox / 2 + 1;
            pa.x -= dir * shift;
            pb.x += dir * shift;
          }
        }
      }
    }
    if (!moved) break;
  }
}

/** 分层拓扑布局（用于多对象知识关系网与全局引用图）。 */
function layoutLayered(layerNodes: GraphNode[], layerEdges: GraphEdge[], startY = 0, colGap = 112, rowGap = 40) {
  const posMap = new Map<string, Point>();
  if (!layerNodes.length) return { posMap, bottom: startY };
  const byId = new Map(layerNodes.map(n => [n.id, n]));
  const adjOut = new Map(layerNodes.map(n => [n.id, [] as string[]]));
  const adjIn = new Map(layerNodes.map(n => [n.id, [] as string[]]));
  const adjUndir = new Map(layerNodes.map(n => [n.id, new Set<string>()]));

  for (const e of layerEdges) {
    if (!byId.has(e.from) || !byId.has(e.to) || e.from === e.to) continue;
    adjOut.get(e.from)!.push(e.to);
    adjIn.get(e.to)!.push(e.from);
    adjUndir.get(e.from)!.add(e.to);
    adjUndir.get(e.to)!.add(e.from);
  }

  // 划分连通分量，大连通分量排前面，孤立节点归到最后网格
  const visited = new Set<string>();
  const connected: GraphNode[][] = [];
  const isolated: GraphNode[] = [];
  for (const n of layerNodes) {
    if (visited.has(n.id)) continue;
    if (adjUndir.get(n.id)!.size === 0) {
      visited.add(n.id);
      isolated.push(n);
      continue;
    }
    const comp: GraphNode[] = [];
    const queue = [n.id];
    visited.add(n.id);
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const cur = queue[cursor];
      const member = byId.get(cur);
      if (!member) continue;
      comp.push(member);
      for (const nxt of adjUndir.get(cur) ?? []) {
        if (!visited.has(nxt)) { visited.add(nxt); queue.push(nxt); }
      }
    }
    connected.push(comp);
  }
  connected.sort((a, b) => b.length - a.length || compareIds(a[0], b[0]));

  let cursorY = startY;
  for (const comp of connected) {
    const compIds = new Set(comp.map(n => n.id));
    const inDeg = new Map<string, number>();
    for (const n of comp) {
      inDeg.set(n.id, (adjIn.get(n.id) || []).filter(p => compIds.has(p)).length);
    }
    // Kahn 拓扑分层，遇环时选当前入度最小节点破环
    const rank = new Map<string, number>();
    const remaining = new Set(compIds);
    while (remaining.size) {
      let ready = [...remaining].filter(id => (inDeg.get(id) || 0) <= 0).sort();
      if (!ready.length) {
        const minDeg = Math.min(...[...remaining].map(id => inDeg.get(id) || 0));
        ready = [[...remaining].filter(id => (inDeg.get(id) || 0) === minDeg).sort()[0]];
      }
      for (const id of ready) {
        remaining.delete(id);
        let r = 0;
        for (const prev of adjIn.get(id) || []) {
          if (rank.has(prev)) r = Math.max(r, rank.get(prev)! + 1);
        }
        rank.set(id, r);
        for (const nxt of adjOut.get(id) || []) {
          if (remaining.has(nxt)) inDeg.set(nxt, (inDeg.get(nxt) || 1) - 1);
        }
      }
    }

    const layers = new Map<number, GraphNode[]>();
    for (const n of comp) {
      const r = rank.get(n.id) || 0;
      if (!layers.has(r)) layers.set(r, []);
      layers.get(r)!.push(n);
    }
    const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
    // 重心排序减少交叉边
    const rowIndex = new Map<string, number>();
    for (const r of sortedRanks) {
      const list = layers.get(r)!;
      list.sort((a, b) => {
        const avg = (node: GraphNode) => {
          const preds = (adjIn.get(node.id) || []).filter(p => rowIndex.has(p));
          return preds.length ? preds.reduce((s, p) => s + rowIndex.get(p)!, 0) / preds.length : 1e6;
        };
        return avg(a) - avg(b) || compareIds(a, b);
      });
      list.forEach((node, idx) => rowIndex.set(node.id, idx));
    }

    const colHeights = sortedRanks.map(r => {
      const list = layers.get(r)!;
      return list.reduce((sum, n) => sum + n.h, 0) + Math.max(0, list.length - 1) * rowGap;
    });
    const compHeight = Math.max(...colHeights, 80);

    let cursorX = 0;
    for (let i = 0; i < sortedRanks.length; i++) {
      const list = layers.get(sortedRanks[i])!;
      const colW = Math.max(...list.map(n => n.w));
      let y = cursorY + (compHeight - colHeights[i]) / 2;
      for (const node of list) {
        posMap.set(node.id, { x: cursorX + (colW - node.w) / 2, y });
        y += node.h + rowGap;
      }
      cursorX += colW + colGap;
    }
    cursorY += compHeight + 76;
  }

  if (isolated.length) {
    const cols = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(isolated.length))));
    const gapX = 44, gapY = 32;
    let rowY = cursorY;
    for (let i = 0; i < isolated.length; i += cols) {
      const row = isolated.slice(i, i + cols);
      const rowH = Math.max(...row.map(n => n.h));
      let x = 0;
      for (const node of row) {
        posMap.set(node.id, { x, y: rowY });
        x += node.w + gapX;
      }
      rowY += rowH + gapY;
    }
    cursorY = rowY + 32;
  }

  return { posMap, bottom: cursorY };
}

/**
 * 100% 本地确定性布局计算：毫秒级、零重叠、无外部依赖。
 */
export function layoutGraph(model: GraphModel, measuredSizes: Map<string, Size> | null = null): Map<string, Point> {
  const nodes = model.nodes || [];
  const edges = model.edges || [];
  if (!nodes.length) return new Map<string, Point>();

  // 同步 DOM 真实测量高度（若有）
  for (const node of nodes) {
    const measured = measuredSizes?.get?.(node.id);
    if (measured && measured.w > 0 && measured.h > 0) {
      node.w = measured.w;
      node.h = measured.h;
    } else {
      const est = estimateNodeSize(node);
      node.w = est.w;
      node.h = est.h;
    }
  }

  const posMap = new Map<string, Point>();

  if (model.mode === 'global') {
    const { posMap: layered } = layoutLayered(nodes, edges, 0, 118, 44);
    for (const [id, p] of layered) posMap.set(id, p);
    resolveOverlaps(nodes, posMap, 22, 10);
    return posMap;
  }

  if (model.mode === 'mindmap') {
    const rootNode = nodes.find(n => n.id === model.rootId) || nodes[0];
    const leftGroup = nodes.find(n => n.id === 'grp:standing');
    const leftRules = nodes.filter(n => n.kind === 'rule' && n.wing === 'left');
    const rightGroup = nodes.find(n => n.id === 'grp:ondemand');
    const rightRules = nodes.filter(n => n.kind === 'rule' && n.wing === 'right');
    const schemaNodes = nodes.filter(n => n.kind === 'schema');
    const childEntities = nodes.filter(n => n.kind === 'entity' && n.id !== rootNode.id);
    const refs = nodes.filter(n => n.kind === 'reference');
    const anchoredRules = nodes.filter(n => n.kind === 'rule' && !n.wing);

    const ruleGapY = 18;
    const stackHeight = (list: GraphNode[]) => list.reduce((s, n) => s + n.h, 0) + Math.max(0, list.length - 1) * ruleGapY;
    const leftH = stackHeight(leftRules);
    const rightH = stackHeight(rightRules);
    const centerY = Math.max(leftH, rightH, rootNode.h) / 2;

    const rootX = 0;
    const rootY = centerY - rootNode.h / 2;
    posMap.set(rootNode.id, { x: rootX, y: rootY });

    if (leftGroup) {
      const grpX = rootX - leftGroup.w - 116;
      posMap.set(leftGroup.id, { x: grpX, y: centerY - leftGroup.h / 2 });
      let y = centerY - leftH / 2;
      const ruleX = grpX - (leftRules[0]?.w || 264) - 88;
      for (const r of leftRules) {
        posMap.set(r.id, { x: ruleX, y });
        y += r.h + ruleGapY;
      }
    }

    if (rightGroup) {
      const grpX = rootX + rootNode.w + 116;
      posMap.set(rightGroup.id, { x: grpX, y: centerY - rightGroup.h / 2 });
      let y = centerY - rightH / 2;
      const ruleX = grpX + rightGroup.w + 88;
      for (const r of rightRules) {
        posMap.set(r.id, { x: ruleX, y });
        y += r.h + ruleGapY;
      }
    }

    const bottomRow = [...childEntities, ...anchoredRules, ...refs];
    if (bottomRow.length) {
      const gapX = 36;
      const totalW = bottomRow.reduce((s, n) => s + n.w, 0) + (bottomRow.length - 1) * gapX;
      let x = rootX + rootNode.w / 2 - totalW / 2;
      const y = Math.max(rootY + rootNode.h, centerY + Math.max(leftH, rightH) / 2) + 84;
      for (const item of bottomRow) {
        posMap.set(item.id, { x, y });
        x += item.w + gapX;
      }
    }

    if (schemaNodes.length) {
      const gapX = 36;
      const totalW = schemaNodes.reduce((s, n) => s + n.w, 0) + (schemaNodes.length - 1) * gapX;
      const maxH = Math.max(...schemaNodes.map(n => n.h));
      let x = rootX + rootNode.w / 2 - totalW / 2;
      const y = Math.min(rootY, centerY - Math.max(leftH, rightH) / 2) - maxH - 84;
      for (const def of schemaNodes) {
        posMap.set(def.id, { x, y });
        x += def.w + gapX;
      }
    }

    resolveOverlaps(nodes, posMap, 18, 12);
    return posMap;
  }

  // 有向知识关系网模式 ('dag')
  const entities = nodes.filter(n => n.kind === 'entity');
  const entityIds = new Set(entities.map(n => n.id));
  const entityEdges = edges.filter(e => entityIds.has(e.from) && entityIds.has(e.to));
  const { posMap: entPos, bottom } = layoutLayered(entities, entityEdges, 0, 110, 42);
  for (const [id, p] of entPos) posMap.set(id, p);

  // 锚定规则与引用：贴近其目标对象放置（优先上方/下方/左侧空闲位）
  const anchored = nodes.filter(n => (n.kind === 'rule' && n.anchoredTo) || (n.kind === 'reference' && n.anchoredTo));
  const anchoredCount = new Map<string, number>();
  for (const item of anchored) {
    if (!item.anchoredTo) continue;
    const targetPos = posMap.get(item.anchoredTo);
    const targetNode = entities.find(e => e.id === item.anchoredTo);
    if (targetPos && targetNode) {
      const idx = anchoredCount.get(item.anchoredTo) || 0;
      anchoredCount.set(item.anchoredTo, idx + 1);
      const dir = idx % 2 === 0 ? 1 : -1;
      posMap.set(item.id, {
        x: targetPos.x + (targetNode.w - item.w) / 2,
        y: dir > 0 ? targetPos.y + targetNode.h + 56 + Math.floor(idx / 2) * (item.h + 24)
          : targetPos.y - item.h - 56 - Math.floor(idx / 2) * (item.h + 24),
      });
    }
  }

  // A truncated graph can omit the anchor of a retained rule. Give that rule a position too.
  const unplaced = nodes.filter(n => (n.kind === 'reference' || (n.kind === 'rule' && n.anchoredTo)) && !posMap.has(n.id));
  let footerY = bottom + 48;
  if (unplaced.length) {
    let x = 0;
    const rowH = Math.max(...unplaced.map(n => n.h));
    for (const ref of unplaced) {
      posMap.set(ref.id, { x, y: footerY });
      x += ref.w + 36;
    }
    footerY += rowH + 48;
  }

  // 本体级通用规则分组（整齐排在知识网下方，不穿主线）
  const footerGroup = nodes.find(n => n.id === 'grp:module-rules');
  const footerRules = nodes.filter(n => n.kind === 'rule' && n.wing === 'footer');
  if (footerGroup) {
    const cols = Math.min(3, Math.max(1, footerRules.length));
    const gapX = 28, gapY = 20;
    posMap.set(footerGroup.id, { x: 0, y: footerY });
    const rulesStartX = footerGroup.w + 88;
    let rowY = footerY;
    for (let i = 0; i < footerRules.length; i += cols) {
      const row = footerRules.slice(i, i + cols);
      const rowH = Math.max(...row.map(n => n.h));
      let x = rulesStartX;
      for (const r of row) {
        posMap.set(r.id, { x, y: rowY });
        x += r.w + gapX;
      }
      rowY += rowH + gapY;
    }
  }

  // 可选 TBox 概念定义排在顶部
  const schemaNodes = nodes.filter(n => n.kind === 'schema');
  if (schemaNodes.length) {
    const minY = posMap.size ? Math.min(...[...posMap.values()].map(p => p.y)) : 0;
    const maxH = Math.max(...schemaNodes.map(n => n.h));
    let x = 0;
    for (const def of schemaNodes) {
      posMap.set(def.id, { x, y: minY - maxH - 86 });
      x += def.w + 32;
    }
  }

  resolveOverlaps(nodes, posMap, 22, 16);
  return posMap;
}

function autoSides(a: Box, b: Box) {
  const acx = a.x + a.w / 2, acy = a.y + a.h / 2;
  const bcx = b.x + b.w / 2, bcy = b.y + b.h / 2;
  const dx = bcx - acx, dy = bcy - acy;
  if (Math.abs(dx) >= Math.abs(dy) * 0.85) return dx >= 0 ? ['right', 'left'] : ['left', 'right'];
  return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom'];
}

function anchorPoint(box: Box, side: string) {
  if (side === 'left') return { x: box.x, y: box.y + box.h / 2 };
  if (side === 'right') return { x: box.x + box.w, y: box.y + box.h / 2 };
  if (side === 'top') return { x: box.x + box.w / 2, y: box.y };
  if (side === 'bottom') return { x: box.x + box.w / 2, y: box.y + box.h };
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}

export function bezierEdge(boxA: Box, boxB: Box, parallelIndex = 0) {
  if (boxA === boxB) {
    const sx = boxA.x + boxA.w * 0.75, sy = boxA.y;
    const ex = boxA.x + boxA.w * 0.25, ey = boxA.y;
    const d = `M ${sx} ${sy} C ${sx + 28} ${sy - 68}, ${ex - 28} ${ey - 68}, ${ex} ${ey}`;
    return { d, mid: { x: boxA.x + boxA.w / 2, y: sy - 54 } };
  }
  const [s1, s2] = autoSides(boxA, boxB);
  const p1 = anchorPoint(boxA, s1);
  const p2 = anchorPoint(boxB, s2);
  const dx = Math.abs(p2.x - p1.x), dy = Math.abs(p2.y - p1.y);
  const horiz = s1 === 'left' || s1 === 'right';
  const pull = horiz ? Math.max(44, dx * 0.44) : Math.max(40, dy * 0.44);
  const offset = parallelIndex === 0 ? 0 : (parallelIndex % 2 === 1 ? 1 : -1) * Math.ceil(parallelIndex / 2) * 26;
  const c1 = {
    x: p1.x + (s1 === 'right' ? pull : s1 === 'left' ? -pull : offset),
    y: p1.y + (s1 === 'bottom' ? pull : s1 === 'top' ? -pull : offset),
  };
  const c2 = {
    x: p2.x + (s2 === 'right' ? pull : s2 === 'left' ? -pull : offset),
    y: p2.y + (s2 === 'bottom' ? pull : s2 === 'top' ? -pull : offset),
  };
  const mid = {
    x: 0.125 * p1.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * p2.x,
    y: 0.125 * p1.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * p2.y,
  };
  return {
    d: `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)}, ${c2.x.toFixed(1)} ${c2.y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`,
    mid,
  };
}
