import { readOntologyDocument } from '../ontology/service';
import type { OntologyDocument, OntologyRecord } from '../ontology/model';
import type { CognitionProposal } from './types';

export interface ScanProposalChange {
  key: string;
  before: string;
  after: string;
}

export interface ScanProposalField {
  key: string;
  value: string;
}

export interface ScanProposalEvidence {
  reviews: number;
  conversations: number;
  structural: number;
}

/** One cited evidence item, kept raw so the renderer owns the wording. */
export interface ScanProposalEvidenceItem {
  kind: 'review' | 'conversation';
  outcome: string;
  attribution: string;
  confidence: number | null;
  title: string;
  turns: number | null;
  text: string;
}

export interface ScanProposalView {
  action: CognitionProposal['action'];
  targetKind: 'ontology' | 'skill' | null;
  targetRecordKind: string;
  targetTitle: string;
  targetVersion: number | null;
  /** 认知资产列表里的目标 id；技能资产投影带 `skill-` 前缀，与技能自身 id 不同。 */
  assetId: string;
  moduleTitle: string;
  mergeIntoTitle: string;
  mergeIntoVersion: number | null;
  changes: ScanProposalChange[];
  createFields: ScanProposalField[];
  reason: string;
  evidence: ScanProposalEvidence;
  evidenceItems: ScanProposalEvidenceItem[];
}

function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map((entry) => text(entry)).filter(Boolean).join('、');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function effectText(effect: unknown): string {
  if (!effect || typeof effect !== 'object') return '';
  const row = effect as Record<string, unknown>;
  const kind = String(row.kind || '');
  if (kind === 'note') return '';
  if (kind === 'required_section') return String(row.name || '');
  if (kind === 'choice') return [row.key, row.value].filter(Boolean).join(' = ');
  if (kind === 'include_recipient') return String(row.entityId || '');
  return text(effect);
}

function recordTitle(doc: OntologyDocument, record: OntologyRecord | undefined): string {
  if (!record) return '';
  if (record.kind === 'rule' || record.kind === 'module' || record.kind === 'definition' || record.kind === 'entity') {
    return record.name;
  }
  if (record.kind === 'assertion') {
    const subject = doc.records[record.subjectId];
    const definition = doc.records[record.definitionId];
    return [subject?.kind === 'entity' ? subject.name : record.subjectId,
      definition?.kind === 'definition' ? definition.name : record.definitionId].filter(Boolean).join(' · ');
  }
  return record.id;
}

function moduleTitle(doc: OntologyDocument | null, moduleId: string): string {
  if (!doc || !moduleId) return '';
  const module = doc.records[moduleId];
  return module?.kind === 'module' ? module.name : moduleId;
}

function ontologyChanges(doc: OntologyDocument | null, proposal: CognitionProposal): ScanProposalChange[] {
  const record = doc && proposal.target ? doc.records[proposal.target.id] : undefined;
  return Object.entries(proposal.patch || {}).map(([key, after]) => ({
    key,
    before: record ? text((record as unknown as Record<string, unknown>)[key]) : '',
    after: text(after),
  }));
}

function skillChanges(proposal: CognitionProposal): ScanProposalChange[] {
  const patch = proposal.skillPatch;
  if (!patch) return [];
  const after = patch.replace ?? patch.content ?? '';
  if (!patch.find && !after) return [];
  return [{ key: 'body', before: text(patch.find), after: text(after) }];
}

function createFields(doc: OntologyDocument | null, proposal: CognitionProposal): ScanProposalField[] {
  const record = (proposal.createRecord || {}) as Record<string, unknown>;
  const fields: ScanProposalField[] = [];
  const push = (key: string, value: unknown) => {
    const rendered = text(value);
    if (rendered) fields.push({ key, value: rendered });
  };
  const kind = String(record.kind || '');
  const moduleId = String(record.moduleId || '');
  const module = moduleTitle(doc, moduleId);
  if (kind === 'rule') {
    push('name', record.name);
    push('module', module);
    push('requirement', record.requirement);
    push('condition', record.condition);
    push('exception', record.exception);
    push('strength', record.strength);
    push('effect', effectText(record.effect));
    push('access', record.access);
  } else if (kind === 'entity') {
    const type = doc && typeof record.typeId === 'string' ? doc.records[record.typeId] : undefined;
    push('name', record.name);
    push('module', module);
    push('type', type?.kind === 'definition' ? type.name : record.typeId);
    push('description', record.description);
    push('aliases', record.aliases);
  } else if (kind === 'assertion') {
    const subject = doc && typeof record.subjectId === 'string' ? doc.records[record.subjectId] : undefined;
    const definition = doc && typeof record.definitionId === 'string' ? doc.records[record.definitionId] : undefined;
    const object = record.object as Record<string, unknown> | undefined;
    push('subject', subject?.kind === 'entity' ? subject.name : record.subjectId);
    push('definition', definition?.kind === 'definition' ? definition.name : record.definitionId);
    push('value', object?.kind === 'literal' ? object.value : object?.id);
    push('module', module);
  } else if (kind === 'skill') {
    push('name', record.name);
    push('description', record.description);
    push('body', record.body);
  }
  return fields;
}

function createTitle(doc: OntologyDocument | null, proposal: CognitionProposal): string {
  const record = (proposal.createRecord || {}) as Record<string, unknown>;
  if (record.kind === 'assertion') {
    const subject = doc && typeof record.subjectId === 'string' ? doc.records[record.subjectId] : undefined;
    const definition = doc && typeof record.definitionId === 'string' ? doc.records[record.definitionId] : undefined;
    return [subject?.kind === 'entity' ? subject.name : record.subjectId,
      definition?.kind === 'definition' ? definition.name : record.definitionId].filter(Boolean).join(' · ');
  }
  return String(record.name || '');
}

function evidenceCounts(proposal: CognitionProposal): ScanProposalEvidence {
  const counts: ScanProposalEvidence = { reviews: 0, conversations: 0, structural: 0 };
  for (const label of proposal.evidenceLabels || []) {
    if (String(label).startsWith('review:')) counts.reviews += 1;
    else if (String(label).startsWith('conversation:')) counts.conversations += 1;
    else if (String(label).startsWith('structural:')) counts.structural += 1;
  }
  return counts;
}

export function describeScanProposal(userId: string, proposal: CognitionProposal): ScanProposalView {
  let doc: OntologyDocument | null = null;
  try {
    doc = readOntologyDocument(userId);
  } catch {
    doc = null;
  }
  const record = doc && proposal.target?.kind === 'ontology' ? doc.records[proposal.target.id] : undefined;
  const targetKind = proposal.target?.kind === 'skill' ? 'skill' : proposal.target?.kind === 'ontology' ? 'ontology' : null;
  const changes = proposal.action === 'modify'
    ? (targetKind === 'skill' ? skillChanges(proposal) : ontologyChanges(doc, proposal))
    : proposal.action === 'merge' && targetKind === 'skill' ? skillChanges(proposal) : [];
  return {
    action: proposal.action,
    targetKind,
    targetRecordKind: targetKind === 'skill' ? 'skill' : String(record?.kind || proposal.createRecord?.kind || ''),
    targetTitle: targetKind === 'skill' ? String(proposal.target?.title || '')
      : proposal.action === 'create' ? createTitle(doc, proposal)
        : recordTitle(doc, record) || String(proposal.target?.title || ''),
    targetVersion: proposal.targetVersion ?? proposal.target?.version ?? null,
    assetId: targetKind === 'skill' ? `skill-${String(proposal.target?.id || '')}` : String(proposal.target?.id || ''),
    moduleTitle: targetKind === 'ontology' && record && 'moduleId' in record
      ? moduleTitle(doc, String((record as { moduleId?: string }).moduleId || ''))
      : typeof proposal.createRecord?.moduleId === 'string' ? moduleTitle(doc, proposal.createRecord.moduleId) : '',
    mergeIntoTitle: String(proposal.mergeInto?.title || ''),
    mergeIntoVersion: proposal.mergeIntoVersion ?? proposal.mergeInto?.version ?? null,
    changes,
    createFields: proposal.action === 'create' ? createFields(doc, proposal) : [],
    reason: String(proposal.summary || ''),
    evidence: evidenceCounts(proposal),
    evidenceItems: (proposal.evidenceDetails || [])
      .filter((item) => item.kind === 'review' || item.kind === 'conversation')
      .map((item) => ({
        kind: item.kind as 'review' | 'conversation',
        outcome: item.outcome || '',
        attribution: item.attribution || '',
        confidence: typeof item.confidence === 'number' ? item.confidence : null,
        title: item.title || '',
        turns: typeof item.turns === 'number' ? item.turns : null,
        text: item.text || '',
      })),
  };
}
