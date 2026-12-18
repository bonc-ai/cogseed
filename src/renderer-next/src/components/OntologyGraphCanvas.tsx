import { loadOntologyBatch } from '../api/ontologyBatch';
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { ontologyGraph } from './ontology-graph-engine';
import type { GraphDoc, GraphRecord } from './ontologyGraphModel';
import './ontology-graph.css';
import {
  readOntologyMd,
  type OntologyMdDocument,
  type OntologyMdSummary,
} from '../api/cognitionOntology';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';

type T = ReturnType<typeof useI18n>['t'];
type AccountGeneration = { current: number };
type GraphScope = 'current' | 'all';



type JumpTarget =
  | { kind: 'ontology'; ontologyId: string; anchor?: string }
  | { kind: 'skill'; target: string }
  | { kind: 'rule'; ontologyId: string; title: string; anchorId?: string }
  | { kind: 'entity'; ontologyId: string; name: string; anchorId?: string }
  | { kind: 'concept'; ontologyId: string; name: string; anchorId?: string };

export type GraphJumpPayload =
  | { kind: 'skill'; skillId: string }
  | { kind: 'ontology'; ontologyId: string; anchor?: string }
  | { kind: 'node'; ontologyId: string; nodeKind: 'rule' | 'entity' | 'concept'; label: string; anchorId?: string };

function parseOntologyRefTarget(raw: string): { key: string; anchor: string } {
  const clean = String(raw || '').trim();
  const hashIdx = clean.indexOf('#');
  if (hashIdx < 0) return { key: clean, anchor: '' };
  return {
    key: clean.slice(0, hashIdx).trim(),
    anchor: clean.slice(hashIdx + 1).trim(),
  };
}

function buildGraphDocFromOntologyMd(
  docs: OntologyMdDocument[],
  allItems: OntologyMdSummary[],
  t: T,
): { doc: GraphDoc; jumpTargets: Map<string, JumpTarget>; hasContent: boolean } {
  const records: Record<string, GraphRecord> = {};
  const jumpTargets = new Map<string, JumpTarget>();
  const list = docs.filter(d => d && d.parsed);
  const activeIds = new Set(list.map(d => d.id));
  const idByTitle = new Map(list.map(d => [String(d.parsed.meta.title || '').trim(), d.id]));
  const knownIds = new Set([...activeIds, ...allItems.map(i => i.id).filter(Boolean)]);
  const knownIdByTitle = new Map(idByTitle);
  for (const item of allItems) {
    const title = String(item?.title || '').trim();
    if (title && item?.id && !knownIdByTitle.has(title)) knownIdByTitle.set(title, item.id);
  }
  const resolveOntologyTarget = (rawTarget: string) => {
    const { key, anchor } = parseOntologyRefTarget(rawTarget.replace(/^ontology:/i, ''));
    const targetModId = knownIds.has(key) ? key : (knownIdByTitle.get(key) || '');
    return { key, anchor, targetModId };
  };

  let hasInnerItems = false;

  for (const doc of list) {
    const { meta, concepts, entities, rules, sources } = doc.parsed;
    const sourceByTag = new Map((sources || []).map(s => [s.tag, s.label]));
    const resolveSource = (tags?: string[]) => {
      const labels = (tags || []).map(tag => sourceByTag.get(tag) || tag).filter(Boolean);
      return { kind: 'user', label: labels.join('；') || t('cognition.ontmd_actor_user', '人工') };
    };

    records[doc.id] = {
      id: doc.id,
      kind: 'module',
      status: meta.status || 'active',
      access: meta.access || 'task',
      name: meta.title || doc.id,
      description: meta.description || '',
      scope: { kind: meta.scope || 'personal', ...(meta.scopeId ? { id: meta.scopeId } : {}) },
      version: meta.version || 1,
      source: { kind: 'user', label: `ontology/${doc.id}/ONTOLOGY.md` },
    };
    jumpTargets.set(doc.id, { kind: 'ontology', ontologyId: doc.id });

    const conceptIdByName = new Map<string, string>();
    (concepts || []).forEach((c, idx) => {
      hasInnerItems = true;
      const defId = `def-${doc.id}-${idx}`;
      conceptIdByName.set(c.name, defId);
      records[defId] = {
        id: defId,
        kind: 'definition',
        moduleId: doc.id,
        status: 'active',
        access: meta.access || 'task',
        name: c.name,
        description: [c.description, c.boundary ? `边界：${c.boundary}` : ''].filter(Boolean).join(' · '),
        definitionKind: 'type',
        subjectTypes: [],
        objectTypes: [],
        source: { kind: 'user', label: meta.title || doc.id },
      };
      jumpTargets.set(defId, { kind: 'concept', ontologyId: doc.id, name: c.name, anchorId: c.anchorId });
    });

    const entityIdByName = new Map<string, string>();
    const ensureTypeDef = (typeName?: string) => {
      const clean = String(typeName || '').trim();
      if (!clean) return '';
      const existing = conceptIdByName.get(clean);
      if (existing) return existing;
      const defId = `def-type-${doc.id}-${conceptIdByName.size}`;
      conceptIdByName.set(clean, defId);
      records[defId] = {
        id: defId,
        kind: 'definition',
        moduleId: doc.id,
        status: 'active',
        access: meta.access || 'task',
        name: clean,
        description: '',
        definitionKind: 'type',
        subjectTypes: [],
        objectTypes: [],
        source: { kind: 'user', label: meta.title || doc.id },
      };
      return defId;
    };

    (entities || []).forEach((ent, idx) => {
      hasInnerItems = true;
      const entId = `ent-${doc.id}-${idx}`;
      entityIdByName.set(ent.name, entId);
      records[entId] = {
        id: entId,
        kind: 'entity',
        moduleId: doc.id,
        status: 'active',
        access: meta.access || 'task',
        name: ent.name,
        typeId: ensureTypeDef(ent.entityType),
        description: ent.summary || '',
        aliases: [],
        identityStatus: 'confirmed',
        source: resolveSource(ent.sources),
      };
      jumpTargets.set(entId, { kind: 'entity', ontologyId: doc.id, name: ent.name, anchorId: ent.anchorId });
    });

    let relIdx = 0;
    let factIdx = 0;
    let refIdx = 0;
    const predDefByName = new Map<string, string>();
    const ensurePredDef = (predName: string, kind: 'attribute' | 'relation') => {
      const key = `${kind}:${predName}`;
      const existing = predDefByName.get(key);
      if (existing) return existing;
      const defId = `def-${kind}-${doc.id}-${predDefByName.size}`;
      predDefByName.set(key, defId);
      records[defId] = {
        id: defId,
        kind: 'definition',
        moduleId: doc.id,
        status: 'active',
        access: meta.access || 'task',
        name: predName,
        description: '',
        definitionKind: kind,
        subjectTypes: [],
        objectTypes: [],
        source: { kind: 'user', label: meta.title || doc.id },
      };
      return defId;
    };

    (entities || []).forEach(ent => {
      const subjId = entityIdByName.get(ent.name);
      if (!subjId) return;

      (ent.facts || []).forEach(f => {
        const defId = ensurePredDef(f.key, 'attribute');
        const factId = `fact-${doc.id}-${factIdx++}`;
        const valText = f.status && f.status !== '当前' ? `${f.value}（${f.status}）` : f.value;
        records[factId] = {
          id: factId,
          kind: 'assertion',
          moduleId: doc.id,
          status: 'active',
          access: meta.access || 'task',
          subjectId: subjId,
          definitionId: defId,
          object: { kind: 'literal', valueType: 'text', value: valText },
          validity: { from: null, until: null, precision: 'day' },
          certainty: f.status === '待核对' ? 'unknown' : f.status === '推断' ? 'inferred' : 'confirmed',
          source: resolveSource(f.sources),
        };
        jumpTargets.set(factId, { kind: 'entity', ontologyId: doc.id, name: ent.name, anchorId: ent.anchorId });
      });

      (ent.relations || []).forEach(r => {
        if (r.targetKind === 'ontology' || /^ontology:/i.test(r.target)) {
          const { targetModId, anchor } = resolveOntologyTarget(r.target);
          if (targetModId && targetModId !== doc.id) {
            hasInnerItems = true;
            const refId = `ref-${doc.id}-${refIdx++}`;
            records[refId] = {
              id: refId,
              kind: 'reference',
              moduleId: doc.id,
              targetModuleId: targetModId,
              ...(anchor ? { targetAnchor: anchor } : {}),
              name: r.predicate,
              status: 'active',
              access: meta.access || 'task',
              source: resolveSource(r.sources),
            };
            jumpTargets.set(refId, { kind: 'ontology', ontologyId: targetModId, ...(anchor ? { anchor } : {}) });
          }
          return;
        }
        let targetEntId = '';
        if (r.targetKind === 'skill' || /^skill:/i.test(r.target)) {
          const slug = r.target.replace(/^skill:/i, '').trim();
          targetEntId = `skill-${doc.id}-${slug}`;
          if (!records[targetEntId]) {
            records[targetEntId] = {
              id: targetEntId,
              kind: 'entity',
              isSkill: true,
              moduleId: doc.id,
              status: 'active',
              access: meta.access || 'task',
              name: slug,
              typeId: ensureTypeDef(t('cognition.ontmd_leg_skill', '技能')),
              description: t('cognition.tab_skill', '认知技能'),
              source: resolveSource(r.sources),
            };
            jumpTargets.set(targetEntId, { kind: 'skill', target: slug });
          }
        } else {
          targetEntId = entityIdByName.get(r.target) || '';
          if (!targetEntId) {
            targetEntId = `ext-${doc.id}-${relIdx}`;
            entityIdByName.set(r.target, targetEntId);
            records[targetEntId] = {
              id: targetEntId,
              kind: 'entity',
              moduleId: doc.id,
              status: 'active',
              access: meta.access || 'task',
              name: r.target,
              typeId: '',
              description: '',
              source: resolveSource(r.sources),
            };
            jumpTargets.set(targetEntId, { kind: 'entity', ontologyId: doc.id, name: r.target });
          }
        }
        const defId = ensurePredDef(r.predicate, 'relation');
        const edgeId = `rel-${doc.id}-${relIdx++}`;
        records[edgeId] = {
          id: edgeId,
          kind: 'assertion',
          moduleId: doc.id,
          status: 'active',
          access: meta.access || 'task',
          subjectId: subjId,
          definitionId: defId,
          object: { kind: 'entity', id: targetEntId },
          validity: { from: null, until: null, precision: 'day' },
          certainty: r.status === '待核对' ? 'unknown' : r.status === '推断' ? 'inferred' : 'confirmed',
          source: resolveSource(r.sources),
        };
        jumpTargets.set(edgeId, { kind: 'entity', ontologyId: doc.id, name: ent.name, anchorId: ent.anchorId });
      });
    });

    const docRules = Array.isArray(rules) ? rules : [];
    docRules.forEach((rule, idx) => {
      hasInnerItems = true;
      const ruleId = `rule-${doc.id}-${idx}`;
      let anchoredEntityId = '';
      for (const link of rule.links || []) {
        if (/^ontology:/i.test(link)) {
          const { targetModId, anchor } = resolveOntologyTarget(link.slice(9));
          if (targetModId && targetModId !== doc.id) {
            const refId = `ref-${doc.id}-${refIdx++}`;
            records[refId] = {
              id: refId,
              kind: 'reference',
              moduleId: doc.id,
              targetModuleId: targetModId,
              ...(anchor ? { targetAnchor: anchor } : {}),
              name: rule.title,
              status: 'active',
              access: meta.access || 'task',
              source: resolveSource(rule.sources),
            };
            jumpTargets.set(refId, { kind: 'ontology', ontologyId: targetModId, ...(anchor ? { anchor } : {}) });
          }
        } else if (/^skill:/i.test(link)) {
          const slug = link.slice(6).trim();
          if (slug) {
            const skillNodeId = `skill-${doc.id}-${slug}`;
            if (!records[skillNodeId]) {
              records[skillNodeId] = {
                id: skillNodeId,
                kind: 'entity',
                isSkill: true,
                moduleId: doc.id,
                status: 'active',
                access: meta.access || 'task',
                name: slug,
                typeId: ensureTypeDef(t('cognition.ontmd_leg_skill', '技能')),
                description: t('cognition.tab_skill', '认知技能'),
                source: resolveSource(rule.sources),
              };
              jumpTargets.set(skillNodeId, { kind: 'skill', target: slug });
            }
            if (!anchoredEntityId) anchoredEntityId = skillNodeId;
          }
        } else if (!anchoredEntityId && entityIdByName.has(link)) {
          anchoredEntityId = entityIdByName.get(link) || '';
        }
      }
      const requirement = rule.condition ? `适用：${rule.condition} · ${rule.body || ''}` : (rule.body || '');
      records[ruleId] = {
        id: ruleId,
        kind: 'rule',
        moduleId: doc.id,
        status: 'active',
        access: meta.access || 'task',
        name: rule.title,
        requirement,
        exception: rule.exception || '',
        unconditional: Boolean(rule.unconditional),
        strength: rule.unconditional ? 'required' : 'default',
        condition: null,
        effect: anchoredEntityId ? { kind: 'note', entityId: anchoredEntityId } : { kind: 'note' },
        source: resolveSource(rule.sources),
      };
      jumpTargets.set(ruleId, { kind: 'rule', ontologyId: doc.id, title: rule.title, anchorId: rule.anchorId });
    });

    for (const link of meta.links || []) {
      if (/^ontology:/i.test(link.target || '')) {
        const { targetModId, anchor } = resolveOntologyTarget(String(link.target).slice(9));
        if (targetModId && targetModId !== doc.id) {
          hasInnerItems = true;
          const refId = `ref-${doc.id}-${refIdx++}`;
          records[refId] = {
            id: refId,
            kind: 'reference',
            moduleId: doc.id,
            targetModuleId: targetModId,
            ...(anchor ? { targetAnchor: anchor } : {}),
            name: link.relation || meta.title || doc.id,
            status: 'active',
            access: meta.access || 'task',
            source: { kind: 'user', label: meta.title || doc.id },
          };
          jumpTargets.set(refId, { kind: 'ontology', ontologyId: targetModId, ...(anchor ? { anchor } : {}) });
        }
      }
    }
  }

  return {
    doc: { records },
    jumpTargets,
    hasContent: list.length > 1 ? list.length > 0 : hasInnerItems,
  };
}

function graphTextOverride(t: T, key: string, fallback?: string, vars?: Record<string, string | number>): string {
  const overrides: Record<string, () => string> = {
    standingRulesTitle: () => t('cognition.ontmd_graph_general_rules', '通用规则'),
    onDemandRulesTitle: () => t('cognition.ontmd_graph_scoped_rules', '场景规则'),
    standingRulesHint: () => t('cognition.ontmd_graph_general_hint', '当前作用域内始终适用的通用规则。'),
    onDemandRulesHint: () => t('cognition.ontmd_graph_scoped_hint', '命中具体适用条件时由系统按需展开。'),
    standingShort: () => t('cognition.ontmd_graph_general_short', '通用'),
    onDemandShort: () => t('cognition.ontmd_graph_scoped_short', '场景'),
    graphGroupStandingBadge: () => t('cognition.ontmd_graph_general_badge', '{count} 条 · 始终适用', vars),
    graphGroupOnDemandBadge: () => t('cognition.ontmd_graph_scoped_badge', '{count} 条 · 按条件触发', vars),
    graphBranchStanding: () => t('cognition.ontmd_graph_general_rules', '通用规则'),
    graphBranchOnDemand: () => t('cognition.ontmd_graph_scoped_rules', '场景规则'),
    cardStandingSummary: () => t('cognition.ontmd_graph_general_summary', '{count} 条通用', vars),
  };
  if (overrides[key]) return overrides[key]();
  return t(`ontologyWorkspace.${key}`, fallback, vars);
}

export function OntologyGraphCanvas({
  t,
  doc,
  items,
  accountGeneration,
  docCache,
  onOpenModuleGraph,
  onJump,
}: {
  t: T;
  doc: OntologyMdDocument;
  items: OntologyMdSummary[];
  accountGeneration: AccountGeneration;
  docCache: MutableRefObject<Map<string, OntologyMdDocument>>;
  onOpenModuleGraph: (ontologyId: string) => void;
  onJump: (payload: GraphJumpPayload) => void;
}) {
  const [graphScope, setGraphScope] = useState<GraphScope>('current');
  const [snapshot, setSnapshot] = useState<{
    items: OntologyMdSummary[];
    account: number;
    docs: OntologyMdDocument[];
    incomplete: boolean;
  }>();
  const allDocs = snapshot?.items === items && snapshot.account === accountGeneration.current
    ? snapshot.docs : undefined;
  const loading = graphScope === 'all' && !allDocs;
  const hostRef = useRef<HTMLDivElement>(null);

  const tRef = useRef(t);
  tRef.current = t;
  const onOpenModuleGraphRef = useRef(onOpenModuleGraph);
  onOpenModuleGraphRef.current = onOpenModuleGraph;
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;

  useEffect(() => {
    if (graphScope !== 'all') {
      setSnapshot(undefined);
      return;
    }
    let cancelled = false;
    const account = accountGeneration.current;
    const current = () => !cancelled && account === accountGeneration.current;
    const active = items.filter(item => item.status === 'active');
    void loadOntologyBatch(active, docCache.current, readOntologyMd, current).then(result => {
      if (!current() || !result) return;
      setSnapshot({ account, items, docs: result.docs, incomplete: result.failed.length > 0 });
    });
    return () => { cancelled = true; };
  }, [accountGeneration, docCache, graphScope, items]);

  const built = useMemo(() => {
    if (loading) return null;
    const docs = graphScope === 'all' ? (allDocs ?? []) : [doc];
    return buildGraphDocFromOntologyMd(docs, items, t);
  }, [allDocs, doc, graphScope, items, loading, t]);

  const hasRenderableGraph = Boolean(built && built.hasContent && Object.keys(built.doc.records).length > 0);

  useEffect(() => {
    const host = hostRef.current;
    const api = ontologyGraph;
    if (!host || loading || !built || !hasRenderableGraph) return;
    const controller = api.mount(host, {
      doc: built.doc,
      moduleId: graphScope === 'all' ? '' : doc.id,
      text: (key, fallback, vars) => graphTextOverride(tRef.current, key, fallback, vars),
      isStanding: rec => Boolean(rec && rec.kind === 'rule' && rec.unconditional),
      onOpenModuleGraph: ontId => {
        if (!ontId) return;
        setGraphScope('current');
        onOpenModuleGraphRef.current(ontId);
      },
      onSelect: payload => {
        if (!payload?.open) return;
        const target = payload.recordId ? built.jumpTargets.get(payload.recordId) : undefined;
        if (!target) {
          onJumpRef.current({ kind: 'ontology', ontologyId: doc.id });
          return;
        }
        if (target.kind === 'skill') {
          onJumpRef.current({ kind: 'skill', skillId: target.target });
          return;
        }
        if (target.kind === 'ontology') {
          onJumpRef.current({ kind: 'ontology', ontologyId: target.ontologyId, anchor: target.anchor });
          return;
        }
        if (target.kind === 'rule') {
          onJumpRef.current({
            kind: 'node',
            ontologyId: target.ontologyId,
            nodeKind: 'rule',
            label: target.title,
            anchorId: target.anchorId,
          });
          return;
        }
        onJumpRef.current({
          kind: 'node',
          ontologyId: target.ontologyId,
          nodeKind: target.kind,
          label: target.name,
          anchorId: target.anchorId,
        });
      },
    });
    return () => controller.destroy();
  }, [built, doc.id, graphScope, hasRenderableGraph, loading]);

  return (
    <section className="cognition-ontology-graph-shell" data-ontology-md-graph>
      <div className="cognition-ontology-graph-bar">
        <div
          className="cognition-ontology-graph-scope"
          role="group"
          aria-label={t('cognition.ontmd_graph_scope', '图谱范围')}
        >
          <button
            type="button"
            className={`text-button${graphScope === 'current' ? ' is-active' : ''}`}
            aria-pressed={graphScope === 'current'}
            data-ontology-md-graph-scope="current"
            onClick={() => setGraphScope('current')}
          >
            {t('cognition.ontmd_graph_current', '当前本体')}
          </button>
          <button
            type="button"
            className={`text-button${graphScope === 'all' ? ' is-active' : ''}`}
            aria-pressed={graphScope === 'all'}
            data-ontology-md-graph-scope="all"
            onClick={() => setGraphScope('all')}
          >
            {t('cognition.ontmd_graph_all', '全部本体')}
          </button>
        </div>
      </div>

      {graphScope === 'all' && allDocs && snapshot?.incomplete && (
        <p role="alert">{t('cognition.ontmd_graph_incomplete', '部分本体读取失败，请刷新后重试。')}</p>
      )}
      {/* The graph engine owns only this keyed host, never React's loading/empty nodes. */}
      {loading ? (
        <div className="cognition-ontology-graph-state" role="status">
          <Icon name="loader" />
          <p>{t('common.loading', '加载中…')}</p>
        </div>
      ) : !hasRenderableGraph ? (
        <div className="cognition-ontology-graph-state" data-ontology-md-graph-empty>
          <h4>{t('cognition.ontmd_graph_empty_title', '还没有可展示的关系节点')}</h4>
          <p>{t('cognition.ontmd_graph_empty_desc', '在文档中添加实体、规则或 [[双链]] 后，关系图会自动生成。')}</p>
        </div>
      ) : (
        <div key="canvas" ref={hostRef} className="cognition-ontology-graph-host" data-ontology-md-graph-host />
      )}
    </section>
  );
}
