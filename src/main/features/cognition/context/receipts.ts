/** Append-only trace receipts for unified cognition context turns.
 *  These receipts intentionally store IDs, hashes, citations and degradation
 *  codes. They never store the raw prompt, model output, KB chunk text,
 *  ontology statements or KSTAR asset statements. */

import { createHash } from 'node:crypto';
import { nowIso, safeId } from '../../../storage';
import { appendRecallJsonlRecord, listRecallJsonlRecords } from '../../recall/store';
import type { RecallJsonRecord } from '../../recall/types';
import type { UnifiedCognitionContextPacket } from './types';

export type CognitionContextTraceEntry = 'kbqa_agent' | 'kbqa_strict' | 'core_agent';
export type CognitionContextTraceEventType =
  | 'context_built'
  | 'answer_verified'
  | 'answer_failed';

export interface CognitionContextTraceReceipt extends RecallJsonRecord {
  schemaVersion: 1;
  traceId: string;
  taskRunId: string;
  entry: CognitionContextTraceEntry;
  mode: string;
  eventType: CognitionContextTraceEventType;
  queryHash: string;
  contextRefs: {
    kb: string[];
    ontology: string[];
    kstar: string[];
    mathGraph: string[];
  };
  receiptIds: {
    readReceiptIds: string[];
    injectionReceiptIds: string[];
    graphReadReceiptIds: string[];
  };
  degradation: {
    kb?: string;
    ontology?: string;
    kstar?: string;
    mathGraph?: string;
  };
  verification?: {
    status: string;
    hallucinatedCitations: string[];
    unsupportedSourceTypes: string[];
  };
  outputHash?: string;
  latencyMs?: number;
  tokenCost?: number;
  createdAt: string;
}

export interface RecordCognitionContextTraceInput {
  userId: string;
  traceId: string;
  taskRunId: string;
  entry: CognitionContextTraceEntry;
  mode: string;
  eventType: CognitionContextTraceEventType;
  query: string;
  packet: UnifiedCognitionContextPacket;
  verification?: CognitionContextTraceReceipt['verification'];
  outputHash?: string;
  latencyMs?: number;
  tokenCost?: number;
}

const TRACE_EVENT_TYPES = new Set<CognitionContextTraceEventType>([
  'context_built', 'answer_verified', 'answer_failed',
]);

function queryHash(query: string): string {
  return createHash('sha256').update(String(query ?? '')).digest('hex').slice(0, 32);
}

function traceEventId(input: RecordCognitionContextTraceInput): string {
  return `ctxtrace-${createHash('sha256').update([
    input.traceId,
    input.eventType,
    input.outputHash ?? '',
  ].join('\u0000')).digest('hex').slice(0, 24)}`;
}

function asTraceReceipt(userId: string, value: RecallJsonRecord): CognitionContextTraceReceipt {
  if (
    value.schemaVersion !== 1
    || value.ownerId !== userId
    || typeof value.id !== 'string'
    || !value.id.startsWith('ctxtrace-')
    || typeof value.traceId !== 'string'
    || !value.traceId
    || typeof value.taskRunId !== 'string'
    || !safeId(value.taskRunId)
    || !TRACE_EVENT_TYPES.has(value.eventType as CognitionContextTraceEventType)
    || typeof value.queryHash !== 'string'
    || !value.queryHash
  ) throw new Error('malformed cognition context trace receipt');
  return value as CognitionContextTraceReceipt;
}

export async function recordCognitionContextTrace(
  userId: string,
  input: RecordCognitionContextTraceInput,
): Promise<CognitionContextTraceReceipt> {
  if (!safeId(userId)) throw new Error('invalid cognition context trace owner');
  if (!input.traceId?.trim()) throw new Error('cognition context traceId is required');
  if (!safeId(input.taskRunId)) throw new Error('invalid cognition context trace taskRunId');
  if (!TRACE_EVENT_TYPES.has(input.eventType)) throw new Error('invalid cognition context trace event type');
  const packet = input.packet;
  if (packet.userId !== userId) throw new Error('cognition context trace packet owner mismatch');
  const id = traceEventId(input);
  const existing = (await listCognitionContextTraces(userId, input.taskRunId))
    .find(row => row.id === id);
  if (existing) return existing;
  const receipt: CognitionContextTraceReceipt = {
    schemaVersion: 1,
    ownerId: userId,
    id,
    traceId: input.traceId,
    taskRunId: input.taskRunId,
    entry: input.entry,
    mode: input.mode,
    eventType: input.eventType,
    queryHash: queryHash(input.query),
    contextRefs: {
      kb: packet.citations.kb,
      ontology: packet.citations.ontology,
      kstar: packet.citations.kstar,
      mathGraph: packet.citations.mathGraph ?? [],
    },
    receiptIds: {
      readReceiptIds: packet.receipts.readReceiptIds,
      injectionReceiptIds: packet.receipts.injectionReceiptIds,
      graphReadReceiptIds: packet.receipts.graphReadReceiptIds ?? [],
    },
    degradation: { ...packet.degradation },
    ...(input.verification ? { verification: input.verification } : {}),
    ...(input.outputHash ? { outputHash: input.outputHash } : {}),
    ...(input.latencyMs !== undefined ? { latencyMs: Math.max(0, Math.round(input.latencyMs)) } : {}),
    ...(input.tokenCost !== undefined ? { tokenCost: Math.max(0, Math.round(input.tokenCost)) } : {}),
    createdAt: nowIso(),
  };
  await appendRecallJsonlRecord(userId, 'cognition-context-traces', 'events', receipt);
  return receipt;
}

export async function listCognitionContextTraces(
  userId: string,
  taskRunId?: string,
): Promise<CognitionContextTraceReceipt[]> {
  if (!safeId(userId)) throw new Error('invalid cognition context trace owner');
  if (taskRunId !== undefined && !safeId(taskRunId)) {
    throw new Error('invalid cognition context trace taskRunId');
  }
  const rows = (await listRecallJsonlRecords(
    userId,
    'cognition-context-traces',
    'events',
    0,
  )).map(row => asTraceReceipt(userId, row));
  const latest = new Map(rows.map(row => [row.id, row]));
  return [...latest.values()]
    .filter(row => taskRunId === undefined || row.taskRunId === taskRunId)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}
