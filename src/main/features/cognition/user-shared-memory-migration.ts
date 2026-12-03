/** Non-destructive USER/shared fact migration. V2 identity, retry journal and
 * lifecycle verification are owned by migrated-memory-authority. Original bytes
 * remain intact; completed mappings never resurrect archived/corrected facts. */
import type { MemoryRecord } from '../memory-records';
import type { OntologyAction } from './ontology/commands';
import type { OntologyDocument } from './ontology/model';
import { migrateMemoryAuthority, verifyMemoryAuthority, type MemoryMigrationReport } from './migrated-memory-authority';
import { SHARED_MEMORY_MODULE_ID, SHARED_MEMORY_TYPE_ID, SHARED_MEMORY_ENTITY_ID, SHARED_MEMORY_DEFINITION_ID } from './shared-memory-ontology';

export const USER_SHARED_MEMORY_MIGRATION_VERSION = 2;
const SOURCE_LABEL = '从 MEMORY.md 迁移';
export type UserSharedMemoryMigrationReport = MemoryMigrationReport;
export interface UserSharedMemoryMigrationVerification { ok: boolean; checked: number; errors: string[] }

function createAction(recordId: string, record: Record<string, unknown>): Extract<OntologyAction, { intent: 'create' }> {
  return { intent: 'create', recordId, record, sourceLabel: SOURCE_LABEL };
}

export function planUserSharedMemoryActions(doc: OntologyDocument, entries: MemoryRecord[]): OntologyAction[] {
  if (!entries.length) return [];
  const records = doc.records;
  const actions: OntologyAction[] = [];
  if (!records[SHARED_MEMORY_MODULE_ID]) {
    actions.push(createAction(SHARED_MEMORY_MODULE_ID, {
      kind: 'module', name: '共享事实', description: '跨会话、跨空间的长期事实与约定。',
      scope: { kind: 'personal' },
    }));
  }
  if (!records[SHARED_MEMORY_TYPE_ID]) {
    actions.push(createAction(SHARED_MEMORY_TYPE_ID, {
      kind: 'definition', moduleId: SHARED_MEMORY_MODULE_ID, name: '共享事实库',
      description: '共享事实记录的类型。', definitionKind: 'type',
      subjectTypes: [], objectTypes: [], valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject',
    }));
  }
  if (!records[SHARED_MEMORY_ENTITY_ID]) {
    actions.push(createAction(SHARED_MEMORY_ENTITY_ID, {
      kind: 'entity', moduleId: SHARED_MEMORY_MODULE_ID, typeId: SHARED_MEMORY_TYPE_ID,
      name: '共享事实库', description: '用户跨会话共享事实的承载实体。', aliases: [], identityStatus: 'confirmed',
    }));
  }
  if (!records[SHARED_MEMORY_DEFINITION_ID]) {
    actions.push(createAction(SHARED_MEMORY_DEFINITION_ID, {
      kind: 'definition', moduleId: SHARED_MEMORY_MODULE_ID, name: '共享事实',
      description: '从旧 MEMORY.md 迁移的独立共享事实。', definitionKind: 'attribute',
      subjectTypes: [SHARED_MEMORY_TYPE_ID], objectTypes: [], valueType: 'text',
      cardinality: 'many', cardinalityAnchor: 'subject',
    }));
  }
  for (const entry of entries) {
    const text = entry.text.trim();
    const id = entry.recordId;
    if (records[id]) continue;
    actions.push(createAction(id, {
      kind: 'assertion', moduleId: SHARED_MEMORY_MODULE_ID, subjectId: SHARED_MEMORY_ENTITY_ID,
      definitionId: SHARED_MEMORY_DEFINITION_ID,
      object: { kind: 'literal', valueType: 'text', value: text },
      validity: { from: null, until: null, precision: 'day', timezone: 'Asia/Shanghai' },
      certainty: 'confirmed',
    }));
  }
  return actions;
}


export async function migrateUserSharedMemoryToOntology(userId: string, options: { dryRun: boolean }): Promise<UserSharedMemoryMigrationReport> {
  return migrateMemoryAuthority(userId, 'memory', options, planUserSharedMemoryActions);
}
export function verifyUserSharedMemoryMigration(userId: string): UserSharedMemoryMigrationVerification {
  return verifyMemoryAuthority(userId, 'memory');
}
