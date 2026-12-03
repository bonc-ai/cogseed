/**
 * Host-registered evidence selectors over the observation ledger (P2).
 *
 * `forecast-evaluator.ts` must never evaluate arbitrary model expressions: it
 * only reads a selector the host registered. This module defines the first,
 * deliberately small registry and derives its values from the append-only
 * observation log the host wrote itself.
 *
 * Selectors (coarse on purpose — the registry grows only with a host verifier):
 * - `run.actions.count`      distinct actions observed (intent and/or settled)
 * - `run.observations.settled` settled/verified observations
 * - `run.tool.receipts`      settled/verified observations carrying a receipt
 * - `run.tool.errors`        settled observations whose outcome is `error`
 * - `run.tool.unresolved`    true when a side effect has no closing receipt
 * - `run.write_receipts`     successful write/edit receipts (deliverable proof)
 *
 * Every record is marked authoritative because the host wrote it; a missing
 * ledger is `present: false`, never a fabricated zero.
 */

import type { EvidenceMap, EvidenceRecord } from './forecast-evaluator';
import type { ObservationEnvelope } from './execution-contract';
import { hasUnresolvedSideEffect } from './observation-service';

export const HOST_EVIDENCE_SELECTORS = Object.freeze([
  'run.actions.count',
  'run.observations.settled',
  'run.tool.receipts',
  'run.tool.errors',
  'run.tool.unresolved',
  'run.write_receipts',
]);

function countRecord(value: number): EvidenceRecord {
  return { present: true, value, unit: 'count', source: 'tool_receipt', authoritative: true };
}

export function buildObservationEvidence(
  observations: readonly ObservationEnvelope[] | undefined | null,
): EvidenceMap {
  const map = new Map<string, EvidenceRecord>();
  if (!Array.isArray(observations)) return map;
  const actions = new Set(observations.map(item => item.actionRef));
  const closed = observations.filter(item => item.kind === 'settled' || item.kind === 'verified');
  map.set('run.actions.count', countRecord(actions.size));
  map.set('run.observations.settled', countRecord(closed.length));
  map.set('run.tool.receipts', countRecord(closed.filter(item => Boolean(item.receiptRef)).length));
  map.set('run.tool.errors', countRecord(closed.filter(item => item.outcome === 'error').length));
  const writeReceipts = closed.filter(item => item.outcome === 'ok'
    && (item.evidenceRefs || []).some(ref => ref === 'tool:write_file' || ref === 'tool:edit_file'));
  map.set('run.write_receipts', countRecord(writeReceipts.length));
  map.set('run.tool.unresolved', {
    present: true,
    value: hasUnresolvedSideEffect(observations),
    unit: 'boolean',
    source: 'tool_receipt',
    authoritative: true,
  });
  return map;
}
