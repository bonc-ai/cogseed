/** Source-grounded ontology proposals; materialization shares the cognition commit. */
import { normalizeLearningSourceOrigin, normalizeAutomaticLearningSourceContract, type LearningSourceOriginV1 } from './learning-source-origin';
import { safeId } from '../../storage';
import type { RecallCandidateRecord, RecallCaptureReceiptBinding } from './candidate-service';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { isCalendarDate, OntologyError, validateOntologyId, type OntologyTaskScopeContext } from '../cognition/ontology-primitives';
import { cognitionStorePath, loadCognitionStoreSync } from '../cognition_kernel/store';
import { corruptRecordFor } from '../../util/corrupt-guard';
import { normalizeAbilityAssetOntologyRefs, type CanonicalAbilityAssetOntologyRef } from './ontology-refs';
import { assertNotForbiddenToPersist } from '../../util/cognition-sensitivity';
import { normalizeAbilityAssetScopePolicy, type RecallAbilityAssetScopePolicy } from './scope-policy';
import { tokenize } from '../search/tokenize';
import { ONTOLOGY_RULE_SEMANTICS } from './ontology-rule-semantics';

export type OntologyKind = 'module' | 'definition' | 'entity' | 'assertion' | 'rule' | 'reference';
export type OntologyStatus = 'active' | 'paused' | 'archived' | 'corrected';
export type OntologyAccess = 'task' | 'owner_only';
export interface OntologySourceRef { kind: 'asset' | 'candidate' | 'legacy'; id: string }
export interface OntologyBase {
  id: string; kind: OntologyKind; version: number; status: OntologyStatus;
  access: OntologyAccess;
  standing?: boolean;
  certainty?: 'confirmed' | 'inferred' | 'unknown';
  domainKind?: 'theorem' | 'formula' | 'method' | 'mistake-rule' | 'concept' | 'example' | 'exercise' | 'fact';
  affiliationSpaceId?: string;
  createdAt: string | null; updatedAt: string | null;
  source: { kind: 'user' | 'candidate' | 'legacy'; label: string; recordId?: string; refs?: OntologySourceRef[] };
}
export interface OntologySummaryPoint { text: string; evidenceIds: string[] }
export interface OntologyModule extends OntologyBase {
  kind: 'module'; name: string; description: string;
  scope: { kind: 'personal' | 'project' | 'workspace'; id?: string };
  summaryPoints?: OntologySummaryPoint[];
  scopeNote?: string;
}
export interface OntologyDefinition extends OntologyBase {
  kind: 'definition'; moduleId: string; name: string; description: string;
  definitionKind: 'type' | 'relation' | 'attribute';
  subjectTypes: string[]; objectTypes: string[];
  valueType: 'entity' | 'text' | 'number' | 'boolean' | 'date';
  cardinality: 'one' | 'many'; cardinalityAnchor: 'subject' | 'object';
}
export interface OntologyEntity extends OntologyBase {
  kind: 'entity'; moduleId: string; typeId: string; name: string;
  description: string; aliases: string[]; identityStatus: 'confirmed' | 'unresolved';
}
export type OntologyValue = { kind: 'entity'; id: string }
  | { kind: 'literal'; valueType: 'text' | 'number' | 'boolean' | 'date'; value: string | number | boolean };
export interface OntologyValidity {
  from: string | null; until: string | null; precision: 'day' | 'month'; timezone: string;
}
export interface OntologyAssertion extends OntologyBase {
  kind: 'assertion'; moduleId: string; subjectId: string; definitionId: string;
  object: OntologyValue; validity: OntologyValidity; supersedesId?: string;
}
export type OntologyCondition = { kind: 'task'; field: 'purpose' | 'taskKind' | 'entityId'; equals: string }
  | { kind: 'assertion'; subjectId: string; definitionId: string; object?: OntologyValue }
  | { kind: 'all' | 'any'; conditions: OntologyCondition[] }
  | { kind: 'not'; condition: OntologyCondition };
export type OntologyEffect = { kind: 'include_recipient'; entityId: string }
  | { kind: 'required_section'; name: string }
  | { kind: 'choice'; key: string; value: string }
  | { kind: 'note' };
export interface OntologyRule extends OntologyBase {
  kind: 'rule'; moduleId: string; name: string; requirement: string;
  strength: 'required' | 'default' | 'suggestion' | 'logic';
  condition: OntologyCondition | null; effect: OntologyEffect;
  exception: string;
  applicableWhen?: string[];
  forbiddenWhen?: string[];
  conversationGuidance?: string;
}
export interface OntologyReference extends OntologyBase {
  kind: 'reference'; moduleId: string; targetModuleId: string; targetRecordId?: string;
  versionPolicy: 'current' | 'pinned'; targetVersion?: number;
  description?: string;
}
export type OntologyRecord = OntologyModule | OntologyDefinition | OntologyEntity
  | OntologyAssertion | OntologyRule | OntologyReference;
export interface OntologyRevision {
  commandId: string; revision: number; intent: string; recordedAt: string;
  before?: OntologyRecord; after: OntologyRecord;
}
export interface OntologyReceipt {
  commandId: string; requestHash: string; revision: number; recordedAt: string;
  changedIds: string[];
  userEditDecision?: unknown;
}
export interface OntologyDocument {
  schemaVersion: 1; ownerId: string; revision: number;
  records: Record<string, OntologyRecord>;
  history: OntologyRevision[];
  receipts: Record<string, OntologyReceipt>;
}
export type OntologyAction =
  | { intent: 'create'; recordId?: string; record: Record<string, unknown>; sourceLabel: string;
    sourceRefs?: Array<{ kind: 'asset' | 'candidate' | 'legacy'; id: string }> }
  | { intent: 'update'; recordId: string; expectedVersion: number; patch: Record<string, unknown>; sourceLabel: string; preserveProvenance?: boolean }
  | { intent: 'restore'; recordId: string; expectedVersion: number; sourceLabel: string }
  | { intent: 'merge'; recordId: string; expectedVersion: number; targetId: string; expectedTargetVersion: number; sourceLabel: string }
  | { intent: 'undo_command'; recordId: string; expectedVersion: number; originalCommandId: string; sourceLabel: string }
  | { intent: 'undo_merge'; recordId: string; expectedVersion: number; mergeCommandId: string; sourceLabel: string }
  | { intent: 'archive'; recordId: string; expectedVersion: number; sourceLabel: string }
  | { intent: 'delete'; recordId: string; expectedVersion: number; sourceLabel: string }
  | { intent: 'purge'; recordId: string; expectedVersion: number; sourceLabel: string }
  | { intent: 'change'; recordId: string; expectedVersion: number; effectiveFrom: string; certainty?: 'confirmed' | 'inferred' | 'unknown'; object?: OntologyValue; subjectId?: string; sourceLabel: string }
  | { intent: 'correct'; recordId: string; expectedVersion: number; certainty?: 'confirmed' | 'inferred' | 'unknown'; object?: OntologyValue; subjectId?: string; sourceLabel: string };
export interface OntologyCommand { commandId: string; expectedRevision: number; actions: OntologyAction[] }

const idSchema = z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/)
  .refine(value => !['__proto__', 'constructor', 'prototype'].includes(value));
const textSchema = (max = 4000) => z.string().max(max);
const nameSchema = z.string().trim().min(1).max(200);
const stampSchema = z.string().datetime({ offset: true });
const validitySchema = z.object({
  from: z.string().nullable(), until: z.string().nullable(),
  precision: z.enum(['day', 'month']), timezone: z.string().min(1).max(100),
}).strict().superRefine((v, ctx) => {
  const expected = v.precision === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD';
  for (const field of ['from', 'until'] as const) {
    const date = v[field];
    if (date !== null && !isCalendarDate(date, v.precision))
      ctx.addIssue({ code: 'custom', path: [field], message: `invalid validity date "${date}" for precision "${v.precision}" (expected ${expected})` });
  }
  if (v.from !== null && v.until !== null && v.from >= v.until)
    ctx.addIssue({ code: 'custom', message: 'empty or reversed validity interval' });
  try { new Intl.DateTimeFormat('en', { timeZone: v.timezone }); }
  catch { ctx.addIssue({ code: 'custom', message: 'invalid validity timezone' }); }
});
const entityValueSchema = z.object({ kind: z.literal('entity'), id: idSchema }).strict();
const literalValueSchema = z.object({
  kind: z.literal('literal'), valueType: z.enum(['text', 'number', 'boolean', 'date']),
  value: z.union([textSchema(10000), z.number().finite(), z.boolean()]),
}).strict().superRefine((v, ctx) => {
  const expected = v.valueType === 'number' ? 'number' : v.valueType === 'boolean' ? 'boolean' : 'string';
  if (typeof v.value !== expected || (v.valueType === 'date' && !isCalendarDate(String(v.value))))
    ctx.addIssue({ code: 'custom', message: 'literal type mismatch' });
});
const ontologyValueSchema = z.union([entityValueSchema, literalValueSchema]);
const conditionSchema: z.ZodTypeAny = z.lazy(() => z.union([
  z.object({ kind: z.literal('task'), field: z.enum(['purpose', 'taskKind', 'entityId']), equals: nameSchema }).strict(),
  z.object({ kind: z.literal('assertion'), subjectId: idSchema, definitionId: idSchema, object: ontologyValueSchema.optional() }).strict(),
  z.object({ kind: z.enum(['all', 'any']), conditions: z.array(conditionSchema).min(1).max(32) }).strict(),
  z.object({ kind: z.literal('not'), condition: conditionSchema }).strict(),
]));
const baseRecordFields = {
  id: idSchema, version: z.number().int().positive(), status: z.enum(['active', 'paused', 'archived', 'corrected']),
  access: z.enum(['task', 'owner_only']).default('task'),
  standing: z.boolean().optional(),
  affiliationSpaceId: idSchema.optional(),
  certainty: z.enum(['confirmed', 'inferred', 'unknown']).optional(),
  domainKind: z.enum(['theorem', 'formula', 'method', 'mistake-rule', 'concept', 'example', 'exercise', 'fact']).optional(),
  createdAt: stampSchema.nullable(), updatedAt: stampSchema.nullable(),
  source: z.object({
    kind: z.enum(['user', 'candidate', 'legacy']), label: nameSchema, recordId: idSchema.optional(),
    refs: z.array(z.object({ kind: z.enum(['asset', 'candidate', 'legacy']), id: idSchema }).strict()).max(100).optional(),
  }).strict(),
};
const summaryPointSchema = z.object({
  text: z.string().trim().min(1).max(600),
  evidenceIds: z.array(idSchema).min(1).max(30).refine(ids => new Set(ids).size === ids.length, 'duplicate evidence id'),
}).strict();
const recordSchema = z.discriminatedUnion('kind', [
  z.object({
    ...baseRecordFields, kind: z.literal('module'), name: nameSchema, description: textSchema(),
    scope: z.object({ kind: z.enum(['personal', 'project', 'workspace']), id: idSchema.optional() }).strict()
      .refine(scope => scope.kind === 'personal' ? scope.id === undefined : scope.id !== undefined),
    summaryPoints: z.array(summaryPointSchema).max(5).optional(),
    scopeNote: z.string().trim().max(300).optional(),
  }).strict(),
  z.object({
    ...baseRecordFields, kind: z.literal('definition'), moduleId: idSchema, name: nameSchema, description: textSchema(),
    definitionKind: z.enum(['type', 'relation', 'attribute']), subjectTypes: z.array(idSchema).max(32), objectTypes: z.array(idSchema).max(32),
    valueType: z.enum(['entity', 'text', 'number', 'boolean', 'date']), cardinality: z.enum(['one', 'many']),
    cardinalityAnchor: z.enum(['subject', 'object']),
  }).strict(),
  z.object({
    ...baseRecordFields, kind: z.literal('entity'), moduleId: idSchema, typeId: idSchema, name: nameSchema, description: textSchema(),
    aliases: z.array(nameSchema).max(30), identityStatus: z.enum(['confirmed', 'unresolved']),
  }).strict(),
  z.object({
    ...baseRecordFields, kind: z.literal('assertion'), moduleId: idSchema, subjectId: idSchema, definitionId: idSchema,
    object: ontologyValueSchema, validity: validitySchema, supersedesId: idSchema.optional(),
  }).strict(),
  z.object({
    ...baseRecordFields, kind: z.literal('rule'), moduleId: idSchema, name: nameSchema, requirement: textSchema(10000),
    strength: z.enum(['required', 'default', 'suggestion', 'logic']), condition: conditionSchema.nullable(),
    effect: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('include_recipient'), entityId: idSchema }).strict(),
      z.object({ kind: z.literal('required_section'), name: nameSchema }).strict(),
      z.object({ kind: z.literal('choice'), key: nameSchema, value: textSchema(1000) }).strict(),
      z.object({ kind: z.literal('note') }).strict(),
    ]),
    exception: textSchema(),
    applicableWhen: z.array(z.string().trim().min(1).max(1000)).max(32).optional(),
    forbiddenWhen: z.array(z.string().trim().min(1).max(1000)).max(32).optional(),
    conversationGuidance: textSchema(10000).optional(),
  }).strict(),
  z.object({
    ...baseRecordFields, kind: z.literal('reference'), moduleId: idSchema, targetModuleId: idSchema,
    targetRecordId: idSchema.optional(), versionPolicy: z.enum(['current', 'pinned']), targetVersion: z.number().int().positive().optional(),
    description: z.string().min(1).max(400).optional(),
  }).strict(),
]);

function boundedJson(value: unknown): void {
  let nodes = 0;
  const ancestors = new Set<object>();
  function visit(v: unknown, depth: number): void {
    if (++nodes > 2_000_000 || depth > 30) throw new OntologyError('invalid_input', 'ontology structure exceeds limit');
    if (!v || typeof v !== 'object') return;
    if (ancestors.has(v)) throw new OntologyError('invalid_input', 'cyclic ontology input');
    ancestors.add(v);
    for (const entry of Object.values(v)) visit(entry, depth + 1);
    ancestors.delete(v);
  }
  visit(value, 0);
}

function validateOntologyRecord(value: unknown): OntologyRecord {
  boundedJson(value);
  const result = recordSchema.safeParse(value);
  if (!result.success) {
    throw new OntologyError('invalid_input', 'invalid ontology record', {
      issues: result.error.issues.map(i => ({
        path: i.path.join('.'), message: i.message,
        ...(i.code === 'unrecognized_keys' ? { keys: i.keys } : {}),
      })),
    });
  }
  return result.data as OntologyRecord;
}

function emptyOntologyDocument(ownerId: string): OntologyDocument {
  validateOntologyId(ownerId);
  return { schemaVersion: 1, ownerId, revision: 0, records: {}, history: [], receipts: {} };
}

export function readOntologyFormationDocument(userId: string): OntologyDocument {
  const doc = loadCognitionStoreSync(userId);
  if (corruptRecordFor(cognitionStorePath(userId))) {
    throw new OntologyError('store_corrupt', 'cognition store unreadable; ontology read refused');
  }
  if (!doc.ontology) return emptyOntologyDocument(userId);
  const raw = doc.ontology as unknown as Partial<OntologyDocument>;
  if (raw.ownerId !== userId) throw new OntologyError('store_corrupt', 'ontology owner mismatch');
  return {
    schemaVersion: 1,
    ownerId: raw.ownerId,
    revision: typeof raw.revision === 'number' ? raw.revision : 0,
    records: (raw.records && typeof raw.records === 'object' ? raw.records : {}) as Record<string, OntologyRecord>,
    history: Array.isArray(raw.history) ? raw.history : [],
    receipts: (raw.receipts && typeof raw.receipts === 'object' ? raw.receipts : {}) as OntologyDocument['receipts'],
  };
}

const cmdKeySchema = z.string().refine(value => { try { validateOntologyId(value); return true; } catch { return false; } });
const cmdSourceLabelSchema = z.string().trim().min(1).max(200);
const cmdTargetFields = { recordId: cmdKeySchema, expectedVersion: z.number().int().positive(), sourceLabel: cmdSourceLabelSchema };
const commandSchema = z.object({
  commandId: cmdKeySchema, expectedRevision: z.number().int().nonnegative(),
  actions: z.array(z.discriminatedUnion('intent', [
    z.object({
      intent: z.literal('create'), recordId: cmdKeySchema.optional(), record: z.record(z.unknown()), sourceLabel: cmdSourceLabelSchema,
      sourceRefs: z.array(z.object({ kind: z.enum(['asset', 'candidate', 'legacy']), id: cmdKeySchema }).strict()).max(100).optional(),
    }).strict(),
    z.object({ intent: z.literal('update'), ...cmdTargetFields, patch: z.record(z.unknown()), preserveProvenance: z.boolean().optional() }).strict(),
    z.object({ intent: z.literal('archive'), ...cmdTargetFields }).strict(),
    z.object({ intent: z.literal('delete'), ...cmdTargetFields }).strict(),
    z.object({ intent: z.literal('purge'), ...cmdTargetFields }).strict(),
    z.object({ intent: z.literal('restore'), ...cmdTargetFields }).strict(),
    z.object({ intent: z.literal('merge'), ...cmdTargetFields, targetId: cmdKeySchema, expectedTargetVersion: z.number().int().positive() }).strict(),
    z.object({ intent: z.literal('undo_command'), ...cmdTargetFields, originalCommandId: cmdKeySchema }).strict(),
    z.object({ intent: z.literal('undo_merge'), ...cmdTargetFields, mergeCommandId: cmdKeySchema }).strict(),
    z.object({ intent: z.literal('change'), ...cmdTargetFields, effectiveFrom: z.string(), certainty: z.enum(['confirmed', 'inferred', 'unknown']).optional(), object: ontologyValueSchema.optional(), subjectId: cmdKeySchema.optional() }).strict(),
    z.object({ intent: z.literal('correct'), ...cmdTargetFields, certainty: z.enum(['confirmed', 'inferred', 'unknown']).optional(), object: ontologyValueSchema.optional(), subjectId: cmdKeySchema.optional() }).strict(),
  ])).min(1).max(50),
}).strict();

function validateOntologyCommand(raw: unknown): OntologyCommand {
  boundedJson(raw);
  let serialized: string;
  try { serialized = JSON.stringify(raw); } catch { throw new OntologyError('invalid_input', 'ontology command must be JSON'); }
  if (!serialized || Buffer.byteLength(serialized, 'utf8') > 1024 * 1024) throw new OntologyError('invalid_input', 'ontology command too large');
  const parsed = commandSchema.safeParse(raw);
  if (!parsed.success) {
    throw new OntologyError(
      'invalid_input',
      'invalid ontology command: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ' ' + issue.message).join('; '),
      { issues: parsed.error.issues.slice(0, 8).map(issue => ({ path: issue.path, message: issue.message, ...(issue.code === 'unrecognized_keys' ? { keys: issue.keys } : {}) })) },
    );
  }
  if (parsed.data.actions.length !== 1 && parsed.data.actions.some(a => a.intent === 'merge' || a.intent === 'undo_merge' || a.intent === 'undo_command'))
    throw new OntologyError('invalid_input', 'identity merge must be reviewed as one standalone operation');
  if (parsed.data.actions.some(a => (a.intent === 'change' || a.intent === 'correct') && !a.object && !a.subjectId))
    throw new OntologyError('invalid_input', 'fact change requires a new subject or object');
  return parsed.data as OntologyCommand;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
    .filter(k => (value as Record<string, unknown>)[k] !== undefined)
    .map(k => JSON.stringify(k) + ':' + canonicalJson((value as Record<string, unknown>)[k])).join(',') + '}';
  return JSON.stringify(value);
}
function sameValue(a: unknown, b: unknown): boolean { return canonicalJson(a) === canonicalJson(b); }
const intervalStart = (value: string | null) => value === null ? '' : value.length === 7 ? value + '-01' : value;
const intervalEnd = (value: string | null) => value === null ? '9999-12-31' : value.length === 7 ? value + '-01' : value;
function intervalsOverlap(a: { validity: { from: string | null; until: string | null } }, b: { validity: { from: string | null; until: string | null } }): boolean {
  return intervalStart(a.validity.from) < intervalEnd(b.validity.until)
    && intervalStart(b.validity.from) < intervalEnd(a.validity.until);
}

function moduleCanUse(doc: OntologyDocument, moduleId: string, record: OntologyRecord): boolean {
  if (record.kind === 'module') return moduleId === record.id;
  if (record.moduleId === moduleId) return true;
  const sourceModule = doc.records[record.moduleId];
  const current = doc.records[record.id];
  if (record.access !== 'task' || current?.status !== 'active' || current.access !== 'task'
    || sourceModule?.kind !== 'module' || sourceModule.status !== 'active' || sourceModule.access !== 'task') return false;
  return Object.values(doc.records).some(ref => ref.kind === 'reference' && ref.moduleId === moduleId
    && ref.targetModuleId === record.moduleId && ref.status === 'active' && ref.access === 'task'
    && (!ref.targetRecordId || ref.targetRecordId === record.id)
    && (ref.versionPolicy === 'current' || (ref.targetRecordId
      ? ref.targetVersion === record.version || doc.history.some(entry => entry.after.id === record.id && entry.after.version === ref.targetVersion)
      : ref.targetVersion === doc.records[record.moduleId]?.version
        || doc.history.some(entry => entry.after.id === record.moduleId && entry.after.version === ref.targetVersion))));
}

function ontologyModuleVisibleToTask(module: OntologyModule, context?: OntologyTaskScopeContext): boolean {
  if (module.access !== 'task') return false;
  if (module.scope.kind === 'personal') return true;
  if (module.scope.kind === 'project') return Boolean(module.scope.id && module.scope.id === context?.projectId);
  if (module.scope.kind === 'workspace') return Boolean(module.scope.id && module.scope.id === context?.workspaceId);
  return false;
}

function scopeViolations(doc: OntologyDocument, records: OntologyRecord[], input?: RecallAbilityAssetScopePolicy, sourceOrigin?: LearningSourceOriginV1): string[] {
  const policy = normalizeAbilityAssetScopePolicy(input);
  if (!policy) return [];
  let origin: LearningSourceOriginV1 | undefined;
  try { origin = normalizeLearningSourceOrigin(sourceOrigin); } catch { /* malformed supplied origin remains blocked */ }
  return records.filter(record => {
    const module = record.kind === 'module' ? record : doc.records[record.moduleId];
    if (record.status !== 'active' || module?.status !== 'active') return false;
    if (record.access === 'owner_only' || module?.access === 'owner_only') return false;
    if (!module || module.kind !== 'module') return true;
    if (Object.keys(policy).some(key => !['projectIds', 'workspaceIds', 'agentIds'].includes(key))) return true;
    if (policy.agentIds !== undefined) {
      // A field on a model proposal cannot grant access. Only a permanent
      // candidate source can carry the restriction to live admission checks.
      const candidateBound = record.source.kind === 'candidate' && Boolean(record.source.recordId)
        || record.source.refs?.some(ref => ref.kind === 'candidate' && Boolean(ref.id));
      if (!candidateBound || !policy.agentIds.length) return true;
      if (sourceOrigin !== undefined) {
        if (!origin || !isDeepStrictEqual(policy.agentIds, [origin.assistantId])
          || !isDeepStrictEqual(policy.workspaceIds, origin.workspaceId === null ? undefined : [origin.workspaceId])
          || !isDeepStrictEqual(policy.projectIds, origin.projectId === undefined ? undefined : [origin.projectId])) return true;
        if (module.scope.kind === 'personal') return origin.workspaceId !== null || origin.projectId !== undefined;
        if (module.scope.kind === 'workspace') return origin.workspaceId === null || module.scope.id !== origin.workspaceId;
        if (module.scope.kind === 'project') return origin.projectId === undefined || module.scope.id !== origin.projectId;
        return true;
      }
      if (!policy.workspaceIds?.length) return true;
    }
    if (policy.projectIds !== undefined && (module.scope.kind !== 'project' || !policy.projectIds.includes(module.scope.id!))) return true;
    if (policy.workspaceIds !== undefined && (module.scope.kind !== 'workspace' || !policy.workspaceIds.includes(module.scope.id!))) return true;
    return false;
  }).map(record => `ontology_scope_exceeds_cognition:${record.id}`);
}

function applyFormationPreviewCommand(
  current: OntologyDocument,
  input: unknown,
  recordedAt: string,
  sourceOverride: { kind: 'candidate' | 'legacy'; recordId: string; label: string },
): { document: OntologyDocument } {
  const command = validateOntologyCommand(input);
  if (command.expectedRevision !== current.revision) {
    throw new OntologyError('baseline_changed', 'ontology changed since it was loaded', { expected: command.expectedRevision, actual: current.revision });
  }
  const doc: OntologyDocument = structuredClone(current);
  const changed = new Set<string>();
  const requireRecord = (id: string, kind?: OntologyRecord['kind']): OntologyRecord => {
    const record = doc.records[id];
    if (!record || (kind && record.kind !== kind)) throw new OntologyError('not_found', 'ontology record unavailable', { recordId: id });
    return record;
  };
  const save = (value: unknown, intent: string, before?: OntologyRecord): OntologyRecord => {
    const record = validateOntologyRecord(value);
    doc.records[record.id] = record;
    doc.history.push({ commandId: command.commandId, revision: current.revision + 1, intent, recordedAt, ...(before ? { before } : {}), after: structuredClone(record) });
    changed.add(record.id);
    return record;
  };
  const newId = (index: string) => 'ont-' + createHash('sha256').update(current.ownerId + ':' + command.commandId + ':' + index).digest('hex').slice(0, 24);
  const resolveUsable = (moduleId: string, id: string, kind: OntologyRecord['kind'], access: OntologyAccess = 'task'): OntologyRecord => {
    const record = requireRecord(id, kind);
    const home = record.kind === 'module' ? record : requireRecord(record.moduleId, 'module');
    if (record.status !== 'active' || home.status !== 'active' || (access === 'task' && (record.access !== 'task' || home.access !== 'task'))
      || !moduleCanUse(doc, moduleId, record)) {
      throw new OntologyError('not_authorized', 'ontology record is not available in this module', { recordId: id });
    }
    return record;
  };
  const usableField = (record: Exclude<OntologyRecord, { kind: 'module' }>, field: string, id: string, kind: OntologyRecord['kind']): OntologyRecord => {
    try { return resolveUsable(record.moduleId, id, kind, record.access); }
    catch (error) {
      if (error instanceof OntologyError && (error.code === 'not_found' || error.code === 'not_authorized')) {
        throw new OntologyError(error.code, error.message, { issues: [{ path: `${record.id}.${field}`, message: `${field} references unusable "${kind}" record "${id}"` }], recordId: id });
      }
      throw error;
    }
  };
  const assertCondition = (moduleId: string, condition: OntologyCondition | null, access: OntologyAccess): void => {
    if (!condition) return;
    if (condition.kind === 'all' || condition.kind === 'any') { condition.conditions.forEach(c => assertCondition(moduleId, c, access)); return; }
    if (condition.kind === 'not') { assertCondition(moduleId, condition.condition, access); return; }
    if (condition.kind !== 'assertion') return;
    const def = resolveUsable(moduleId, condition.definitionId, 'definition', access) as OntologyDefinition;
    if (def.definitionKind === 'type') throw new OntologyError('invalid_rule', 'rule condition must use a relation or attribute');
    const subj = resolveUsable(moduleId, condition.subjectId, 'entity', access);
    if (subj.kind !== 'entity' || subj.identityStatus !== 'confirmed') throw new OntologyError('ambiguous_identity', 'rule subject identity is unresolved');
    if (def.subjectTypes.length && !def.subjectTypes.includes(subj.typeId)) throw new OntologyError('invalid_rule', 'rule subject type mismatch');
    if (!condition.object) return;
    if (condition.object.kind === 'entity') {
      if (def.valueType !== 'entity') throw new OntologyError('invalid_rule', 'rule object type mismatch');
      const obj = resolveUsable(moduleId, condition.object.id, 'entity', access);
      if (obj.kind !== 'entity' || obj.identityStatus !== 'confirmed' || (def.objectTypes.length && !def.objectTypes.includes(obj.typeId))) {
        throw new OntologyError('invalid_rule', 'rule object identity or type mismatch');
      }
    } else if (def.valueType !== condition.object.valueType) {
      throw new OntologyError('invalid_rule', 'rule literal type mismatch');
    }
  };
  const assertRecord = (record: OntologyRecord): void => {
    if (record.kind === 'module') return;
    const parentModule = requireRecord(record.moduleId, 'module');
    if (parentModule.status !== 'active' || (record.access === 'task' && parentModule.access !== 'task'))
      throw new OntologyError('not_authorized', 'ontology module is not active');
    if (record.kind === 'definition') {
      for (const [field, typeIds] of [['subjectTypes', record.subjectTypes], ['objectTypes', record.objectTypes]] as const) {
        typeIds.forEach((typeId, idx) => {
          const type = usableField(record, `${field}.${idx}`, typeId, 'definition') as OntologyDefinition;
          if (type.definitionKind !== 'type') throw new OntologyError('invalid_type', 'endpoint must reference a type definition', { issues: [{ path: `${record.id}.${field}.${idx}`, message: `endpoint "${typeId}" is not a type definition` }] });
        });
      }
      if (record.definitionKind === 'relation' && record.valueType !== 'entity') throw new OntologyError('invalid_type', 'relation must reference an entity');
      if (record.valueType !== 'entity' && record.cardinalityAnchor === 'object') throw new OntologyError('invalid_type', 'literal cardinality must be anchored at subject');
    } else if (record.kind === 'entity') {
      const type = usableField(record, 'typeId', record.typeId, 'definition') as OntologyDefinition;
      if (type.definitionKind !== 'type') throw new OntologyError('invalid_type', 'entity must reference a type', { issues: [{ path: `${record.id}.typeId`, message: `typeId "${record.typeId}" is not a type definition` }] });
    } else if (record.kind === 'assertion') {
      const def = usableField(record, 'definitionId', record.definitionId, 'definition') as OntologyDefinition;
      if (def.definitionKind === 'type') throw new OntologyError('invalid_type', 'type is not a fact predicate');
      const subj = usableField(record, 'subjectId', record.subjectId, 'entity');
      if (subj.kind !== 'entity' || (subj.identityStatus !== 'confirmed' && (!record.certainty || record.certainty === 'confirmed')))
        throw new OntologyError('ambiguous_identity', 'assertion subject identity is unresolved');
      if (def.subjectTypes.length && !def.subjectTypes.includes(subj.typeId)) throw new OntologyError('invalid_type', 'assertion subject type mismatch');
      if (record.object.kind === 'entity') {
        if (def.valueType !== 'entity') throw new OntologyError('invalid_type', 'predicate expects a literal');
        const obj = usableField(record, 'object.id', record.object.id, 'entity');
        if (obj.kind !== 'entity' || (obj.identityStatus !== 'confirmed' && (!record.certainty || record.certainty === 'confirmed')))
          throw new OntologyError('ambiguous_identity', 'assertion object identity is unresolved');
        if (def.objectTypes.length && !def.objectTypes.includes(obj.typeId)) throw new OntologyError('invalid_type', 'assertion object type mismatch');
      } else if (def.valueType !== record.object.valueType) {
        throw new OntologyError('invalid_type', 'assertion literal type mismatch');
      }
      const conflicts = Object.values(doc.records).filter((other): other is OntologyAssertion => {
        if (other.kind !== 'assertion' || other.id === record.id || other.status !== 'active'
          || other.definitionId !== record.definitionId || other.moduleId !== record.moduleId) return false;
        const slot = def.cardinalityAnchor === 'subject' ? other.subjectId === record.subjectId : sameValue(other.object, record.object);
        const different = def.cardinalityAnchor === 'subject' ? !sameValue(other.object, record.object) : other.subjectId !== record.subjectId;
        return def.cardinality === 'one' && slot && different && intervalsOverlap(record, other);
      });
      if (conflicts.length) throw new OntologyError('conflicting_facts', 'single-valued relationship has overlapping facts', { recordIds: conflicts.map(r => r.id) });
    } else if (record.kind === 'reference') {
      const targetModule = requireRecord(record.targetModuleId, 'module');
      if (targetModule.status !== 'active' || record.moduleId === record.targetModuleId || (record.access === 'task' && targetModule.access !== 'task'))
        throw new OntologyError('invalid_reference', 'reference target unavailable');
      const target = record.targetRecordId ? requireRecord(record.targetRecordId) : targetModule;
      if ((target.kind === 'module' ? target.id : target.moduleId) !== record.targetModuleId) throw new OntologyError('invalid_reference', 'reference target module mismatch');
      if (record.versionPolicy === 'pinned' && !record.targetRecordId) throw new OntologyError('invalid_reference', 'pin a specific record version, not a changing module as a whole');
      if (record.versionPolicy === 'pinned' && record.targetVersion !== target.version) throw new OntologyError('baseline_changed', 'reference version does not match target');
      if (record.versionPolicy === 'current' && record.targetVersion !== undefined) throw new OntologyError('invalid_reference', 'current reference cannot specify a pinned version');
    } else if (record.kind === 'rule') {
      assertCondition(record.moduleId, record.condition, record.access);
      if (record.effect.kind === 'include_recipient') resolveUsable(record.moduleId, record.effect.entityId, 'entity', record.access);
    }
  };
  command.actions.forEach((action, index) => {
    const source = { kind: sourceOverride.kind, recordId: sourceOverride.recordId, label: sourceOverride.label.trim() };
    if (action.intent === 'create') {
      const id = action.recordId || newId(String(index));
      if (doc.records[id]) throw new OntologyError('already_exists', 'ontology id is already in use');
      if (['id', 'version', 'status', 'createdAt', 'updatedAt', 'source', 'affiliationSpaceId'].some(k => Object.hasOwn(action.record, k)))
        throw new OntologyError('invalid_input', 'record metadata is assigned by the service');
      save({ ...action.record, id, version: 1, access: action.record.access ?? 'task', status: 'active', source, createdAt: recordedAt, updatedAt: recordedAt }, action.intent);
      return;
    }
    const before = structuredClone(requireRecord(action.recordId));
    if (before.version !== action.expectedVersion) throw new OntologyError('baseline_changed', 'record version changed', { recordId: before.id });
    if (action.intent === 'update') {
      if (before.kind === 'assertion' && Object.keys(action.patch).some(k => k !== 'access' && k !== 'standing'))
        throw new OntologyError('invalid_intent', 'facts require change or correction, not overwrite');
      if (['id', 'kind', 'moduleId', 'version', 'createdAt', 'updatedAt', 'source', 'affiliationSpaceId'].some(k => Object.hasOwn(action.patch, k)))
        throw new OntologyError('invalid_input', 'record identity cannot be patched');
      if (action.patch.status === 'corrected') throw new OntologyError('invalid_intent', 'corrected status requires a correction command');
      if (before.kind === 'module' && action.patch.status === 'paused')
        throw new OntologyError('invalid_intent', 'module-level pause is retired; archive individual records instead');
      save({ ...before, ...action.patch, source: { ...source, ...(before.source.refs ? { refs: before.source.refs } : {}) }, version: before.version + 1, updatedAt: recordedAt }, action.intent, before);
    } else if (action.intent === 'restore') {
      if (before.status !== 'archived') throw new OntologyError('invalid_intent', 'only archived records can be restored; corrections retain their history');
      save({ ...before, status: 'active', source, version: before.version + 1, updatedAt: recordedAt }, action.intent, before);
    } else if (action.intent === 'archive' || action.intent === 'delete') {
      save({ ...before, status: 'archived', source, version: before.version + 1, updatedAt: recordedAt }, action.intent, before);
    } else if (action.intent === 'change' || action.intent === 'correct') {
      if (before.kind !== 'assertion' || before.status !== 'active') throw new OntologyError('invalid_intent', 'only active facts can change or be corrected');
      const succId = newId(String(index) + '-successor');
      if (doc.records[succId]) throw new OntologyError('already_exists', 'successor id is already in use');
      if (action.intent === 'change') {
        if (!isCalendarDate(action.effectiveFrom, before.validity.precision)
          || (before.validity.from !== null && action.effectiveFrom <= before.validity.from)
          || (before.validity.until !== null && action.effectiveFrom >= before.validity.until)) {
          throw new OntologyError('invalid_time', 'change date must be inside the known fact interval');
        }
        save({ ...before, validity: { ...before.validity, until: action.effectiveFrom }, version: before.version + 1, updatedAt: recordedAt }, 'close_validity', before);
      } else {
        save({ ...before, status: 'corrected', version: before.version + 1, updatedAt: recordedAt }, 'mark_corrected', before);
      }
      save({
        ...before, id: succId, version: 1, object: action.object ?? before.object, subjectId: action.subjectId ?? before.subjectId,
        source, status: 'active', validity: { ...before.validity, ...(action.intent === 'change' ? { from: action.effectiveFrom } : {}) },
        ...(action.certainty ? { certainty: action.certainty } : {}), supersedesId: before.id, createdAt: recordedAt, updatedAt: recordedAt,
      }, action.intent, undefined);
    } else {
      throw new OntologyError('invalid_intent', 'unsupported preview command intent');
    }
  });
  for (const id of changed) {
    const record = doc.records[id];
    if (record.status === 'active') assertRecord(record);
  }
  doc.revision++;
  return { document: doc };
}

export interface OntologyBlockedDetail { code: string; message?: string; issues?: Array<{ path: string; message: string }> }
export interface OntologyFormationPlan {
  schemaVersion: 1; ownerId?: string; candidateId: string; baselineRevision: number; commandId: string;
  actions: OntologyAction[]; refs: CanonicalAbilityAssetOntologyRef[];
  requiresTReview: boolean; blockedReasons: string[]; reason: string; evidence: string[];
  blockedDetails?: OntologyBlockedDetail[];
  previewChanges: Array<{ intent: string; recordId: string; box: 'T' | 'R' | 'A'; before?: OntologyRecord; after: OntologyRecord }>;
  effectiveFrom?: string;
}
const proposalSchema = z.object({ actions: z.array(z.unknown()).max(50).default([]), refs: z.array(z.unknown()).max(100).default([]),
  reason: z.string().trim().min(1).max(2000), evidence: z.array(z.string().min(1).max(160)).min(1).max(100),
  identityEvidence: z.array(z.object({ recordId: z.string(), reason: z.string().trim().min(5).max(2000),
    evidence: z.array(z.string().min(1).max(160)).min(1).max(100) }).strict()).max(50).default([]),
}).strict();
const box = (record: OntologyRecord): 'T' | 'R' | 'A' => ['module', 'definition', 'reference'].includes(record.kind) ? 'T' : record.kind === 'rule' ? 'R' : 'A';
function assertSafeFormationPersistence(value: unknown): void {
  boundedJson(value);
  const pending = [value], strings: string[] = [];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string') strings.push(item);
    else if (Array.isArray(item)) pending.push(...item);
    else if (item && typeof item === 'object') pending.push(...Object.values(item));
  }
  // Original strings detect whitespace-separated credentials; JSON also checks credential field assignments.
  assertNotForbiddenToPersist([...strings, JSON.stringify(value)]);
}
const referenceKeys = new Set(['moduleId', 'typeId', 'subjectId', 'definitionId', 'targetModuleId', 'targetRecordId', 'recordId', 'targetId', 'subjectTypes', 'objectTypes']);
function reuseStructures(doc: OntologyDocument, actions: OntologyAction[], refs: CanonicalAbilityAssetOntologyRef[], recordedAt: string): OntologyAction[] {
  const redirects = new Map<string, string>();
  function rewrite(value: unknown, key = ''): unknown {
    if (typeof value === 'string') return referenceKeys.has(key) ? redirects.get(value) ?? value : value;
    if (Array.isArray(value)) return value.map(child => rewrite(child, key));
    if (!value || typeof value !== 'object') return value;
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.entries(object).map(([field, child]) => [field,
      field === 'id' && object.kind === 'entity' && typeof child === 'string' ? redirects.get(child) ?? child
        : field === 'equals' && object.kind === 'task' && object.field === 'entityId' && typeof child === 'string' ? redirects.get(child) ?? child : rewrite(child, field)]));
  }
  const comparable = (record: OntologyRecord) => JSON.stringify(Object.fromEntries(Object.entries(record)
    .filter(([key]) => !['id', 'version', 'status', 'source', 'affiliationSpaceId', 'createdAt', 'updatedAt'].includes(key)).sort(([a], [b]) => a.localeCompare(b))));
  // Reuse only fully identical structural contracts; names alone never establish identity.
  for (let pass = 0; pass < 3; pass++) for (const action of actions) {
    if (action.intent !== 'create' || !action.recordId || redirects.has(action.recordId)
      || !['module', 'definition', 'reference'].includes(String(action.record.kind))) continue;
    const normalized = validateOntologyRecord({ ...(rewrite(action.record) as Record<string, unknown>), id: action.recordId, version: 1,
      status: 'active', access: action.record.access ?? 'task', source: { kind: 'candidate', label: action.sourceLabel }, createdAt: recordedAt, updatedAt: recordedAt });
    const match = Object.values(doc.records).find(record => record.status === 'active' && record.kind === normalized.kind && comparable(record) === comparable(normalized));
    if (match) redirects.set(action.recordId, match.id);
  }
  for (let index = 0; index < refs.length; index++) refs[index] = rewrite(refs[index]) as CanonicalAbilityAssetOntologyRef;
  // groupId is a compatibility alias, not a second identity.
  refs.forEach(ref => { ref.groupId = ref.moduleId; });
  return actions.filter(action => action.intent !== 'create' || !redirects.has(action.recordId!)).map(action => rewrite(action) as OntologyAction);
}
function commandId(candidateId: string, value: unknown): string {
  return 'formation-' + createHash('sha256').update(JSON.stringify([candidateId, value])).digest('hex').slice(0, 32);
}
/** A model sometimes states a dated fact update as a parallel open assertion
 * instead of superseding the standing one. When that create trips the command
 * layer's single-valued conflict against exactly one active fact, the host
 * rewrites it into a dated change on that fact; ambiguous, undated, bounded or
 * otherwise non-equivalent proposals stay blocked for explicit review. */
function supersedeConflictingAssertionCreates(doc: OntologyDocument, actions: OntologyAction[], refs: CanonicalAbilityAssetOntologyRef[]): OntologyAction[] {
  const redirects = new Map<string, string>();
  const claimed = new Set<string>();
  const reserved = new Set<string>();
  for (const action of actions) if (action.intent !== 'create') reserved.add(action.recordId);
  const rewritten: OntologyAction[] = [];
  for (const action of actions) {
    if (action.intent !== 'create' || !action.recordId || String(action.record.kind) !== 'assertion') { rewritten.push(action); continue; }
    const record = action.record as Record<string, unknown>;
    const validity = (record.validity ?? {}) as Record<string, unknown>;
    const from = validity.from, until = validity.until;
    const { definitionId, moduleId, subjectId, object } = record;
    if (typeof from !== 'string' || !from || (until !== null && typeof until !== 'string')
      || typeof definitionId !== 'string' || typeof moduleId !== 'string' || typeof subjectId !== 'string'
      || !object || typeof object !== 'object') { rewritten.push(action); continue; }
    const definition = doc.records[definitionId];
    if (!definition || definition.kind !== 'definition' || definition.status !== 'active' || definition.moduleId !== moduleId
      || definition.definitionKind === 'type' || definition.cardinality !== 'one') { rewritten.push(action); continue; }
    const anchorSubject = definition.cardinalityAnchor !== 'object';
    const conflicts = Object.values(doc.records).filter((other): other is OntologyAssertion => {
      if (other.kind !== 'assertion' || other.status !== 'active' || other.id === action.recordId) return false;
      if (other.moduleId !== moduleId || other.definitionId !== definitionId) return false;
      const slot = anchorSubject ? other.subjectId === subjectId : sameValue(other.object, object);
      const different = anchorSubject ? !sameValue(other.object, object) : other.subjectId !== subjectId;
      return slot && different && intervalsOverlap({ validity: { from, until: until as string | null } }, other);
    });
    if (conflicts.length !== 1 || claimed.has(conflicts[0].id)) { rewritten.push(action); continue; }
    const existing = conflicts[0];
    // The successor inherits the existing interval end, precision, timezone and
    // access, so a rewrite is only faithful when the proposal already agrees on
    // all of them. A plan that already targets the fact keeps its own actions.
    if (until !== existing.validity.until
      || validity.precision !== existing.validity.precision
      || validity.timezone !== existing.validity.timezone
      || (record.access ?? 'task') !== existing.access
      || reserved.has(existing.id)
      // Mirror the change validation so the rewrite never degrades into another blocked reason.
      || !isCalendarDate(from, existing.validity.precision)
      || (existing.validity.from !== null && from <= existing.validity.from)
      || (existing.validity.until !== null && from >= existing.validity.until)) { rewritten.push(action); continue; }
    claimed.add(existing.id);
    redirects.set(action.recordId, existing.id);
    const certainty = record.certainty;
    rewritten.push({ intent: 'change', recordId: existing.id, expectedVersion: existing.version, effectiveFrom: from,
      object: object as OntologyValue, subjectId,
      ...(certainty === 'confirmed' || certainty === 'inferred' || certainty === 'unknown' ? { certainty } : {}),
      sourceLabel: action.sourceLabel });
  }
  if (!redirects.size) return rewritten;
  const rewrite = (value: unknown, key = ''): unknown => {
    if (typeof value === 'string') return referenceKeys.has(key) ? redirects.get(value) ?? value : value;
    if (Array.isArray(value)) return value.map(child => rewrite(child, key));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([field, child]) => [field, rewrite(child, field)]));
  };
  for (let index = 0; index < refs.length; index++) {
    if (refs[index].versionPolicy === 'current') refs[index] = rewrite(refs[index]) as CanonicalAbilityAssetOntologyRef;
    refs[index].groupId = refs[index].moduleId;
  }
  const seen = new Set<string>();
  for (let index = refs.length - 1; index >= 0; index--) {
    const key = JSON.stringify([refs[index].moduleId, refs[index].recordId, refs[index].versionPolicy, refs[index].targetVersion, refs[index].sharedBody]);
    if (seen.has(key)) refs.splice(index, 1); else seen.add(key);
  }
  return rewritten.map(action => rewrite(action) as OntologyAction);
}
function formationCommandId(candidateId: string, baselineRevision: number, actions: OntologyAction[]): string {
  // Dependency refs can point at generated successor ids; they cannot participate in their own id seed.
  return commandId(candidateId, [baselineRevision, actions]);
}
function successorId(ownerId: string, command: string, index: number): string {
  return 'ont-' + createHash('sha256').update(`${ownerId}:${command}:${index}-successor`).digest('hex').slice(0, 24);
}
export function bindOntologyFormationPlan(candidateId: string, plan: OntologyFormationPlan): OntologyFormationPlan {
  validateOntologyId(candidateId);
  const next = structuredClone(plan);
  next.candidateId = candidateId; next.commandId = formationCommandId(candidateId, plan.baselineRevision, plan.actions);
  const redirects = new Map<string, string>();
  if (plan.ownerId) plan.actions.forEach((action, index) => {
    if (action.intent === 'change' || action.intent === 'correct') redirects.set(successorId(plan.ownerId!, plan.commandId, index), successorId(plan.ownerId!, next.commandId, index));
  });
  next.refs.forEach(ref => { ref.recordId = redirects.get(ref.recordId) ?? ref.recordId; });
  next.previewChanges.forEach(row => {
    row.after.id = redirects.get(row.after.id) ?? row.after.id; row.recordId = row.after.id;
    if (row.after.source.kind === 'candidate' && row.after.source.recordId === plan.candidateId) row.after.source.recordId = candidateId;
  });
  return next;
}
function normalizeActionEnvelope(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const action = structuredClone(raw) as Record<string, unknown>;
  if (['change', 'correct'].includes(String(action.intent)) && action.patch && typeof action.patch === 'object' && !Array.isArray(action.patch)) {
    const patch = action.patch as Record<string, unknown>, keys = Object.keys(patch);
    if (keys.length && keys.every(key => ['object', 'subjectId', 'certainty'].includes(key) && !Object.hasOwn(action, key))) {
      Object.assign(action, patch); delete action.patch;
    }
  }
  if (action.intent !== 'create' || !action.record || typeof action.record !== 'object' || Array.isArray(action.record)) return action;
  const record = action.record as Record<string, unknown>;
  if (record.kind !== undefined) return action;
  const shapes: Array<[string, string[]]> = [['assertion', ['moduleId', 'subjectId', 'definitionId', 'object', 'validity']],
    ['rule', ['moduleId', 'name', 'requirement', 'strength', 'condition', 'effect', 'exception']]];
  const matched = shapes.filter(([, fields]) => fields.every(key => Object.hasOwn(record, key)));
  // A missing syntactic discriminator is recoverable only from one complete, unambiguous shape.
  if (matched.length === 1) record.kind = matched[0][0];
  return action;
}

/** A dated assertion create can become a change during preview. Both change
 * and correct are assertion-only operations and cannot add a second rule. */
function singleTurnRuleCreate(actions: OntologyAction[]): Record<string, unknown> | undefined {
  let rule: Record<string, unknown> | undefined;
  for (const action of actions) {
    if (action.intent === 'change' || action.intent === 'correct') continue;
    if (action.intent !== 'create') return undefined;
    if (action.record.kind !== 'rule') continue;
    if (rule) return undefined;
    rule = action.record;
  }
  return rule;
}

/** Turn-only extraction syntax, resolved before checkpointing or source assessment.
 * This copies no old rule and creates no sharedBody link. Ordinary literal
 * requirements still go through the existing ontology command validator. */
export function resolveTurnRuleBody(doc: OntologyDocument, changes: Pick<z.infer<typeof proposalSchema>, 'actions' | 'refs'>,
  judgment: string): boolean {
  const selected = changes.actions.filter(action => {
    const row = action as { record?: object; patch?: object } | null;
    return [row?.record, row?.patch].some(fields => fields && Object.hasOwn(fields, 'requirementSource'));
  });
  if (!selected.length) return true;
  if (selected.length !== 1 || changes.refs?.length || !judgment.trim()) return false;
  const parsed = commandSchema.safeParse({ commandId: 'proposal', expectedRevision: doc.revision, actions: changes.actions });
  if (!parsed.success) return false;
  const actions = parsed.data.actions as OntologyAction[];
  const record = singleTurnRuleCreate(actions);
  if (!record || new Set(actions.map(action => action.recordId)).size !== actions.length) return false;
  for (const action of actions) {
    if (!action.recordId) return false;
    const prior = doc.records[action.recordId];
    if (action.intent === 'change' || action.intent === 'correct') {
      if (prior?.kind !== 'assertion' || prior.status !== 'active' || prior.version !== action.expectedVersion) return false;
    } else if (action.intent !== 'create' || prior
      || !['rule', 'assertion', 'entity', 'definition', 'module'].includes(String(action.record.kind))) return false;
  }
  if (record.requirementSource !== 'explanation.description' || Object.hasOwn(record, 'requirement')
    || Object.hasOwn(record, 'conversationGuidance') || record.condition !== null
    || !isDeepStrictEqual(record.effect, { kind: 'note' })) return false;
  const original = (selected[0] as { record: Record<string, unknown> }).record;
  original.requirement = judgment;
  delete original.requirementSource;
  return true;
}

/** Old checkpoints and literal responses can still carry a second body.
 * Keep distinct multi-rule and versioned edits outside this single-create contract. */
export function turnRuleBodyConflict(input: Pick<RecallCandidateRecord, 'captureProvenance' | 'proposalTarget' | 'ontologyFormation' | 'judgment'>): boolean {
  if (input.captureProvenance?.pipeline !== 'conversation_turn' || input.proposalTarget !== 'ontology') return false;
  const rule = singleTurnRuleCreate(input.ontologyFormation?.actions ?? []);
  return !!rule && (rule.requirement !== input.judgment
    || Boolean(rule.conversationGuidance && rule.conversationGuidance !== input.judgment));
}

/** A model envelope may explicitly reference this cognition's one body. It is
 * resolved before canonical validation; missing/ambiguous intent is never
 * repaired, and an independently supplied conflicting body remains a conflict. */
export function resolveSharedRuleBodyEnvelope(doc: OntologyDocument, raw: unknown,
  refs: CanonicalAbilityAssetOntologyRef[], judgment: string): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const action = raw as Record<string, unknown>;
  const payload = action.intent === 'create' ? action.record : action.intent === 'update' ? action.patch : undefined;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Object.hasOwn(payload, 'requirementSource')) return raw;
  const fields = payload as Record<string, unknown>;
  if (fields.requirementSource !== 'cognition_body' || typeof judgment !== 'string' || !judgment.trim())
    throw new OntologyError('invalid_input', 'invalid explicit cognition body reference');
  const matching = refs.filter(ref => ref.recordId === action.recordId);
  if (matching.length !== 1 || matching[0].versionPolicy !== 'current' || matching[0].sharedBody !== true)
    throw new OntologyError('invalid_reference', 'explicit cognition body requires one current shared rule reference');
  const ref = matching[0];
  if (action.intent === 'create') {
    if (fields.kind !== 'rule' || fields.moduleId !== ref.moduleId)
      throw new OntologyError('invalid_reference', 'explicit cognition body must target its own rule module');
  } else {
    const existing = typeof action.recordId === 'string' ? doc.records[action.recordId] : undefined;
    if (!existing || existing.kind !== 'rule' || existing.status !== 'active' || existing.moduleId !== ref.moduleId)
      throw new OntologyError('invalid_reference', 'explicit cognition body target is not the current canonical rule');
  }
  if (Object.hasOwn(fields, 'requirement') && fields.requirement !== judgment)
    throw new OntologyError('shared_body_mismatch', 'explicit cognition body conflicts with the supplied rule text');
  const resolved = structuredClone(action);
  const body = (action.intent === 'create' ? resolved.record : resolved.patch) as Record<string, unknown>;
  body.requirement = judgment;
  delete body.requirementSource;
  return resolved;
}
/** Prepare a visible blocked plan; the commit repeats this against actual persisted asset restrictions. */
export function validateOntologyFormationScope(userId: string, doc: OntologyDocument | undefined, input: OntologyFormationPlan | undefined,
  scopePolicy?: RecallAbilityAssetScopePolicy, sourceOrigin?: LearningSourceOriginV1): OntologyFormationPlan | undefined {
  if (!input) return undefined;
  const baseDoc = doc ?? emptyOntologyDocument(userId);
  if (baseDoc.ownerId !== userId || input.ownerId && input.ownerId !== userId) throw new OntologyError('invalid_user', 'formation scope owner mismatch');
  const plan = structuredClone(input);
  const preview = { ...baseDoc, records: { ...baseDoc.records } };
  for (const row of plan.previewChanges) preview.records[row.after.id] = row.after;
  const records = plan.previewChanges.map(row => row.after);
  const violations = scopeViolations(preview, records, scopePolicy, sourceOrigin);
  plan.blockedReasons = [...new Set([...plan.blockedReasons, ...violations])];
  return plan;
}
/** Invalid proposals remain visible and block confirmation; they are never silently dropped. */
export function parseOntologyFormationProposal(doc: OntologyDocument, candidateId: string, raw: unknown,
  judgment = '', recordedAt = new Date().toISOString(), target: 'cognition' | 'ontology' = 'cognition'): OntologyFormationPlan | undefined {
  if (raw === undefined || raw === null) return undefined;
  assertSafeFormationPersistence(raw);
  validateOntologyId(candidateId);
  const plan: OntologyFormationPlan = { schemaVersion: 1, ownerId: doc.ownerId, candidateId, baselineRevision: doc.revision, commandId: '', actions: [], refs: [],
    requiresTReview: false, blockedReasons: [], reason: '', evidence: [], blockedDetails: [], previewChanges: [] };
  const blocked = (code: string, message?: string, issues?: OntologyBlockedDetail['issues']): void => {
    plan.blockedReasons.push(code);
    plan.blockedDetails!.push({ code, ...(message ? { message: message.slice(0, 400) } : {}),
      ...(issues?.length ? { issues: issues.slice(0, 16) } : {}) });
  };
  const extractBlockedIssues = (error: unknown): Array<{ path: string; message: string }> | undefined => {
    const out: Array<{ path: string; message: string }> = [];
    const pushIssue = (path: string, message: string) => {
      if (out.length >= 16) return;
      out.push({ path: (path || 'proposal').slice(0, 300), message: String(message || 'invalid field').slice(0, 400) });
    };
    if (error instanceof z.ZodError) {
      for (const issue of error.issues) {
        const base = issue.path.map(String).join('.');
        if (issue.code === 'unrecognized_keys' && Array.isArray(issue.keys)) {
          for (const key of issue.keys) pushIssue(base ? `${base}.${key}` : String(key), 'Unexpected field');
        } else {
          pushIssue(base || 'proposal', issue.message);
        }
      }
      return out.length ? out : undefined;
    }
    if (error instanceof OntologyError) {
      const rawIssues = Array.isArray(error.details.issues) ? error.details.issues : [];
      for (const item of rawIssues) {
        if (!item || typeof item !== 'object') continue;
        const row = item as { path?: unknown; message?: unknown; keys?: unknown };
        const base = Array.isArray(row.path) ? row.path.map(String).join('.') : typeof row.path === 'string' ? row.path : '';
        if (Array.isArray(row.keys) && row.keys.length) {
          for (const key of row.keys) pushIssue(base ? `${base}.${String(key)}` : String(key), 'Unexpected field');
        } else if (base || typeof row.message === 'string') {
          pushIssue(base || 'proposal', typeof row.message === 'string' ? row.message : error.message);
        }
      }
      if (!out.length && typeof error.details.recordId === 'string' && error.details.recordId) {
        pushIssue(error.details.recordId, error.message);
      }
      return out.length ? out : undefined;
    }
    return undefined;
  };
  try {
    const proposal = proposalSchema.parse(raw);
    plan.reason = proposal.reason; plan.evidence = proposal.evidence;
    plan.refs = normalizeAbilityAssetOntologyRefs(proposal.refs).map(ref => {
      if (!ref.moduleId || !ref.recordId || !ref.versionPolicy) throw new OntologyError('invalid_reference', 'formation requires canonical record references');
      return ref as CanonicalAbilityAssetOntologyRef;
    });
    if (target === 'ontology' && plan.refs.some(ref => ref.sharedBody))
      throw new OntologyError('shared_body_mismatch', 'ontology-only changes cannot claim a cognition body');
    if (new Set(plan.refs.map(ref => `${ref.moduleId}\0${ref.recordId}`)).size !== plan.refs.length)
      throw new OntologyError('invalid_reference', 'duplicate canonical formation references');
    if (proposal.actions.length) {
      const actions = proposal.actions.map(action => resolveSharedRuleBodyEnvelope(doc, action, plan.refs, judgment))
        .map(normalizeActionEnvelope);
      assertSafeFormationPersistence(actions);
      plan.actions = validateOntologyCommand({ commandId: 'proposal', expectedRevision: doc.revision, actions }).actions;
      if (plan.actions.some(action => action.intent === 'create' && !action.recordId))
        throw new OntologyError('invalid_input', 'proposed creations require explicit record ids');
      plan.actions = reuseStructures(doc, plan.actions, plan.refs, recordedAt);
      plan.actions = supersedeConflictingAssertionCreates(doc, plan.actions, plan.refs);
      // Rewrite output must carry the canonical envelope key order; the command
      // identity hash is order-sensitive and stored plans re-validate it.
      plan.actions = validateOntologyCommand({ commandId: 'proposal', expectedRevision: doc.revision, actions: plan.actions }).actions;
    }
    plan.commandId = formationCommandId(candidateId, plan.baselineRevision, plan.actions);
    const outcome = plan.actions.length ? applyFormationPreviewCommand(doc, { commandId: plan.commandId, expectedRevision: doc.revision, actions: plan.actions }, recordedAt,
      { kind: 'candidate', recordId: candidateId, label: target === 'ontology' ? '本体独立形成与更新' : '认知形成关联本体' }) : undefined;
    const preview = outcome?.document ?? doc;
    plan.previewChanges = (outcome?.document.history ?? []).filter(row => row.commandId === plan.commandId)
      .map(row => ({ intent: row.intent, recordId: row.after.id, box: box(row.after), ...(row.before ? { before: row.before } : {}), after: row.after }));
    plan.requiresTReview = plan.previewChanges.some(row => row.box === 'T');
    plan.actions.forEach((action, index) => {
      if (action.intent === 'change' || action.intent === 'correct') for (const ref of plan.refs)
        if (ref.versionPolicy === 'current' && ref.recordId === action.recordId) ref.recordId = successorId(doc.ownerId, plan.commandId, index);
    });
    const supersededIds = new Set(plan.previewChanges.flatMap(row => row.after.kind === 'assertion' && row.after.supersedesId ? [row.after.supersedesId] : []));
    // A model can omit a display link while still proposing a fully validated dependency.
    // Every new/current fact or identity in this group remains explicitly linked to its cognition.
    for (const row of plan.previewChanges) if (row.after.status === 'active' && ['entity', 'assertion'].includes(row.after.kind)
      && !supersededIds.has(row.after.id) && !plan.refs.some(ref => ref.recordId === row.after.id))
      plan.refs.push({ groupId: (row.after as Exclude<OntologyRecord, { kind: 'module' }>).moduleId,
        moduleId: (row.after as Exclude<OntologyRecord, { kind: 'module' }>).moduleId, recordId: row.after.id, versionPolicy: 'current' });
    for (const row of plan.previewChanges) {
      const identityEdit = plan.actions.some(action => action.intent === 'update' && action.recordId === row.after.id
        && ['name', 'aliases', 'typeId', 'identityStatus'].some(key => Object.hasOwn(action.patch, key)));
      if (row.after.kind === 'entity' && row.after.identityStatus === 'confirmed'
        && (!row.before || row.before.kind !== 'entity' || row.before.identityStatus !== 'confirmed' || identityEdit)) {
        const evidence = proposal.identityEvidence.find(item => item.recordId === row.after.id);
        if (!evidence || evidence.evidence.some(id => !proposal.evidence.includes(id))) {
          const message = 'confirmed 实体需要 identityEvidence（其 evidence 需出现在 proposal.evidence 中）: ' + row.after.id;
          blocked('identity_evidence_required:' + row.after.id, message, [{ path: `identityEvidence.${row.after.id}`, message }]);
        }
      }
      if (row.after.certainty === 'inferred' || row.after.certainty === 'unknown'
        || (row.after.kind === 'entity' && row.after.identityStatus === 'unresolved')) {
        const message = '提案包含不确定条目（certainty 非 confirmed 或实体身份未确认）: ' + row.after.id;
        blocked('uncertain_ontology:' + row.after.id, message, [{ path: row.after.id, message }]);
      }
    }
    for (const ref of plan.refs) {
      const record = preview.records[ref.recordId], module = preview.records[ref.moduleId];
      if (!record || record.status !== 'active' || !module || module.kind !== 'module' || module.status !== 'active'
        || !moduleCanUse(preview, ref.moduleId, record)) throw new OntologyError('invalid_reference', 'ontology reference is unavailable');
      if (ref.versionPolicy === 'pinned' && ref.targetVersion !== record.version
        && !preview.history.some(row => row.after.id === record.id && row.after.version === ref.targetVersion))
        throw new OntologyError('invalid_reference', 'pinned ontology version is unavailable');
      if (ref.sharedBody && (record.kind !== 'rule' || record.requirement !== judgment))
        throw new OntologyError('shared_body_mismatch', 'shared rule must use the complete cognition body');
    }
    // Every proposed rule needs one cognition body binding, preventing parallel editable copies.
    for (const row of plan.previewChanges) if (target === 'cognition' && row.after.kind === 'rule' && row.after.status === 'active'
      && !plan.refs.some(ref => ref.recordId === row.after.id && ref.sharedBody)) {
      const message = '新建规则需要一条 sharedBody 引用绑定认知正文: ' + row.after.id;
      blocked('shared_rule_reference_required:' + row.after.id, message, [{ path: `refs.${row.after.id}`, message }]);
    }
    const effective = plan.actions.find(action => action.intent === 'change');
    if (effective?.intent === 'change') plan.effectiveFrom = effective.effectiveFrom;
  } catch (error) {
    // blockedReasons stays a flat `code[:recordId]` list for existing consumers;
    // blockedDetails carries the human/machine-readable cause for the caller.
    if (error instanceof OntologyError) {
      blocked(error.code, error.message, extractBlockedIssues(error));
    }
    else if (error instanceof z.ZodError) blocked('invalid_ontology_proposal',
      error.issues.slice(0, 8).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '),
      extractBlockedIssues(error));
    else blocked('invalid_ontology_proposal', error instanceof Error ? error.message : String(error));
  }
  if (!plan.commandId) plan.commandId = commandId(candidateId, raw);
  return plan;
}

/** Stored previews are validated without rebasing them onto a newer document. */
export function normalizeOntologyFormationPlan(userId: string, candidateId: string, value: unknown): OntologyFormationPlan | undefined {
  if (value === undefined) return undefined;
  assertSafeFormationPersistence(value);
  validateOntologyId(userId); validateOntologyId(candidateId);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed ontology formation plan');
  const plan = structuredClone(value) as OntologyFormationPlan;
  if (plan.schemaVersion !== 1 || (plan.ownerId !== undefined && plan.ownerId !== userId) || plan.candidateId !== candidateId || !Number.isSafeInteger(plan.baselineRevision) || plan.baselineRevision < 0
    || !Array.isArray(plan.actions) || plan.actions.length > 50 || !Array.isArray(plan.refs)
    || !Array.isArray(plan.previewChanges) || !Array.isArray(plan.blockedReasons) || plan.blockedReasons.some(item => typeof item !== 'string')
    || (plan.blockedDetails !== undefined && (!Array.isArray(plan.blockedDetails) || plan.blockedDetails.some(item => !item || typeof item !== 'object'
      || typeof item.code !== 'string' || item.message !== undefined && typeof item.message !== 'string'
      || item.issues !== undefined && (!Array.isArray(item.issues) || item.issues.some(issue => !issue || typeof issue !== 'object'
        || typeof issue.path !== 'string' || typeof issue.message !== 'string')))))
    || typeof plan.reason !== 'string' || !Array.isArray(plan.evidence) || plan.evidence.some(item => typeof item !== 'string'))
    throw new Error('malformed ontology formation plan');
  validateOntologyId(plan.commandId);
  if (plan.actions.length) plan.actions = validateOntologyCommand({ commandId: plan.commandId, expectedRevision: plan.baselineRevision, actions: plan.actions }).actions;
  plan.refs = normalizeAbilityAssetOntologyRefs(plan.refs).map(ref => {
    if (!ref.moduleId || !ref.recordId || !ref.versionPolicy) throw new Error('malformed formation reference');
    return ref as CanonicalAbilityAssetOntologyRef;
  });
  plan.previewChanges = plan.previewChanges.map(row => {
    const after = validateOntologyRecord(row.after);
    return { ...row, recordId: after.id, box: box(after), after, ...(row.before ? { before: validateOntologyRecord(row.before) } : {}) };
  });
  plan.requiresTReview = plan.previewChanges.some(row => box(row.after) === 'T')
    || plan.actions.some(action => action.intent === 'create' && ['module', 'definition', 'reference'].includes(String(action.record.kind)));
  if (plan.commandId !== formationCommandId(candidateId, plan.baselineRevision, plan.actions) && !plan.blockedReasons.length)
    throw new Error('malformed ontology formation command identity');
  return plan;
}

/** Legacy 6-table ontology promotion path is retired; ontology evolution now targets ONTOLOGY.md. */
export async function withOntologyFormationPromotion<T>(_userId: string, input: OntologyFormationPlan | undefined,
  _actor: 'user' | 'system', work: () => Promise<T>): Promise<T> {
  if (!input) return work();
  throw new OntologyError('retired', '旧版 6 表结构化本体写入已退役，请改用 ONTOLOGY.md');
}

/** Legacy 6-table ontology commit path is retired; ontology evolution now targets ONTOLOGY.md. */
export async function withOntologyOnlyFormation<T>(_userId: string, _input: OntologyFormationPlan,
  _work: () => Promise<T>, _actor: 'user' | 'system' = 'user',
  _options: { allowStructural?: boolean } = {}): Promise<T> {
  throw new OntologyError('retired', '旧版 6 表结构化本体写入已退役，请改用 ONTOLOGY.md');
}

export function buildOntologyFormationContext(userId: string, doc = readOntologyFormationDocument(userId), input: {
  queryText?: string; projectId?: string; workspaceId?: string; maxChars?: number; scopeBound?: boolean;
} = {}): { revision: number; records: OntologyRecord[]; truncated: boolean } {
  if (doc.ownerId !== userId) throw new OntologyError('invalid_user', 'ontology context owner mismatch');
  const scoped = input.scopeBound || input.projectId !== undefined || input.workspaceId !== undefined;
  const modules = new Set(Object.values(doc.records).filter(record => record.kind === 'module' && record.status === 'active'
    && (!scoped || ontologyModuleVisibleToTask(record, input))).map(record => record.id));
  const active = Object.values(doc.records).filter(record => record.status === 'active'
    && modules.has(record.kind === 'module' ? record.id : record.moduleId));
  const available = new Map(active.map(record => [record.id, record]));
  const query = new Set(tokenize(input.queryText || '').filter(term => term.length > 1));
  const score = (record: OntologyRecord) => {
    const terms = new Set(tokenize(JSON.stringify(record)).filter(term => term.length > 1));
    return [...query].reduce((value, term) => value + Number(terms.has(term)), 0);
  };
  const scores = new Map(active.map(record => [record.id, score(record)]));
  active.sort((a, b) => scores.get(b.id)! - scores.get(a.id)! || Number(box(a) === 'T') - Number(box(b) === 'T') || a.id.localeCompare(b.id));
  const records: OntologyRecord[] = [], selected = new Set<string>();
  const maxChars = input.maxChars ?? 60_000;
  if (!Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > 128_000) throw new OntologyError('invalid_input', 'invalid ontology comparison budget');
  let size = 0;
  const dependencies = (record: OntologyRecord, pending = new Map<string, OntologyRecord>()): Map<string, OntologyRecord> => {
    if (selected.has(record.id) || pending.has(record.id)) return pending;
    pending.set(record.id, record);
    const visit = (value: unknown, key = '') => {
      if (typeof value === 'string' && referenceKeys.has(key) && available.has(value)) dependencies(available.get(value)!, pending);
      else if (Array.isArray(value)) value.forEach(child => visit(child, key));
      else if (value && typeof value === 'object') {
        const object = value as Record<string, unknown>;
        if (object.kind === 'entity' && typeof object.id === 'string' && available.has(object.id)) dependencies(available.get(object.id)!, pending);
        if (object.kind === 'task' && object.field === 'entityId' && typeof object.equals === 'string' && available.has(object.equals)) dependencies(available.get(object.equals)!, pending);
        Object.entries(object).forEach(([field, child]) => visit(child, field));
      }
    };
    visit(record);
    return pending;
  };
  for (const record of active) {
    const closure = [...dependencies(record).values()];
    const length = closure.reduce((value, dependency) => value + JSON.stringify(dependency).length, 0);
    if (size + length > maxChars) continue;
    for (const dependency of closure) { records.push(dependency); selected.add(dependency.id); }
    size += length;
  }
  return { revision: doc.revision, records, truncated: records.length !== active.length };
}

const ontologyScopeGrammar = `Preserve supplied sourceScope. Project/workspace-restricted cognition can change task-visible records only in matching project/workspace modules. A personal module is globally visible to tasks, so it cannot receive restricted facts/rules. If the module cannot represent all supplied restrictions (including agent, role, purpose, conversation or file restrictions), proposed records MUST set access:'owner_only' to prevent task exposure. Existing public T definitions can be referenced without editing or copying them; a definition reference never authorizes broader concrete content. Do not silently broaden scope on either human or automatic confirmation.`;
const ontologyCreateGrammar = `actions contains COMMAND ENVELOPES, never bare records. An exact create action shape is {"intent":"create","recordId":"new-safe-ascii-id","sourceLabel":"source-grounded reason","record":{"kind":"assertion","moduleId":"existing-module-id","subjectId":"existing-self-id","definitionId":"existing-preference-definition-id","object":{"kind":"literal","valueType":"text","value":"the explicit user statement including its limits"},"validity":{"from":null,"until":null,"precision":"day","timezone":"Asia/Shanghai"},"certainty":"confirmed"}}. Replace placeholder ids with supplied canonical ids; all proposed ids are ASCII letters/digits/underscore/hyphen. Do NOT put kind/moduleId directly in the action. Do NOT omit intent, recordId, sourceLabel or record. A refs entry for a newly created assertion/rule points to its new recordId, not its definitionId.`;
const ontologyRecordGrammar = `Each action needs sourceLabel (a concise source-grounded reason). create requires an explicit safe recordId and record. Record kinds: module {name,description,scope:{kind:'personal'|'project'|'workspace',id?}}, definition {moduleId,name,description,definitionKind:'type'|'relation'|'attribute',subjectTypes:[],objectTypes:[],valueType:'entity'|'text'|'number'|'boolean'|'date',cardinality:'one'|'many',cardinalityAnchor:'subject'|'object'}, entity {moduleId,typeId,name,description,aliases:[],identityStatus:'confirmed'|'unresolved'}, assertion {moduleId,subjectId,definitionId,object:{kind:'entity',id}|{kind:'literal',valueType,value},validity:{from:string|null,until:string|null,precision:'day'|'month',timezone}}, rule {moduleId,name,requirement,strength:'required'|'default'|'suggestion'|'logic',condition:null|Condition,effect:Effect,exception:string}. Condition = {kind:'task',field:'purpose'|'taskKind'|'entityId',equals:string}|{kind:'assertion',subjectId,definitionId,object?}|{kind:'all'|'any',conditions:Condition[]}|{kind:'not',condition:Condition}. Effect = {kind:'note'}|{kind:'include_recipient',entityId}|{kind:'required_section',name}|{kind:'choice',key,value}. Use typed conditions/effects only when their exact meaning and identity are supported, otherwise preserve natural-language boundaries without inventing an executable binding. create record has no id/version/status/source/timestamps. All records may specify access:'task'|'owner_only', certainty:'confirmed'|'inferred'|'unknown'. identityEvidence is required for each newly confirmed identity, with explicit source labels distinguishing its identity.`;
const ontologyUpdateGrammar = `update requires recordId, expectedVersion, patch; use it for rules/scope, never overwrite assertions. Correct an erroneous assertion with intent:'correct', recordId,expectedVersion,object or subjectId. A real dated change uses intent:'change' with these fields and effectiveFrom after the prior start (if known) and before the prior end (if known). change/correct use object/subjectId at the ACTION top level, never inside patch: {"intent":"change","recordId":"existing-assertion-id","expectedVersion":1,"effectiveFrom":"source-supported-date","sourceLabel":"source-grounded change reason","object":{"kind":"literal","valueType":"text","value":"complete new fact"}}. Current refs can use the old assertion id; the host redirects them to the exact generated successor. If change time is unknown, retain uncertainty and request review. Never invent a date from extraction time.`;

/** Shared proposal grammar, independent of the caller's output envelope. */
export const ontologyFormationGrammar = `
Compare the supplied canonical ontology IDs and versions. Reuse existing minimal T concepts and shared entity identities; never seed another person's biography. Preserve owner, project, scope, exact source attribution, uncertainty and validity. Do not equate people by matching names.
judgment contains only the complete natural-language cognition supported by the user's statements, including its applicable limits and exceptions. Put ontology IDs, A/T/R record explanations and implementation commentary only in ontologyChanges; never append them to judgment.
ontologyChanges = {reason: string, evidence: source-label[], actions: OntologyAction[], refs: CanonicalRef[], identityEvidence: [{recordId,reason,evidence:source-label[]}]}. Omit when no justified ontology change or reference exists. An empty actions array is allowed for existing refs. Reason and evidence are required.
${ontologyScopeGrammar}
${ontologyCreateGrammar}
When retaining a standing user preference, prepare BOTH the A-box expression evidence (reuse the existing user identity and suitable preference definition if supplied) AND the R-box scoped guidance. The A assertion records what the user expressed; the R rule records when the preference guides future answers, its actual strength and source-supported boundaries. Reuse existing minimum T; do not create a duplicate Person/user/preference type. If a required definition does not exist, propose only the necessary T definition in the same plan for user review. Updating this preference changes the SAME cognition and SAME existing R rule; preserve the A assertion's earlier validity/history with change or correct according to source meaning.
${ONTOLOGY_RULE_SEMANTICS}
Rule-create example ONLY for a source-supported defeasible default preference, not an obligation: {"intent":"create","recordId":"new-safe-rule-id","sourceLabel":"explicit default preference","record":{"kind":"rule","moduleId":"existing-module-id","name":"short rule name","requirementSource":"cognition_body","strength":"default","condition":null,"effect":{"kind":"note"},"exception":"source-supported exception or empty string"}}. For a source-supported obligation use strength:'required', including conditional obligations; note is still valid when there is no supported typed adapter. Its unique matching ref MUST be {"moduleId":"existing-module-id","recordId":"new-safe-rule-id","versionPolicy":"current","sharedBody":true}. requirementSource:'cognition_body' is an explicit envelope reference to the COMPLETE judgment of this same candidate; the host resolves it to the single canonical requirement body and removes the selector before validation/persistence. Prefer this reference and OMIT requirement to avoid copying the same body twice. If requirement is also supplied, it MUST exactly equal judgment; a conflicting copy is blocked, never silently replaced. Only a rule create or an update of the exact existing rule/version/module with its matching current sharedBody ref can use this selector. Never use it for T/A records, another rule target, a pinned ref or unspecified intent. A null condition is allowed when relevant scope is completely preserved in the resolved requirement/exception; never invent a task purpose vocabulary merely to fill a field. Preferred existing rule update shape: {"intent":"update","recordId":"supplied-rule-id","expectedVersion":1,"sourceLabel":"source correction or boundary clarification","patch":{"requirementSource":"cognition_body","exception":"complete supported boundary"}}; use the actual supplied version and its unique current sharedBody ref. Keep every necessary still-valid condition in the complete revised judgment.
${ontologyRecordGrammar}
${ontologyUpdateGrammar}
CanonicalRef = {moduleId,recordId,versionPolicy:'current'|'pinned',targetVersion? (required only for pinned),sharedBody?:true}. sharedBody:true is ONLY for a rule record reference. Assertion/entity/definition/module references MUST OMIT sharedBody; an A assertion is source-attributed evidence with explicit validity/history, not an independently editable copy of the R guidance body. Every proposed rule representing this cognition MUST resolve to the EXACT COMPLETE judgment and a current sharedBody:true ref. Use requirementSource:'cognition_body' to reference that one body; without an explicit selector, missing text cannot be guessed or filled. Its text, sources and future versions are shared with the cognition. Update existing cognition and its bound rule together; do not create a second contradictory body. Preferences preserve applicable conditions rather than become global obligations. T changes require manual confirmation; A/R changes still require complete source support and no conflict. Cross-module identities require explicit reference records {kind:'reference',moduleId,targetModuleId,targetRecordId?,versionPolicy:'current'|'pinned',targetVersion?} rather than copying identities. A scope update must retain applicable still-valid scope and show before/after via versioned update actions. Output proposals only; do not claim saved or executed effects.
`;

/** Flat proposal grammar for callers whose parser accepts the bare proposal
 *  object (reason/evidence/actions/refs/identityEvidence) instead of the
 *  proposalVersion envelope. Derived from the shared grammar so action and
 *  scope rules stay single-sourced. */
export const ontologyFormationFlatGrammar = ontologyFormationGrammar
  .replaceAll('ontologyChanges', 'proposal')
  .replace(
    'Omit when no justified ontology change or reference exists. An empty actions array is allowed for existing refs. Reason and evidence are required.',
    'If no justified ontology change or reference exists, return {"skip":true}. An empty actions array is allowed for existing refs. Reason and evidence are required.',
  );

/** Production comparisons filter to task-accessible active records without 6-table admission. */
export async function buildSourceQualifiedOntologyFormationContext(userId: string, doc: OntologyDocument,
  input: Parameters<typeof buildOntologyFormationContext>[2] = {}): Promise<ReturnType<typeof buildOntologyFormationContext>> {
  const admitted: OntologyDocument = {
    ...doc,
    records: Object.fromEntries(
      Object.entries(doc.records).filter(([, record]) => {
        if (record.status !== 'active' || record.access !== 'task') return false;
        const mod = record.kind === 'module' ? record : doc.records[record.moduleId];
        return Boolean(mod && mod.kind === 'module' && mod.status === 'active' && ontologyModuleVisibleToTask(mod, input));
      }),
    ),
  };
  return buildOntologyFormationContext(userId, admitted, input);
}

/** The conversation extractor emits only standalone ontology changes.
 * Keep the command vocabulary shared with legacy callers, never their body bindings. */
export function ontologyFormationPromptContract(verifiedTurn = false): string {
  return `
ontologyChanges = {reason, evidence, actions, refs?, identityEvidence?}. Supply at least one action. Use only supplied existingOntology records and exact versions for existing identities. Keep all dependent new records in one proposal. Reuse existing types, definitions and entities.
${ontologyScopeGrammar}
${ontologyCreateGrammar}
${ontologyRecordGrammar}
${ontologyUpdateGrammar}
For standing preferences preserve both the expressed fact (assertion) and the scoped guidance (rule). Reuse a suitable supplied subject and definition. For other durable instructions, reusable methods and lessons preserve actionable guidance as rules. Represent durable facts and factual corrections with assertion records, never just a rule. If an error was corrected within the conversation and no prior assertion exists, create only the corrected assertion. Cite the correction. Use correct for an erroneous supplied assertion. Keep the original subject, project and all material qualifiers. A later use for a fact does not create a standing instruction.
Every rule requires a string exception. Use "exception":"" when there is no exception, never null. Keep a supported exception in that string even when condition is null. ${verifiedTurn ? `For one new prose rule with condition:null and effect:{"kind":"note"}, write the full body ONCE in explanation.description. In its record replace requirement with "requirementSource":"explanation.description". Do not emit requirement or conversationGuidance alongside it. Example record: {"kind":"rule","moduleId":"existing-module-id","name":"short name","requirementSource":"explanation.description","strength":"required","condition":null,"effect":{"kind":"note"},"exception":""}. The host resolves this selector before source review. Use it only for exactly one new rule with no refs. Other actions may only create assertions or their supporting entities, definitions or modules, or change/correct existing active assertions at their exact versions. Never add a rule for a fact or correction merely to use this syntax. Keep natural-language conditions in the description and exceptions in both description and exception. Never invent a typed condition for a topic. For other shapes use literal requirement strings, matching the full explanation.description for a single new rule.` : 'Every rule has a standalone requirement equal to the complete explanation.description.'} Do not change rules already bound to other content. Optional refs use {moduleId,recordId,versionPolicy:"current"}. identityEvidence entries use {recordId,reason,evidence}.
${ONTOLOGY_RULE_SEMANTICS}`;
}

export function ontologyCandidateRequiresSourceContract(candidate: RecallCandidateRecord,
  aliases: readonly Record<string, unknown>[] = []): boolean {
  return candidate.kstarProvenance?.taskOwnedDraft === true || candidate.kstarProvenance?.sourceOrigin !== undefined
    || candidate.captureProvenance?.sourceOrigin !== undefined || candidate.captureProvenance?.pipeline === 'conversation_turn'
    || Object.values(candidate.captureReceiptBindings ?? {}).some(row => row.sourceContract !== undefined)
    || aliases.some(alias => alias.captureReceiptBindings !== undefined);
}

export function ontologyCandidateSourceBindingSnapshot(candidate: RecallCandidateRecord,
  approvedKeys?: readonly string[]): Record<string, RecallCaptureReceiptBinding> {
  const bindings = candidate.captureReceiptBindings;
  const keys = approvedKeys ?? candidate.captureReceiptKeys;
  if (!candidate.captureKey || !safeId(candidate.captureKey) || !bindings || typeof bindings !== 'object'
    || Array.isArray(bindings) || !Array.isArray(keys) || !keys.length || new Set(keys).size !== keys.length
    || !keys.includes(candidate.captureKey) || (!approvedKeys && Object.keys(bindings).length !== keys.length)
    || keys.some(key => !safeId(key) || key.length > 160 || !Object.hasOwn(bindings, key)
      || !candidate.captureReceiptKeys?.includes(key)))
    throw new Error('ontology source contract original key set unavailable');
  const snapshot: Record<string, RecallCaptureReceiptBinding> = {};
  for (const key of keys) {
    const binding = bindings[key];
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)
      || !/^[a-f0-9]{64}$/.test(binding.sourceRevision) || !/^[a-f0-9]{64}$/.test(binding.payloadDigest)
      || !normalizeAutomaticLearningSourceContract(binding.sourceContract)
      || Boolean(binding.kstarProvenance) === Boolean(binding.captureProvenance))
      throw new Error('ontology original source contract binding proof unavailable');
    snapshot[key] = structuredClone(binding);
  }
  return snapshot;
}
