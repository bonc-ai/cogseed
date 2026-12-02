/** 把旧「我的认知」留下的扁平知识整理进本体模块。
 *
 *  规则记录与认知对象共用正文（sharedBody）；事实记录只保存结构化关系，
 *  长文仍由对象承载。对象上的 ontologyRefs 是本体记录与对象之间的唯一指针。
 *  迁移幂等：记录按固定 id 创建，重复执行只补缺失项和指针。
 */
import { createHash } from 'node:crypto';
import { nowIso } from '../../storage';
import { editCognitionDocument, loadCognitionStoreSync } from '../cognition_kernel/store';
import { withCognitionTransition } from '../cognition_bridge';
import { commitOntologyCommand, readOntologyDocument } from './ontology/service';
import type { CognitionStoreDocument } from '../cognition_kernel/object-model';

const SOURCE_LABEL = '由旧认知资产整理';
const PERSONAL_MODULE = 'mod-personal';
const COGNITION_MODULE = 'csmodel-cognition-module';

/** 已由早期形成流程归位的对象；不重建记录，只核对关联。 */
const ALREADY_PLACED_OBJECT_ID = 'aa-64e170f26d3311a82e22d95e';

interface PlacementRecord {
  id: string;
  record: Record<string, unknown>;
  expectedValue?: string;
}

interface PlacementSpec {
  objectId: string;
  expectedTitle: string;
  moduleId: string;
  primaryRecordId: string;
  sharedBody?: boolean;
  records: PlacementRecord[];
}

export interface KnowledgePlacementReport {
  at: string;
  uid: string;
  dryRun: boolean;
  plannedRecords: string[];
  plannedUpdates: string[];
  plannedLinks: string[];
  created: string[];
  updated: string[];
  linked: string[];
  existing: string[];
  errors: string[];
}

export interface KnowledgePlacementVerification {
  ok: boolean;
  at: string;
  checked: number;
  errors: string[];
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function objectRefs(record: Record<string, unknown> | undefined): Array<Record<string, unknown>> {
  const source = asObject(record?.source);
  const refs = source?.refs;
  return Array.isArray(refs) ? refs.filter((ref): ref is Record<string, unknown> => Boolean(asObject(ref))) : [];
}

function hasAssetRef(record: Record<string, unknown> | undefined, assetId: string): boolean {
  return objectRefs(record).some((ref) => ref.kind === 'asset' && ref.id === assetId);
}

function requireObject(
  doc: CognitionStoreDocument,
  objectId: string,
  expectedTitle: string,
  errors: string[],
): Record<string, unknown> | undefined {
  const object = asObject(doc.objects?.[objectId]);
  if (!object) {
    errors.push(`missing cognition object: ${objectId}`);
    return undefined;
  }
  if (object.title !== expectedTitle) {
    errors.push(`object title mismatch: ${objectId} expected ${expectedTitle}`);
    return undefined;
  }
  if (typeof object.statement !== 'string' || !object.statement.trim()) {
    errors.push(`empty object statement: ${objectId}`);
    return undefined;
  }
  return object;
}

function ruleRecord(
  object: Record<string, unknown>,
  moduleId: string,
  name: string,
  strength: 'required' | 'default' | 'suggestion' | 'logic',
): Record<string, unknown> {
  const applicable = Array.isArray(object.applicableWhen)
    ? object.applicableWhen.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    : [];
  const forbidden = Array.isArray(object.forbiddenWhen)
    ? object.forbiddenWhen.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    : [];
  return {
    kind: 'rule',
    moduleId,
    name,
    requirement: object.statement,
    strength,
    condition: null,
    effect: { kind: 'note' },
    exception: forbidden.join('；'),
    ...(applicable.length ? { applicableWhen: applicable } : {}),
    ...(forbidden.length ? { forbiddenWhen: forbidden } : {}),
    conversationGuidance: object.statement,
  };
}

/** 既有规则缺本体条件时补一次；只补缺失/不一致的 guidance 字段，不碰正文与生命周期。 */
function ruleGuidancePatch(
  existing: Record<string, unknown>,
  expected: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (existing.kind !== 'rule' || expected.kind !== 'rule') return undefined;
  const patch: Record<string, unknown> = {};
  if (typeof expected.conversationGuidance === 'string'
    && existing.conversationGuidance !== expected.conversationGuidance) {
    patch.conversationGuidance = expected.conversationGuidance;
  }
  for (const key of ['applicableWhen', 'forbiddenWhen'] as const) {
    if (!Array.isArray(expected[key])) continue;
    if (JSON.stringify(existing[key]) !== JSON.stringify(expected[key])) patch[key] = expected[key];
  }
  return Object.keys(patch).length ? patch : undefined;
}

function buildSpecs(doc: CognitionStoreDocument, errors: string[]): PlacementSpec[] {
  const ontology = doc.ontology;
  if (!ontology) {
    errors.push('missing ontology document');
    return [];
  }
  for (const moduleId of [PERSONAL_MODULE, COGNITION_MODULE]) {
    const module = asObject(ontology.records[moduleId]);
    if (!module || module.kind !== 'module' || module.status !== 'active') {
      errors.push(`missing active ontology module: ${moduleId}`);
    }
  }
  for (const dependency of ['type-person', 'ent-user']) {
    const record = asObject(ontology.records[dependency]);
    if (!record || record.status !== 'active') errors.push(`missing active ontology dependency: ${dependency}`);
  }

  const specs: PlacementSpec[] = [];
  const technical = requireObject(doc, 'aa-2db0703fbf29d64c9fb1ef48', '技术表达与解释规范', errors);
  if (technical) {
    specs.push({
      objectId: 'aa-2db0703fbf29d64c9fb1ef48', expectedTitle: '技术表达与解释规范',
      moduleId: PERSONAL_MODULE, primaryRecordId: 'rule-cognition-technical-expression', sharedBody: true,
      records: [{ id: 'rule-cognition-technical-expression', record: ruleRecord(technical, PERSONAL_MODULE, '技术表达与解释规范', 'default') }],
    });
  }

  const presentation = requireObject(doc, 'aa-91ca0783796682f907e413f2', '公开演示PPT须有高设计感', errors);
  if (presentation) {
    specs.push({
      objectId: 'aa-91ca0783796682f907e413f2', expectedTitle: '公开演示PPT须有高设计感',
      moduleId: PERSONAL_MODULE, primaryRecordId: 'rule-cognition-ppt-visual-design', sharedBody: true,
      records: [{ id: 'rule-cognition-ppt-visual-design', record: ruleRecord(presentation, PERSONAL_MODULE, '公开演示PPT须有高设计感', 'required') }],
    });
  }

  const explanation = requireObject(doc, 'aa-e762568c1cf16f5c22423582', '解释问题须从最底层概念讲起', errors);
  if (explanation) {
    specs.push({
      objectId: 'aa-e762568c1cf16f5c22423582', expectedTitle: '解释问题须从最底层概念讲起',
      moduleId: PERSONAL_MODULE, primaryRecordId: 'rule-cognition-bottom-up-explanation', sharedBody: true,
      records: [{ id: 'rule-cognition-bottom-up-explanation', record: ruleRecord(explanation, PERSONAL_MODULE, '解释问题须从最底层概念讲起', 'required') }],
    });
  }

  const focus = requireObject(doc, 'aa-20e87048a37887c4580f097a', '用户当前主攻记忆体系', errors);
  if (focus) {
    specs.push({
      objectId: 'aa-20e87048a37887c4580f097a', expectedTitle: '用户当前主攻记忆体系',
      moduleId: PERSONAL_MODULE, primaryRecordId: 'assert-personal-current-focus',
      records: [
        {
          id: 'def-personal-current-focus',
          record: {
            kind: 'definition', moduleId: PERSONAL_MODULE, name: '当前主攻方向',
            description: '用户当前主要投入开发的系统方向。',
            definitionKind: 'attribute', subjectTypes: ['type-person'], objectTypes: [],
            valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject',
          },
        },
        {
          id: 'assert-personal-current-focus',
          expectedValue: '记忆体系',
          record: {
            kind: 'assertion', moduleId: PERSONAL_MODULE, subjectId: 'ent-user',
            definitionId: 'def-personal-current-focus',
            object: { kind: 'literal', valueType: 'text', value: '记忆体系' },
            validity: { from: '2026-11-05', until: null, precision: 'day', timezone: 'Asia/Shanghai' },
            certainty: 'confirmed',
          },
        },
      ],
    });
  }

  const twoHomes = requireObject(doc, 'aa-a860d2ac574b36af3beb38ec', '本体与认知资产底层一体', errors);
  if (twoHomes) {
    specs.push({
      objectId: 'aa-a860d2ac574b36af3beb38ec', expectedTitle: '本体与认知资产底层一体',
      moduleId: COGNITION_MODULE, primaryRecordId: 'assert-cognition-two-homes',
      records: [
        {
          id: 'type-cogseed-ontology-cognition',
          record: {
            kind: 'definition', moduleId: COGNITION_MODULE, name: '本体与认知资产',
            description: 'CogSeed 中本体与认知资产作为一套底层存储与两套读写入口的整体。',
            definitionKind: 'type', subjectTypes: [], objectTypes: [],
            valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject',
          },
        },
        {
          id: 'ent-cogseed-ontology-cognition',
          record: {
            kind: 'entity', moduleId: COGNITION_MODULE, typeId: 'type-cogseed-ontology-cognition',
            name: 'CogSeed 的本体与认知资产',
            description: '本体与认知资产在存储层一体、对外读写分两套入口。',
            aliases: ['本体与认知资产'], identityStatus: 'confirmed',
          },
        },
        {
          id: 'def-cogseed-ontology-cognition-relation',
          record: {
            kind: 'definition', moduleId: COGNITION_MODULE, name: '存储与接口关系',
            description: '本体与认知资产在存储层和对外读写入口之间的关系。',
            definitionKind: 'attribute', subjectTypes: ['type-cogseed-ontology-cognition'], objectTypes: [],
            valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject',
          },
        },
        {
          id: 'assert-cognition-two-homes',
          expectedValue: '底层一体，接口两张皮',
          record: {
            kind: 'assertion', moduleId: COGNITION_MODULE, subjectId: 'ent-cogseed-ontology-cognition',
            definitionId: 'def-cogseed-ontology-cognition-relation',
            object: { kind: 'literal', valueType: 'text', value: '底层一体，接口两张皮' },
            validity: { from: null, until: null, precision: 'day', timezone: 'Asia/Shanghai' },
            certainty: 'confirmed',
          },
        },
      ],
    });
  }

  return specs;
}

function recordShapeMatches(
  existing: Record<string, unknown>,
  spec: PlacementRecord,
  objectId: string,
  errors: string[],
): boolean {
  const expected = spec.record;
  if (existing.kind !== expected.kind || existing.moduleId !== expected.moduleId) {
    errors.push(`ontology record shape mismatch: ${spec.id}`);
    return false;
  }
  if (!hasAssetRef(existing, objectId)) {
    errors.push(`ontology record lost asset provenance: ${spec.id}`);
    return false;
  }
  return true;
}

function linkMissing(
  object: Record<string, unknown> | undefined,
  spec: PlacementSpec,
): boolean {
  if (!object) return false;
  const refs = Array.isArray(object.ontologyRefs) ? object.ontologyRefs : [];
  const ref = asObject(refs.find((entry) => asObject(entry)?.recordId === spec.primaryRecordId));
  if (!ref) return true;
  return spec.sharedBody === true && ref.sharedBody !== true;
}

function linkObjects(
  doc: CognitionStoreDocument,
  specs: PlacementSpec[],
  linked: string[],
): void {
  const now = nowIso();
  for (const spec of specs) {
    const object = asObject(doc.objects?.[spec.objectId]);
    const record = asObject(doc.ontology?.records[spec.primaryRecordId]);
    if (!object || !record || !hasAssetRef(record, spec.objectId)) continue;
    const refs = Array.isArray(object.ontologyRefs)
      ? object.ontologyRefs.filter((entry): entry is Record<string, unknown> => Boolean(asObject(entry)))
      : [];
    const existing = asObject(refs.find((entry) => entry.recordId === spec.primaryRecordId));
    if (existing) {
      const needsShared = spec.sharedBody === true && existing.sharedBody !== true;
      if (!needsShared) continue;
      existing.sharedBody = true;
      existing.groupId ??= spec.moduleId;
      existing.moduleId ??= spec.moduleId;
      existing.versionPolicy ??= 'current';
    } else {
      refs.push({
        groupId: spec.moduleId, moduleId: spec.moduleId, recordId: spec.primaryRecordId,
        versionPolicy: 'current', ...(spec.sharedBody ? { sharedBody: true } : {}),
      });
    }
    object.ontologyRefs = refs;
    object.updatedAt = now;
    linked.push(spec.objectId);
  }
}

export async function placeKnowledgeIntoOntology(
  uid: string,
  options: { dryRun: boolean },
): Promise<KnowledgePlacementReport> {
  const report: KnowledgePlacementReport = {
    at: nowIso(), uid, dryRun: options.dryRun,
    plannedRecords: [], plannedUpdates: [], plannedLinks: [], created: [], updated: [], linked: [], existing: [], errors: [],
  };
  const doc = loadCognitionStoreSync(uid);
  const specs = buildSpecs(doc, report.errors);
  if (report.errors.length) return report;

  const ontology = doc.ontology!;
  const missing: Array<{ spec: PlacementSpec; record: PlacementRecord }> = [];
  const updates: Array<{ record: PlacementRecord; patch: Record<string, unknown>; expectedVersion: number }> = [];
  for (const spec of specs) {
    for (const record of spec.records) {
      const existing = asObject(ontology.records[record.id]);
      if (!existing) {
        missing.push({ spec, record });
        continue;
      }
      if (recordShapeMatches(existing, record, spec.objectId, report.errors)) {
        report.existing.push(record.id);
        const patch = ruleGuidancePatch(existing, record.record);
        if (patch) updates.push({ record, patch, expectedVersion: Number(existing.version) });
      }
    }
    if (linkMissing(asObject(doc.objects?.[spec.objectId]), spec)) report.plannedLinks.push(spec.objectId);
  }
  if (report.errors.length) return report;

  report.plannedRecords = missing.map(({ record }) => record.id);
  report.plannedUpdates = updates.map(({ record }) => record.id);
  if (!options.dryRun && (missing.length || updates.length)) {
    const actions = [
      ...missing.map(({ spec, record }) => ({
        intent: 'create' as const,
        recordId: record.id,
        record: record.record,
        sourceLabel: SOURCE_LABEL,
        sourceRefs: [{ kind: 'asset' as const, id: spec.objectId }],
      })),
      ...updates.map(({ record, patch, expectedVersion }) => ({
        intent: 'update' as const,
        recordId: record.id,
        expectedVersion,
        patch,
        sourceLabel: SOURCE_LABEL,
      })),
    ];
    const commandId = 'knowledge-placement-' + createHash('sha256')
      .update(JSON.stringify(actions)).digest('hex').slice(0, 32);
    const outcome = await commitOntologyCommand(uid, {
      commandId,
      expectedRevision: readOntologyDocument(uid).revision,
      actions,
    });
    const createdIds = new Set(missing.map(({ record }) => record.id));
    const updatedIds = new Set(updates.map(({ record }) => record.id));
    report.created = outcome.receipt.changedIds.filter((id) => createdIds.has(id));
    report.updated = outcome.receipt.changedIds.filter((id) => updatedIds.has(id));
  }

  if (!options.dryRun) {
    await withCognitionTransition(uid, () => editCognitionDocument(uid, (draft) => {
      linkObjects(draft, specs, report.linked);
    }, { skipVersionJournal: true }));
  }
  return report;
}

export function verifyKnowledgePlacement(uid: string): KnowledgePlacementVerification {
  const errors: string[] = [];
  const doc = loadCognitionStoreSync(uid);
  const specs = buildSpecs(doc, errors);
  let checked = 0;
  for (const spec of specs) {
    const object = asObject(doc.objects?.[spec.objectId]);
    const primary = asObject(doc.ontology?.records[spec.primaryRecordId]);
    if (!object) {
      errors.push(`missing cognition object: ${spec.objectId}`);
      continue;
    }
    if (!primary) {
      errors.push(`missing primary ontology record: ${spec.primaryRecordId}`);
      continue;
    }
    for (const record of spec.records) {
      checked += 1;
      const existing = asObject(doc.ontology?.records[record.id]);
      if (!existing) {
        errors.push(`missing ontology record: ${record.id}`);
        continue;
      }
      recordShapeMatches(existing, record, spec.objectId, errors);
      if (existing.status !== 'active') errors.push(`inactive ontology record: ${record.id}`);
      const module = asObject(doc.ontology?.records[String(existing.moduleId)]);
      if (!module || module.kind !== 'module' || module.status !== 'active') {
        errors.push(`inactive ontology module: ${String(existing.moduleId)}`);
      }
      if (existing.kind === 'rule' && existing.requirement !== object.statement) {
        errors.push(`rule body differs from cognition object: ${record.id}`);
      }
      if (existing.kind === 'rule') {
        const expectedApplicable = Array.isArray(object.applicableWhen)
          ? object.applicableWhen.filter((value) => typeof value === 'string' && Boolean(value.trim()))
          : [];
        const actualApplicable = Array.isArray(existing.applicableWhen) ? existing.applicableWhen : [];
        if (JSON.stringify(actualApplicable) !== JSON.stringify(expectedApplicable)) {
          errors.push(`rule applicable conditions differ from cognition object: ${record.id}`);
        }
        const expectedForbidden = Array.isArray(object.forbiddenWhen)
          ? object.forbiddenWhen.filter((value) => typeof value === 'string' && Boolean(value.trim()))
          : [];
        const actualForbidden = Array.isArray(existing.forbiddenWhen) ? existing.forbiddenWhen : [];
        if (JSON.stringify(actualForbidden) !== JSON.stringify(expectedForbidden)) {
          errors.push(`rule forbidden conditions differ from cognition object: ${record.id}`);
        }
        if (existing.conversationGuidance !== object.statement) {
          errors.push(`rule conversation guidance differs from cognition object: ${record.id}`);
        }
      }
      if (record.expectedValue !== undefined && existing.kind === 'assertion') {
        const value = asObject(existing.object)?.value;
        if (value !== record.expectedValue) errors.push(`fact value mismatch: ${record.id}`);
      }
    }
    const refs = Array.isArray(object.ontologyRefs) ? object.ontologyRefs : [];
    const ref = asObject(refs.find((entry) => asObject(entry)?.recordId === spec.primaryRecordId));
    if (!ref) errors.push(`missing object pointer: ${spec.objectId}`);
    else if (spec.sharedBody === true && ref.sharedBody !== true) errors.push(`missing shared body pointer: ${spec.objectId}`);
  }

  const alreadyPlaced = asObject(doc.objects?.[ALREADY_PLACED_OBJECT_ID]);
  const alreadyRefs = Array.isArray(alreadyPlaced?.ontologyRefs) ? alreadyPlaced.ontologyRefs : [];
  if (!alreadyPlaced) errors.push(`missing cognition object: ${ALREADY_PLACED_OBJECT_ID}`);
  else if (!alreadyRefs.length) errors.push(`missing object pointer: ${ALREADY_PLACED_OBJECT_ID}`);
  else for (const ref of alreadyRefs) {
    const record = asObject(doc.ontology?.records[String(asObject(ref)?.recordId)]);
    if (!record || !hasAssetRef(record, ALREADY_PLACED_OBJECT_ID)) {
      errors.push(`ontology record lost asset provenance: ${String(asObject(ref)?.recordId)}`);
    }
  }

  return { ok: errors.length === 0, at: nowIso(), checked, errors };
}
