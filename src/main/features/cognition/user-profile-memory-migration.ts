/** Non-destructive USER/shared fact migration. V2 identity, retry journal and
 * lifecycle verification are owned by migrated-memory-authority. Original bytes
 * remain intact; completed mappings never resurrect archived/corrected facts. */
import type { MemoryRecord } from '../memory-records';
import type { OntologyAction } from './ontology/commands';
import type { OntologyDocument } from './ontology/model';
import { migrateMemoryAuthority, verifyMemoryAuthority, type MemoryMigrationReport } from './migrated-memory-authority';
const PERSONAL_MODULE = 'mod-personal';

export const USER_PROFILE_MEMORY_MIGRATION_VERSION = 2;
const SOURCE_LABEL = '从 USER.md 迁移';
export type UserProfileMemoryMigrationReport = MemoryMigrationReport;
export interface UserProfileMemoryMigrationVerification { ok: boolean; checked: number; errors: string[] }

function createAction(recordId: string, record: Record<string, unknown>): Extract<OntologyAction, { intent: 'create' }> {
  return { intent: 'create', recordId, record, sourceLabel: SOURCE_LABEL };
}

export function planUserProfileMemoryActions(doc: OntologyDocument, entries: MemoryRecord[]): OntologyAction[] {
  if (!entries.length) return [];
  const records = doc.records;
  const actions: OntologyAction[] = [];
  if (!records[PERSONAL_MODULE]) {
    actions.push(createAction(PERSONAL_MODULE, {
      kind: 'module', name: '个人画像', description: '用户本人的画像与背景。', scope: { kind: 'personal' },
    }));
  }
  if (!records['type-person']) {
    actions.push(createAction('type-person', {
      kind: 'definition', moduleId: PERSONAL_MODULE, name: '人物', description: '人物类型。',
      definitionKind: 'type', subjectTypes: [], objectTypes: [],
      valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject',
    }));
  }
  if (!records['ent-user']) {
    actions.push(createAction('ent-user', {
      kind: 'entity', moduleId: PERSONAL_MODULE, typeId: 'type-person', name: '用户本人',
      description: '用户本人。', aliases: ['本人'], identityStatus: 'confirmed',
    }));
  }
  if (!records['def-personal-memory-note']) {
    actions.push(createAction('def-personal-memory-note', {
      kind: 'definition', moduleId: PERSONAL_MODULE, name: '个人记忆',
      description: '从旧 USER.md 迁移的独立个人背景。',
      definitionKind: 'attribute', subjectTypes: ['type-person'], objectTypes: [],
      valueType: 'text', cardinality: 'many', cardinalityAnchor: 'subject',
    }));
  }
  for (const entry of entries) {
    const text = entry.text.trim();
    const id = entry.recordId;
    if (records[id]) continue;
    actions.push(createAction(id, {
      kind: 'assertion', moduleId: PERSONAL_MODULE, subjectId: 'ent-user', definitionId: 'def-personal-memory-note',
      object: { kind: 'literal', valueType: 'text', value: text },
      validity: { from: null, until: null, precision: 'day', timezone: 'Asia/Shanghai' },
      certainty: 'confirmed',
    }));
  }
  return actions;
}


export async function migrateUserProfileMemoryToOntology(userId: string, options: { dryRun: boolean }): Promise<UserProfileMemoryMigrationReport> {
  return migrateMemoryAuthority(userId, 'user', options, planUserProfileMemoryActions);
}
export function verifyUserProfileMemoryMigration(userId: string): UserProfileMemoryMigrationVerification {
  return verifyMemoryAuthority(userId, 'user');
}
