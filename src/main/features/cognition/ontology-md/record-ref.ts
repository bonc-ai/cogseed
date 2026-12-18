/**
 * Resolve `ONTOLOGY.md` references (`md-rule:<doc>:<title|anchorId>`, `md:<doc>`, or bare docId)
 * and strip optional `<module>/` citation prefixes.
 */
import { OntologyError } from '../ontology-primitives';
import type { OntologyMdTaskScope } from './task-scope';
import { isOntologyMdRefId, parseMdRecordRef, safeMdReadRefId } from './ref-id';
import { readOntologyMd } from './store';

export function stripOntologyModulePrefix(value: string): string {
  return String(value || '').replace(/^[A-Za-z0-9_-]+\//, '').trim();
}

function tryReadOntologyMd(userId: string, id: string) {
  try {
    return readOntologyMd(userId, id);
  } catch {
    return null;
  }
}

export async function resolveOntologyRecordRefForUser(
  userId: string,
  raw: string,
): Promise<{ recordId: string; moduleId?: string; via: 'exact' | 'scoped' | 'alias' }> {
  const text = String(raw || '').trim();
  if (!text) throw new OntologyError('invalid_input', 'recordId 不能为空');

  const stripped = stripOntologyModulePrefix(text);
  const candidates = stripped !== text ? [text, stripped] : [text];
  for (const candidate of candidates) {
    const typed = /^md-(rule|entity|concept):([A-Za-z0-9_-]{1,120}):(.+)$/.exec(candidate);
    if (typed) {
      const kind = typed[1] as 'rule' | 'entity' | 'concept';
      const docId = typed[2];
      const target = typed[3].trim();
      const mdDoc = tryReadOntologyMd(userId, docId);
      if (mdDoc) {
        let anchorId: string | undefined;
        let label = target;
        if (kind === 'rule') {
          const hit = mdDoc.parsed.rules.find((r) => (r.anchorId && r.anchorId === target) || r.title.trim() === target);
          if (hit) { anchorId = hit.anchorId; label = hit.title; }
        } else if (kind === 'entity') {
          const hit = mdDoc.parsed.entities.find((e) => (e.anchorId && e.anchorId === target) || e.name.trim() === target);
          if (hit) { anchorId = hit.anchorId; label = hit.name; }
        } else {
          const hit = mdDoc.parsed.concepts.find((c) => (c.anchorId && c.anchorId === target) || c.name.trim() === target);
          if (hit) { anchorId = hit.anchorId; label = hit.name; }
        }
        return {
          recordId: safeMdReadRefId(kind, docId, label, anchorId),
          moduleId: docId,
          via: stripped !== text && candidate === stripped ? 'scoped' : 'exact',
        };
      }
    }
    const docRef = /^md:([A-Za-z0-9_-]{1,120})$/.exec(candidate);
    if (docRef && tryReadOntologyMd(userId, docRef[1])) {
      return {
        recordId: `md:${docRef[1]}`,
        moduleId: docRef[1],
        via: stripped !== text && candidate === stripped ? 'scoped' : 'exact',
      };
    }
  }

  const bareDocId = text === 'mod-personal' ? 'personal' : text.replace(/^mod-/, '');
  const mdDoc = tryReadOntologyMd(userId, text) || tryReadOntologyMd(userId, bareDocId);
  if (mdDoc) {
    return { recordId: `md:${mdDoc.id}`, moduleId: mdDoc.id, via: 'exact' };
  }

  throw new OntologyError('not_found', '该记录当前不存在或不可读取；可用主题查询或资产 id 再试。');
}

/** The generic resolver tolerates a missing title. A reusable grant must resolve
 * unambiguously both as entered and under the canonical ID used on future reads. */
export async function resolveVisibleMdRule(
  userId: string, raw: string, scope: OntologyMdTaskScope,
): Promise<string | undefined> {
  const ref = isOntologyMdRefId(raw) && parseMdRecordRef(raw);
  if (!ref || ref.kind !== 'rule' || raw !== raw.trim()) return;
  const { ontologyMdVisibleToTask } = await import('./standing');
  const resolved = await resolveOntologyRecordRefForUser(userId, raw).catch(() => undefined);
  const canonical = resolved && parseMdRecordRef(resolved.recordId);
  if (!resolved || canonical?.kind !== 'rule' || canonical.docId !== ref.docId) return;
  const doc = tryReadOntologyMd(userId, ref.docId);
  if (!doc || !ontologyMdVisibleToTask(doc.parsed.meta, scope)) return;
  const matches = (label: string) => doc.parsed.rules.filter(rule => rule.anchorId === label || rule.title.trim() === label);
  const entered = matches(ref.label);
  const stored = matches(canonical.label);
  if (entered.length !== 1 || stored.length !== 1 || entered[0] !== stored[0]) return;
  return resolved.recordId;
}
