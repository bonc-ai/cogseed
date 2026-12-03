import { OntologyError, validateOntologyRecord, type OntologyRecord } from '../ontology/model';

const LIST_PATCH_FIELDS = new Set(['applicableWhen', 'forbiddenWhen', 'aliases']);

function normalizeList(value: unknown): unknown {
  if (typeof value === 'string') {
    const text = value.replace(/\s+/g, ' ').trim();
    return text ? [text] : [];
  }
  if (!Array.isArray(value)) return value;
  return value
    .map(entry => (typeof entry === 'string' ? entry.replace(/\s+/g, ' ').trim() : entry))
    .filter(entry => entry !== '');
}

export function normalizeOntologyPatch(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...patch };
  for (const key of LIST_PATCH_FIELDS) {
    if (Object.hasOwn(out, key)) out[key] = normalizeList(out[key]);
  }
  return out;
}

export interface OntologyPatchIssue {
  path: string;
  message: string;
}

export function validateOntologyPatch(
  record: OntologyRecord,
  patch: Record<string, unknown>,
): { ok: true } | { ok: false; issues: OntologyPatchIssue[] } {
  try {
    validateOntologyRecord({ ...record, ...patch });
    return { ok: true };
  } catch (error) {
    const raw = error instanceof OntologyError && Array.isArray(error.details.issues)
      ? error.details.issues
      : [];
    const issues = raw
      .filter((issue): issue is Record<string, unknown> => Boolean(issue) && typeof issue === 'object')
      .map(issue => ({ path: String(issue.path ?? ''), message: String(issue.message ?? '') }));
    return { ok: false, issues };
  }
}