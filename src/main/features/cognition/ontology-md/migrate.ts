/**
 * One-shot migration: projects legacy T/R/A JSON records inside
 * `cognition-store.json` into real Markdown-first `<uid>/cloud/ontology/<id>/ONTOLOGY.md`
 * files without deleting or mutating the legacy store.
 *
 * Idempotent: tracks migrated user IDs in memory and via marker file
 * `<uid>/local/migrations/ontology-md-v1.json`; never overwrites an existing `ONTOLOGY.md`.
 */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createLogger } from '../../../logger';
import { isWindowsDeviceName, userOntologyMdMigrationMarkerFile } from '../../../paths';
import { safeId, writeJson } from '../../../storage';
import { fileEditLock } from '../../../util/locks';
import { logErrorRef, maskId } from '../../../util/log-redact';
import { corruptRecordFor } from '../../../util/corrupt-guard';
import { cognitionStorePath, loadCognitionStoreSync } from '../../cognition_kernel/store';
import { SYSTEM_ONTOLOGY_MODULE_IDS } from '../skill-home';

const log = createLogger('ontology-md-migrate');
interface LegacyOntologyBase {
  id: string;
  kind: 'module' | 'definition' | 'entity' | 'assertion' | 'rule' | 'reference';
  status: string;
  access?: string;
  standing?: boolean;
  certainty?: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  source?: { kind?: string; label?: string };
}

interface LegacyOntologyModule extends LegacyOntologyBase {
  kind: 'module';
  name: string;
  description?: string;
  scope?: { kind?: string; id?: string };
}

interface LegacyOntologyDefinition extends LegacyOntologyBase {
  kind: 'definition';
  moduleId: string;
  name: string;
  description?: string;
  definitionKind: 'type' | 'relation' | 'attribute';
  subjectTypes: string[];
  objectTypes: string[];
  valueType: string;
}

interface LegacyOntologyEntity extends LegacyOntologyBase {
  kind: 'entity';
  moduleId: string;
  typeId?: string;
  name: string;
  description?: string;
  aliases?: string[];
  identityStatus?: string;
}

interface LegacyOntologyAssertion extends LegacyOntologyBase {
  kind: 'assertion';
  moduleId: string;
  subjectId: string;
  definitionId: string;
  object: { kind: 'entity'; id: string } | { kind: 'literal'; value: string | number | boolean };
  validity?: { from?: string | null; until?: string | null };
}

interface LegacyOntologyRule extends LegacyOntologyBase {
  kind: 'rule';
  moduleId: string;
  name: string;
  requirement?: string;
  conversationGuidance?: string;
  strength?: string;
  condition?: unknown;
  exception?: string;
}

interface LegacyOntologyReference extends LegacyOntologyBase {
  kind: 'reference';
  moduleId: string;
  targetModuleId?: string;
  targetRecordId?: string;
  description?: string;
}

type LegacyOntologyRecord =
  | LegacyOntologyModule
  | LegacyOntologyDefinition
  | LegacyOntologyEntity
  | LegacyOntologyAssertion
  | LegacyOntologyRule
  | LegacyOntologyReference;

interface LegacyOntologyDocument {
  records?: Record<string, LegacyOntologyRecord>;
}

type OntologyAssertion = LegacyOntologyAssertion;
type OntologyDefinition = LegacyOntologyDefinition;
type OntologyDocument = LegacyOntologyDocument;
type OntologyEntity = LegacyOntologyEntity;
type OntologyModule = LegacyOntologyModule;
type OntologyRecord = LegacyOntologyRecord;
type OntologyReference = LegacyOntologyReference;
type OntologyRule = LegacyOntologyRule;

function isLegacyStandingRule(rule: OntologyRule, module: OntologyModule): boolean {
  if (rule.status !== 'active' || rule.access !== 'task') return false;
  if (module.status !== 'active' || module.access !== 'task') return false;
  if (rule.standing === false) return false;
  if (rule.standing === true) return true;
  return module.id === 'mod-personal'
    && module.scope?.kind === 'personal'
    && rule.strength === 'required'
    && rule.condition === null;
}
import {
  serializeOntologyMd,
  type OntologyMdConcept,
  type OntologyMdEntity,
  type OntologyMdIssue,
  type OntologyMdLink,
  type OntologyMdMeta,
  type OntologyMdSource,
} from './model';
import { createOntologyMd, ontologyMdFile } from './store';

const migratedUsersInProcess = new Set<string>();
const SYSTEM_MODULE_SET = new Set<string>(SYSTEM_ONTOLOGY_MODULE_IDS);

export interface OntologyMdMigrationReport {
  skipped: boolean;
  migratedIds: string[];
  existingIds: string[];
}

export function resetOntologyMdMigrationCache(userId?: string): void {
  if (userId) migratedUsersInProcess.delete(userId);
  else migratedUsersInProcess.clear();
}

export function legacyModuleIdToMdId(moduleId: string): string {
  if (moduleId === 'mod-personal') return 'personal';
  const stripped = moduleId.startsWith('mod-') ? moduleId.slice(4) : '';
  if (safeId(stripped) && !isWindowsDeviceName(stripped) && stripped.length <= 120) return stripped;
  return `legacy-${createHash('sha256').update(moduleId).digest('hex').slice(0, 24)}`;
}

function recordName(records: Record<string, OntologyRecord>, id: string | undefined): string {
  if (!id) return '';
  const rec = records[id];
  if (rec && 'name' in rec && typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim();
  return id;
}

function formatDefinitionBoundary(records: Record<string, OntologyRecord>, def: OntologyDefinition): string {
  if (def.definitionKind === 'type') return '概念类型';
  const subjects = def.subjectTypes.map((id) => recordName(records, id)).filter(Boolean).join('、') || '任意对象';
  if (def.definitionKind === 'relation') {
    const objects = def.objectTypes.map((id) => recordName(records, id)).filter(Boolean).join('、') || '对象';
    return `关系：${subjects} → ${objects}`;
  }
  const typeLabel: Record<string, string> = {
    text: '文本',
    number: '数值',
    boolean: '是/否',
    date: '日期',
    entity: '对象',
  };
  return `属性（${subjects}）：${typeLabel[def.valueType] || def.valueType}`;
}

function assertionStatusLabel(assertion: OntologyAssertion): string {
  if (assertion.status === 'archived' || assertion.status === 'corrected') return '历史';
  if (assertion.validity?.until) {
    const today = new Date().toISOString().slice(0, 10);
    if (assertion.validity.until <= today) return '历史';
  }
  if (assertion.certainty === 'unknown') return '待核对';
  if (assertion.certainty === 'inferred') return '推断';
  return '当前';
}

export function convertLegacyModuleToMarkdown(
  doc: OntologyDocument,
  module: OntologyModule,
  targetId: string,
): string {
  const records = doc.records || {};
  const local = Object.values(records).filter((r) => r && r.kind !== 'module' && r.moduleId === module.id);

  // Deduplicate source registry across all migrated records in this module.
  const sourceMap = new Map<string, string>();
  const sources: OntologyMdSource[] = [];
  const registerSource = (rec: OntologyRecord): string[] => {
    const label = String(rec.source?.label || '').trim();
    if (!label) return [];
    const key = `${rec.source?.kind || ''}:${label}`;
    let tag = sourceMap.get(key);
    if (!tag) {
      tag = `S${sources.length + 1}`;
      sourceMap.set(key, tag);
      const kindPrefix = rec.source?.kind === 'candidate'
        ? '审批入账'
        : rec.source?.kind === 'user'
          ? '人工记录'
          : '历史来源';
      const dateHint = String(rec.updatedAt || rec.createdAt || '').slice(0, 10);
      sources.push({
        tag,
        label: `${kindPrefix} · ${label}${dateHint ? `（${dateHint}）` : ''}`,
      });
    }
    return [tag];
  };

  // T-box -> Concepts & Boundaries table
  const definitions = local.filter((r): r is OntologyDefinition => r.kind === 'definition' && r.status === 'active');
  const concepts: OntologyMdConcept[] = definitions.map((def) => ({
    name: def.name.trim(),
    description: (def.description || '').trim() || def.name.trim(),
    boundary: formatDefinitionBoundary(records, def),
  }));

  // A-box -> Entities + Relations + Facts
  const activeEntities = local.filter((r): r is OntologyEntity => r.kind === 'entity' && r.status === 'active');
  const activeAssertions = local.filter((r): r is OntologyAssertion => r.kind === 'assertion' && r.status === 'active');
  const entityMap = new Map<string, OntologyMdEntity>();
  const openIssues: OntologyMdIssue[] = [];

  for (const ent of activeEntities) {
    const typeName = ent.typeId ? recordName(records, ent.typeId) : '';
    const entSources = registerSource(ent);
    const aliasHint = ent.aliases?.length ? `别名：${ent.aliases.join('、')}` : '';
    const descClean = ent.description ? ent.description.trim().replace(/[。；;]+$/, '') : '';
    const summaryParts = [descClean, aliasHint].filter(Boolean);
    entityMap.set(ent.id, {
      name: ent.name.trim(),
      entityType: typeName !== ent.typeId ? typeName : '',
      summary: summaryParts.join('；'),
      relations: [],
      facts: [],
      sources: entSources,
    });
    if (ent.identityStatus === 'unresolved') {
      openIssues.push({
        text: `实体「${ent.name.trim()}」身份尚未核对确认`,
        resolved: false,
        sources: entSources,
      });
    }
  }

  for (const assertion of activeAssertions) {
    let entity = entityMap.get(assertion.subjectId);
    if (!entity) {
      const subjectName = recordName(records, assertion.subjectId);
      entity = {
        name: subjectName,
        entityType: '',
        summary: '',
        relations: [],
        facts: [],
        sources: [],
      };
      entityMap.set(assertion.subjectId, entity);
    }
    const predicate = recordName(records, assertion.definitionId) || '关联';
    const status = assertionStatusLabel(assertion);
    const srcTags = registerSource(assertion);

    if (assertion.object.kind === 'entity') {
      const targetName = recordName(records, assertion.object.id);
      entity.relations.push({
        predicate,
        target: targetName,
        targetKind: 'entity',
        status,
        sources: srcTags,
      });
    } else {
      const rawVal = assertion.object.value;
      const valText = typeof rawVal === 'boolean' ? (rawVal ? '是' : '否') : String(rawVal ?? '').trim();
      const dateSuffix = assertion.validity?.from
        ? `（自 ${assertion.validity.from}${assertion.validity.until ? ` 至 ${assertion.validity.until}` : ''}）`
        : '';
      entity.facts.push({
        key: predicate,
        value: `${valText}${dateSuffix}`.trim(),
        status,
        sources: srcTags,
      });
    }

    if (assertion.certainty === 'unknown') {
      openIssues.push({
        text: `事实「${entity.name} · ${predicate}」确定程度为未知，待核对`,
        resolved: false,
        sources: srcTags,
      });
    }
  }

  // R-box -> unified ## 规则 with optional applicability condition
  const activeRules = local.filter((r): r is OntologyRule => r.kind === 'rule' && r.status === 'active');
  const rules: Array<{ title: string; body: string; condition?: string; exception?: string; sources?: string[] }> = [];

  for (const rule of activeRules) {
    const srcTags = registerSource(rule);
    const isUnconditional = isLegacyStandingRule(rule, module);
    const explicitCond = typeof (rule as unknown as Record<string, unknown>).when === 'string'
      ? String((rule as unknown as Record<string, unknown>).when).trim()
      : '';
    const condition = explicitCond || (isUnconditional ? '' : '相关任务或话题时');
    rules.push({
      title: rule.name.trim(),
      body: (rule.requirement || rule.conversationGuidance || '').trim(),
      ...(condition ? { condition } : {}),
      ...(rule.exception?.trim() ? { exception: rule.exception.trim() } : {}),
      sources: srcTags,
    });
  }

  // Cross-module / skill references -> Frontmatter links
  const activeRefs = local.filter((r): r is OntologyReference => r.kind === 'reference' && r.status === 'active');
  const links: OntologyMdLink[] = [];
  for (const ref of activeRefs) {
    if (ref.targetModuleId === 'mod-skills' && ref.targetRecordId) {
      links.push({ target: `skill:${ref.targetRecordId}`, relation: ref.description?.trim() || '关联技能' });
    } else if (ref.targetModuleId) {
      const targetSlug = legacyModuleIdToMdId(ref.targetModuleId);
      links.push({ target: `ontology:${targetSlug}`, relation: ref.description?.trim() || '引用' });
    }
  }

  const now = new Date().toISOString();
  const meta: OntologyMdMeta = {
    id: targetId,
    title: module.name.trim() || targetId,
    description: (module.description || '').trim(),
    scope: module.scope?.kind === 'project' || module.scope?.kind === 'workspace' ? module.scope.kind : 'personal',
    ...(module.scope?.id ? { scopeId: module.scope.id } : {}),
    access: module.access === 'owner_only' ? 'owner_only' : 'task',
    status: module.status === 'active' ? 'active' : 'archived',
    version: 1,
    createdAt: module.createdAt || now,
    updatedAt: module.updatedAt || now,
    links,
  };

  return serializeOntologyMd({
    meta,
    concepts,
    entities: [...entityMap.values()],
    rules,
    openIssues,
    sources,
  });
}

export async function ensureOntologyMdMigrated(userId: string, assertCurrent?: () => void): Promise<OntologyMdMigrationReport> {
  assertCurrent?.();
  if (migratedUsersInProcess.has(userId)) {
    return { skipped: true, migratedIds: [], existingIds: [] };
  }
  const markerPath = userOntologyMdMigrationMarkerFile(userId);
  return fileEditLock(`${markerPath}.lock`).runExclusive(() => migrateOntologyMd(userId, markerPath, assertCurrent));
}

async function migrateOntologyMd(userId: string, markerPath: string, assertCurrent?: () => void): Promise<OntologyMdMigrationReport> {
  assertCurrent?.();
  if (migratedUsersInProcess.has(userId)) {
    return { skipped: true, migratedIds: [], existingIds: [] };
  }
  if (fs.existsSync(markerPath)) {
    migratedUsersInProcess.add(userId);
    return { skipped: true, migratedIds: [], existingIds: [] };
  }

  let legacyDoc: OntologyDocument | undefined;
  try {
    legacyDoc = loadCognitionStoreSync(userId).ontology;
  } catch (error) {
    log.warn('legacy cognition store unreadable during ontology-md migration; skipping migration', {
      userId: maskId(userId),
      error: logErrorRef(error as Error),
    });
    return { skipped: true, migratedIds: [], existingIds: [] };
  }

  // `loadCognitionStoreSync` catches corrupt JSON / unsupported schemaVersion, engages
  // corrupt-guard, and returns an empty store without throwing. Never treat a corrupt
  // legacy store as an empty fresh install or write the one-shot migration marker.
  const corrupt = corruptRecordFor(cognitionStorePath(userId));
  if (corrupt) {
    log.warn('legacy cognition store is corrupt; deferring ontology-md migration without writing marker', {
      userId: maskId(userId),
      reason: corrupt.reason,
    });
    return { skipped: true, migratedIds: [], existingIds: [] };
  }

  const records = legacyDoc?.records || {};
  const modules = Object.values(records).filter(
    (r): r is OntologyModule => r && r.kind === 'module' && !SYSTEM_MODULE_SET.has(r.id),
  );

  const migratedIds: string[] = [];
  const existingIds: string[] = [];

  for (const mod of modules) {
    assertCurrent?.();
    const activeChildCount = Object.values(records).filter(
      (r) => r && r.kind !== 'module' && r.moduleId === mod.id && r.status === 'active',
    ).length;
    // Keep all active modules (even if empty) and all archived modules that contain real records.
    if (mod.status !== 'active' && activeChildCount === 0) continue;

    const targetId = legacyModuleIdToMdId(mod.id);
    if (fs.existsSync(ontologyMdFile(userId, targetId))) {
      existingIds.push(targetId);
      continue;
    }

    const markdown = convertLegacyModuleToMarkdown(legacyDoc!, mod, targetId);
    await createOntologyMd(userId, {
      id: targetId,
      title: mod.name.trim() || targetId,
      description: mod.description || '',
      scope: mod.scope?.kind === 'project' || mod.scope?.kind === 'workspace' ? mod.scope.kind : 'personal',
      scopeId: mod.scope?.id,
      access: mod.access === 'owner_only' ? 'owner_only' : 'task',
      status: mod.status === 'active' ? 'active' : 'archived',
      markdown,
      actor: 'migration',
      sourceRef: `legacy-module:${mod.id}`,
      summary: '从旧版结构化本体迁移至 ONTOLOGY.md',
      assertCurrent,
    });
    migratedIds.push(targetId);
  }

  if (!migratedIds.length && !existingIds.length) {
    try {
      await writeJson(markerPath, { version: 1, migratedAt: new Date().toISOString(), migratedIds, existingIds }, () => { assertCurrent?.(); return true; });
    } catch (error) {
      assertCurrent?.();
      log.warn('ontology-md migration marker write failed for empty legacy store', {
        userId: maskId(userId),
        error: logErrorRef(error as Error),
      });
    }
    migratedUsersInProcess.add(userId);
    return { skipped: true, migratedIds, existingIds };
  }
  await writeJson(markerPath, { version: 1, migratedAt: new Date().toISOString(), migratedIds, existingIds }, () => { assertCurrent?.(); return true; });

  migratedUsersInProcess.add(userId);
  return { skipped: false, migratedIds, existingIds };
}
