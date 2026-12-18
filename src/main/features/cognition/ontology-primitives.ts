/** Neutral format-agnostic ontology primitives shared across ONTOLOGY.md, Harness, runtime tools, and legacy compat. */

export class OntologyError extends Error {
  constructor(public code: string, message: string, public details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'OntologyError';
  }
}

export function isCalendarDate(value: string, precision: 'day' | 'month' = 'day'): boolean {
  const pattern = precision === 'day' ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}$/;
  if (!pattern.test(value) || value.slice(0, 4) === '0000') return false;
  const normalized = precision === 'month' ? value + '-01' : value;
  const date = new Date(normalized + 'T00:00:00Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === normalized;
}

const ONTOLOGY_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);

export function validateOntologyId(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.length < 1
    || value.length > 160
    || !ONTOLOGY_ID_PATTERN.test(value)
    || FORBIDDEN_IDS.has(value)
  ) {
    throw new OntologyError('invalid_input', 'invalid ontology id');
  }
  return value;
}

/** 任务侧上下文的最小结构（与 cognition_kernel 的 RecallAgentReadContextLike 同形）。 */
export interface OntologyTaskScopeContext {
  projectId?: string;
  workspaceId?: string;
}
