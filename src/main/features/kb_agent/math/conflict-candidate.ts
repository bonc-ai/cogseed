import { createHash } from 'node:crypto';

export interface MathConflictCandidateInput {
  key: string;
  state: 'potential' | 'confirmed';
  values: string[];
  sources: Array<{
    value: string;
    match: string;
    recordId: string;
    moduleId: string;
    version: number;
    sourceKind: string;
  }>;
  omittedSourceCount?: number;
  recommendation?: 'review_sources' | 'confirm_sources';
}

export interface MathConflictCandidateDraft {
  schemaVersion: 1;
  id: string;
  kind: 'conflict';
  status: 'draft';
  proposedTarget: 'ontology';
  statement: string;
  values: string[];
  sources: MathConflictCandidateInput['sources'];
  recommendation: 'review_sources' | 'confirm_sources';
  evidenceRefs: string[];
  createdAt: string;
}

function bounded(value: unknown, max: number): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Build a review-only conflict candidate draft. Persistence remains in M5's
 *  governed candidate service so this path cannot bypass source/provenance gates. */
export function buildMathConflictCandidateDraft(
  input: MathConflictCandidateInput,
  now = new Date(),
): MathConflictCandidateDraft {
  const key = bounded(input.key, 300);
  const values = [...new Set((input.values || []).map(value => bounded(value, 1_000)).filter(Boolean))].slice(0, 10);
  const sources = (input.sources || []).slice(0, 10).map(source => ({
    value: bounded(source.value, 1_000),
    match: bounded(source.match, 200),
    recordId: bounded(source.recordId, 160),
    moduleId: bounded(source.moduleId, 160),
    version: Number.isSafeInteger(source.version) && source.version > 0 ? source.version : 1,
    sourceKind: bounded(source.sourceKind, 40),
  })).filter(source => source.recordId && source.moduleId);
  if (!key || values.length < 2 || !sources.length) throw new Error('invalid math conflict candidate input');
  const id = `math-conflict-${createHash('sha256')
    .update([key, ...values].join('\u0000'))
    .digest('hex')
    .slice(0, 24)}`;
  return {
    schemaVersion: 1,
    id,
    kind: 'conflict',
    status: 'draft',
    proposedTarget: 'ontology',
    statement: `本体冲突待核对：${values.join(' ↔ ')}`,
    values,
    sources,
    recommendation: input.recommendation === 'confirm_sources' ? 'confirm_sources' : 'review_sources',
    evidenceRefs: [...new Set(sources.map(source => `ontology:${source.moduleId}/${source.recordId}@${source.version}`))],
    createdAt: now.toISOString(),
  };
}
