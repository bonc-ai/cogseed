/** Persist which ontology record versions were included in a task query result. */
import { genId12, safeId } from '../../../storage';
import { appendRecallJsonlRecord, listRecallJsonlRecords } from '../../recall/store';
import type { RecallJsonRecord } from '../../recall/types';

export interface OntologyQueryReadRef {
  moduleId: string;
  recordId: string;
  recordVersion: number;
  /** 事实/规则用于知识引用；模块、定义、实体、引用用于管理盘点回执。 */
  kind: 'module' | 'definition' | 'entity' | 'assertion' | 'rule' | 'reference';
  sourceKind: 'user' | 'candidate' | 'legacy';
}
const READ_REF_KINDS = new Set<OntologyQueryReadRef['kind']>(['module', 'definition', 'entity', 'assertion', 'rule', 'reference']);

export interface OntologyQueryReadReceipt extends RecallJsonRecord {
  schemaVersion: 1;
  taskRunId: string;
  executionId?: string;
  status: 'result_produced';
  recordRefs: OntologyQueryReadRef[];
  createdAt: string;
}

const MD_RECORD_REF_RE = /^md(?:-(?:rule|entity|concept))?:[A-Za-z0-9_-]{1,120}(?::[^\u0000-\u001f\u007f/\\]{1,160})?$/;

function validRecordRefId(id: string): boolean {
  return safeId(id) || MD_RECORD_REF_RE.test(id);
}

function validateRef(value: OntologyQueryReadRef): OntologyQueryReadRef {
  if (!value || !safeId(value.moduleId) || !validRecordRefId(value.recordId)
    || !Number.isSafeInteger(value.recordVersion) || value.recordVersion < 1
    || !READ_REF_KINDS.has(value.kind)
    || !['user', 'candidate', 'legacy'].includes(value.sourceKind)) {
    throw new Error('invalid ontology query read reference');
  }
  return value;
}

/** One bounded receipt per tool result; it stores IDs and versions, never task text or record contents. */
export async function recordOntologyQueryReadReceipt(
  userId: string,
  taskRunId: string | undefined,
  refs: readonly OntologyQueryReadRef[],
  executionId?: string,
): Promise<OntologyQueryReadReceipt | undefined> {
  if (!taskRunId) return undefined;
  if (!safeId(userId) || !safeId(taskRunId)) throw new Error('invalid ontology query receipt owner or turn');
  if (executionId !== undefined && !safeId(executionId)) throw new Error('invalid ontology query receipt execution');
  if (refs.length > 150) throw new Error('ontology query receipt exceeds result limit');
  const unique = new Map<string, OntologyQueryReadRef>();
  for (const raw of refs) {
    const ref = validateRef(raw);
    unique.set(`${ref.moduleId}:${ref.recordId}:${ref.recordVersion}`, ref);
  }
  if (!unique.size) return undefined;
  const receipt: OntologyQueryReadReceipt = {
    schemaVersion: 1, ownerId: userId, id: `ontread-${genId12()}`, taskRunId,
    ...(executionId ? { executionId } : {}),
    status: 'result_produced', recordRefs: [...unique.values()], createdAt: new Date().toISOString(),
  };
  await appendRecallJsonlRecord(userId, 'ontology-query-receipts', 'events', receipt);
  return receipt;
}

export interface OntologyQueryEmptyReceipt extends RecallJsonRecord {
  schemaVersion: 1;
  taskRunId: string;
  status: 'empty_result';
  query: string;
  returned: 0;
  scopeExcludedCount: number;
  createdAt: string;
}

/** 查过但为空：留一次尝试回执，让 `checked_empty` 可核对，而不是只凭自述。 */
export async function recordOntologyQueryEmptyResult(
  userId: string,
  taskRunId: string | undefined,
  input: { query: string; scopeExcludedCount?: number },
): Promise<OntologyQueryEmptyReceipt | undefined> {
  if (!taskRunId) return undefined;
  if (!safeId(userId) || !safeId(taskRunId)) throw new Error('invalid ontology query attempt owner or turn');
  const query = String(input.query || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!query) throw new Error('invalid ontology query attempt query');
  const scopeExcludedCount = Number.isSafeInteger(input.scopeExcludedCount) && Number(input.scopeExcludedCount) > 0
    ? Number(input.scopeExcludedCount) : 0;
  const receipt: OntologyQueryEmptyReceipt = {
    schemaVersion: 1, ownerId: userId, id: `ontempty-${genId12()}`, taskRunId,
    status: 'empty_result', query, returned: 0, scopeExcludedCount,
    createdAt: new Date().toISOString(),
  };
  await appendRecallJsonlRecord(userId, 'ontology-query-attempts', 'events', receipt);
  return receipt;
}

export async function listOntologyQueryEmptyResults(
  userId: string,
  taskRunId: string,
): Promise<OntologyQueryEmptyReceipt[]> {
  if (!safeId(userId) || !safeId(taskRunId)) throw new Error('invalid ontology query attempt reference');
  return (await loadOntologyQueryEmptyResults(userId)).filter(row => row.taskRunId === taskRunId);
}

async function loadOntologyQueryEmptyResults(userId: string): Promise<OntologyQueryEmptyReceipt[]> {
  const values = await listRecallJsonlRecords(userId, 'ontology-query-attempts', 'events', 0);
  const output: OntologyQueryEmptyReceipt[] = [];
  for (const value of values) {
    if (value.schemaVersion !== 1 || value.ownerId !== userId || !safeId(value.taskRunId)
      || value.status !== 'empty_result' || typeof value.id !== 'string' || !/^ontempty-[A-Za-z0-9_-]{8,40}$/.test(value.id)
      || typeof value.query !== 'string' || !value.query.trim() || value.query.length > 200
      || value.returned !== 0
      || !Number.isSafeInteger(value.scopeExcludedCount) || Number(value.scopeExcludedCount) < 0
      || typeof value.createdAt !== 'string') continue;
    output.push(value as OntologyQueryEmptyReceipt);
  }
  return output;
}

/** Read validated query receipts for a turn; consumers still verify exact record versions. */
export async function listOntologyQueryReadReceipts(
  userId: string,
  taskRunId: string,
): Promise<OntologyQueryReadReceipt[]> {
  if (!safeId(userId) || !safeId(taskRunId)) throw new Error('invalid ontology query receipt reference');
  return (await loadOntologyQueryReadReceipts(userId)).filter(row => row.taskRunId === taskRunId);
}

async function loadOntologyQueryReadReceipts(userId: string): Promise<OntologyQueryReadReceipt[]> {
  const values = await listRecallJsonlRecords(userId, 'ontology-query-receipts', 'events', 0);
  const output: OntologyQueryReadReceipt[] = [];
  for (const value of values) {
    if (value.schemaVersion !== 1 || value.ownerId !== userId || !safeId(value.taskRunId)
      || value.status !== 'result_produced' || typeof value.id !== 'string' || !/^ontread-[A-Za-z0-9_-]{8,40}$/.test(value.id)
      || (value.executionId !== undefined && (typeof value.executionId !== 'string' || !safeId(value.executionId)))
      || typeof value.createdAt !== 'string' || !Array.isArray(value.recordRefs) || value.recordRefs.length > 150) continue;
    try {
      const recordRefs = value.recordRefs.map(ref => validateRef(ref as OntologyQueryReadRef));
      output.push({ ...value, recordRefs } as OntologyQueryReadReceipt);
    } catch { /* malformed historic receipt is not evidence of a readable version */ }
  }
  return output;
}

/** Invocation-owned, lazy read-only collections. No module/persistent cache;
 * callers must still apply each claim's execution/version/time constraints. */
export interface OntologyQueryReceiptReader {
  readReceipts(taskRunId: string): Promise<readonly OntologyQueryReadReceipt[]>;
  emptyResults(taskRunId: string): Promise<readonly OntologyQueryEmptyReceipt[]>;
}

export function createOntologyQueryReceiptReader(userId: string): OntologyQueryReceiptReader {
  if (!safeId(userId)) throw new Error('invalid ontology query receipt owner');
  let reads: Promise<OntologyQueryReadReceipt[]> | undefined;
  let attempts: Promise<OntologyQueryEmptyReceipt[]> | undefined;
  return {
    async readReceipts(taskRunId) {
      if (!safeId(taskRunId)) throw new Error('invalid ontology query receipt reference');
      reads ??= loadOntologyQueryReadReceipts(userId);
      return (await reads).filter(row => row.taskRunId === taskRunId);
    },
    async emptyResults(taskRunId) {
      if (!safeId(taskRunId)) throw new Error('invalid ontology query attempt reference');
      attempts ??= loadOntologyQueryEmptyResults(userId);
      return (await attempts).filter(row => row.taskRunId === taskRunId);
    },
  };
}
