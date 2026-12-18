/** Observation logs have no owner field. The account importer must separately
 * verify their Runtime task/session and any persisted instance. This reader
 * never activates an execution, replays a tool or invents missing outcomes. */
import { createHash } from 'node:crypto';
import { observationIdFor, validateObservationEnvelope } from '../kstar/execution-contract';

export interface MigrationObservationStream {
  taskId: string;
  runId: string;
  traceId: string;
  bytes: Buffer;
  damaged: number[];
  orderedDigest: string;
}

type ObservationFailure = 'kstar-observation-empty' | 'kstar-observation-identity' | 'kstar-observation-conflict';

/** Keep the first original line for each id, in append order. Torn rows are
 * located by the source hash and one-based line number in the journal, never
 * copied into logs. Conflicting identities block the entire instance. */
export function readMigrationObservations(instanceId: string, bytes: Buffer): MigrationObservationStream | ObservationFailure {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const damaged: number[] = [];
  const rows: Buffer[] = [];
  const seen = new Map<string, string>();
  let binding: Pick<MigrationObservationStream, 'taskId' | 'traceId' | 'runId'> | undefined;
  let end: number;
  for (let start = 0, line = 1; start < bytes.length; start = end + 1, line++) {
    end = bytes.indexOf(10, start);
    if (end < 0) end = bytes.length;
    let row: { id?: unknown; observation?: unknown };
    try {
      const text = decoder.decode(bytes.subarray(start, end));
      if (!text.trim()) continue;
      row = JSON.parse(text);
    } catch {
      damaged.push(line);
      continue;
    }
    const parsed = validateObservationEnvelope(row?.observation);
    if (!parsed.ok || Object.keys(row).length !== 2) {
      damaged.push(line);
      continue;
    }
    const fact = parsed.value;
    if (row.id !== fact.observationId || fact.instanceId !== instanceId
      || !Number.isSafeInteger(fact.sequence) || observationIdFor(fact) !== row.id) {
      return 'kstar-observation-identity';
    }
    const body = JSON.stringify(fact);
    if (seen.has(row.id)) {
      if (seen.get(row.id) !== body) return 'kstar-observation-conflict';
      continue;
    }
    binding ??= { taskId: fact.taskId, traceId: fact.traceId, runId: fact.runId };
    if (fact.taskId !== binding.taskId || fact.traceId !== binding.traceId || fact.runId !== binding.runId) {
      return 'kstar-observation-identity';
    }
    seen.set(row.id, body);
    rows.push(bytes.subarray(start, end + 1));
  }
  if (!binding) return 'kstar-observation-empty';
  // A complete JSON value at EOF still needs a delimiter before later appends.
  if (rows.at(-1)!.at(-1) !== 10) rows.push(Buffer.from('\n'));
  const digest = createHash('sha256');
  for (const body of seen.values()) digest.update(body).update('\n');
  return { ...binding, bytes: Buffer.concat(rows), damaged, orderedDigest: digest.digest('hex') };
}

// Tolerate physical differences (key order, line endings), never additional,
// missing, reordered, duplicated or damaged records in an existing target.
export function matchesObservationStream(instanceId: string, source: MigrationObservationStream, targetBytes: Buffer): boolean {
  if (source.bytes.equals(targetBytes)) return true;
  const target = readMigrationObservations(instanceId, targetBytes);
  return typeof target !== 'string' && !target.damaged.length && target.bytes.equals(targetBytes)
    && source.orderedDigest === target.orderedDigest;
}
