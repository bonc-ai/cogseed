/** 跨会话共享事实的本体读取面：独立模块，不与个人画像混用。
 *  只有 mod-shared-memory 里 active/task 的事实进入背景块。 */
import { createHash } from 'node:crypto';

import { loadCognitionStoreSync } from '../cognition_kernel/store';
import type { CognitionStoreDocument } from '../cognition_kernel/object-model';

interface OpaqueOntologyAssertion {
  id: string;
  kind: string;
  moduleId?: string;
  subjectId?: string;
  definitionId?: string;
  status?: string;
  access?: string;
  certainty?: string;
  updatedAt?: string | null;
  object?: { kind?: string; value?: unknown };
}

export const SHARED_MEMORY_MODULE_ID = 'mod-shared-memory';
export const SHARED_MEMORY_TYPE_ID = 'type-shared-memory';
export const SHARED_MEMORY_ENTITY_ID = 'ent-shared-memory';
export const SHARED_MEMORY_DEFINITION_ID = 'def-shared-memory-fact';
export const SHARED_MEMORY_MAX_CHARS = 2_500;

export function sharedMemoryAssertionId(text: string): string {
  return `assert-shared-memory-${createHash('sha256').update(text.trim()).digest('hex').slice(0, 16)}`;
}

export function readOntologySharedFactsFromDocument(doc: CognitionStoreDocument): string[] {
  const records = doc.ontology?.records;
  if (!records) return [];
  const module = records[SHARED_MEMORY_MODULE_ID];
  if (!module || module.kind !== 'module' || module.status !== 'active') return [];
  const definition = records[SHARED_MEMORY_DEFINITION_ID];
  if (!definition || definition.kind !== 'definition' || definition.status !== 'active') return [];
  const facts = Object.values(records)
    .filter((record): record is OpaqueOntologyAssertion => (
      Boolean(record)
      && typeof record === 'object'
      && record.kind === 'assertion'
      && record.moduleId === SHARED_MEMORY_MODULE_ID
      && record.subjectId === SHARED_MEMORY_ENTITY_ID
      && record.definitionId === SHARED_MEMORY_DEFINITION_ID
      && record.status === 'active'
      && record.access === 'task'
      && record.certainty !== 'unknown'
    ))
    .sort((left, right) => (Date.parse(right.updatedAt || '') || 0) - (Date.parse(left.updatedAt || '') || 0)
      || String(left.id).localeCompare(String(right.id)));
  const out: string[] = [];
  let total = 0;
  for (const fact of facts) {
    const text = fact.object?.kind === 'literal' ? String(fact.object.value ?? '').trim() : '';
    if (!text || out.includes(text)) continue;
    if (total + text.length > SHARED_MEMORY_MAX_CHARS) continue;
    out.push(text);
    total += text.length;
  }
  return out;
}

export function readOntologySharedFacts(userId: string): string[] {
  return readOntologySharedFactsFromDocument(loadCognitionStoreSync(userId));
}
