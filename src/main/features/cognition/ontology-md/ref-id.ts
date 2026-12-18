/**
 * Shared identity helpers for Markdown-first ontology records.
 *
 * - `safeMdReadRefId` builds the single canonical `md-rule|md-entity|md-concept` id used by
 *   read receipts, citations, rule pointers, L1 standing items, and KSTAR observation, falling
 *   back to the document id (`md:<docId>`) when a title cannot form a valid receipt id.
 * - `mdCitationMarker` renders the `[[ontology:<docId>/<recordId>@<version>]]` marker the model
 *   copies into answers so usage receipts can be finalized.
 * - `mdRecordFingerprint` hashes one record's semantic content so observation can tell whether a
 *   later document version still carries the exact same rule/entity/concept.
 *
 * Zero runtime imports from `standing.ts` / `query.ts` to avoid cycles.
 */
import { createHash } from 'node:crypto';
import { parseOntologyMd, type ParsedOntologyMd } from './model';

export const MD_RECORD_REF_RE = /^md(?:-(?:rule|entity|concept))?:[A-Za-z0-9_-]{1,120}(?::[^\u0000-\u001f\u007f/\\@[\]]{1,160})?$/;

export function isOntologyMdRefId(value: unknown): value is string {
  return typeof value === 'string' && MD_RECORD_REF_RE.test(value);
}

/** Only a complete, canonical entity reference can identify a body read. */
export function isMdEntityReadRefId(value: unknown): value is string {
  if (!isOntologyMdRefId(value)) return false;
  const ref = parseMdRecordRef(value);
  return ref?.kind === 'entity' && !!ref.label && value === `md-entity:${ref.docId}:${ref.label}`;
}

export type MdRecordKind = 'rule' | 'entity' | 'concept';

export function safeMdReadRefId(
  kind: MdRecordKind,
  docId: string,
  label: string,
  anchorId?: string,
): string {
  const cleanAnchor = String(anchorId || '').trim();
  if (cleanAnchor) {
    const anchoredCandidate = `md-${kind}:${docId}:${cleanAnchor}`;
    if (MD_RECORD_REF_RE.test(anchoredCandidate)) return anchoredCandidate;
  }
  const cleanLabel = String(label || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (cleanLabel) {
    const candidate = `md-${kind}:${docId}:${cleanLabel}`;
    if (isOntologyMdRefId(candidate)) return candidate;
  }
  return `md:${docId}`;
}

export function mdCitationMarker(docId: string, recordId: string, version: number): string {
  return `[[ontology:${docId}/${recordId}@${Math.max(1, Math.trunc(version || 1))}]]`;
}

export function parseMdRecordRef(recordId: string): { kind: MdRecordKind; docId: string; label: string } | null {
  const m = /^md-(rule|entity|concept):([A-Za-z0-9_-]{1,120}):(.+)$/.exec(String(recordId || ''));
  if (!m) return null;
  return { kind: m[1] as MdRecordKind, docId: m[2], label: m[3].trim() };
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
}

/** Content fingerprint of one record inside a parsed document; `undefined` when absent. */
export function mdRecordFingerprintIn(parsed: ParsedOntologyMd, recordId: string): string | undefined {
  const ref = parseMdRecordRef(recordId);
  if (!ref) return undefined;
  if (ref.kind === 'rule') {
    const rule = parsed.rules.find((r) => (r.anchorId && r.anchorId === ref.label) || r.title.trim() === ref.label);
    if (!rule) return undefined;
    // When identified by stable anchorId, polishing the rule heading keeps observation intact.
    const byAnchor = Boolean(rule.anchorId && rule.anchorId === ref.label);
    return byAnchor
      ? digest(['rule-anchored', rule.condition.trim(), rule.body.trim(), (rule.exception || '').trim()])
      : digest(['rule', rule.title.trim(), rule.condition.trim(), rule.body.trim(), (rule.exception || '').trim()]);
  }
  if (ref.kind === 'entity') {
    const ent = parsed.entities.find((e) => (e.anchorId && e.anchorId === ref.label) || e.name.trim() === ref.label);
    if (!ent) return undefined;
    const byAnchor = Boolean(ent.anchorId && ent.anchorId === ref.label);
    return digest([
      byAnchor ? 'entity-anchored' : 'entity',
      ...(byAnchor ? [] : [ent.name.trim()]),
      ent.entityType || '',
      ent.summary || '',
      ent.relations.map((r) => [r.predicate, r.target, r.status || '']),
      ent.facts.map((f) => [f.key, f.value, f.status || '']),
    ]);
  }
  const concept = parsed.concepts.find((c) => (c.anchorId && c.anchorId === ref.label) || c.name.trim() === ref.label);
  if (!concept) return undefined;
  const byAnchor = Boolean(concept.anchorId && concept.anchorId === ref.label);
  return byAnchor
    ? digest(['concept-anchored', concept.description.trim(), (concept.boundary || '').trim()])
    : digest(['concept', concept.name.trim(), concept.description.trim(), (concept.boundary || '').trim()]);
}

export function mdRecordFingerprintInRaw(raw: string, docId: string, recordId: string): string | undefined {
  try {
    return mdRecordFingerprintIn(parseOntologyMd(raw, docId), recordId);
  } catch {
    return undefined;
  }
}
