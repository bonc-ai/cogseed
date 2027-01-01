import type { OntologyMdDocument } from '../ontology-md/model';
import { parseMdRecordRef } from '../ontology-md/ref-id';
import { readOntologyMd } from '../ontology-md/store';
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
  sourceBotId?: string;
  sourceSpaceId?: string;
  sourceEnvelopeId?: string;
  sourceTriggerKind?: 'interactive' | 'routine' | 'delegated';
  evidenceGrade?: 'hard' | 'soft';
}

function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map((entry) => text(entry)).filter(Boolean).join('、');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function skillChanges(proposal: CognitionProposal): ScanProposalChange[] {
  if (proposal.skillPatches?.length) {
    return proposal.skillPatches.slice(0, 4).map((p) => ({
      key: p.file,
      before: text(p.find),
      after: text(p.replace ?? p.content ?? ''),
    }));
  }
  const patch = proposal.skillPatch;
  if (!patch) return [];
  const after = patch.replace ?? patch.content ?? '';
  if (!patch.find && !after) return [];
  return [{ key: 'body', before: text(patch.find), after: text(after) }];
}

function skillCreateFields(proposal: CognitionProposal): ScanProposalField[] {
  const record = (proposal.createRecord || {}) as Record<string, unknown>;
  if (record.kind !== 'skill') return [];
  const fields: ScanProposalField[] = [];
  const push = (key: string, value: unknown) => {
    const rendered = text(value);
    if (rendered) fields.push({ key, value: rendered });
  };
  push('name', record.name);
  push('description', record.description);
  push('body', record.body);
  return fields;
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

function evidenceItemsFrom(proposal: CognitionProposal): ScanProposalEvidenceItem[] {
  return (proposal.evidenceDetails || [])
    .filter((item) => item.kind === 'review' || item.kind === 'conversation')
    .map((item) => ({
      kind: item.kind as 'review' | 'conversation',
      outcome: item.outcome || '',
      attribution: item.attribution || '',
      confidence: typeof item.confidence === 'number' ? item.confidence : null,
      title: item.title || '',
      turns: typeof item.turns === 'number' ? item.turns : null,
      text: item.text || '',
    }));
}

function safeReadMdDoc(userId: string, ontologyId: string): OntologyMdDocument | null {
  try {
    return readOntologyMd(userId, ontologyId);
  } catch {
    return null;
  }
}

function describeOntologyMdPatch(
  userId: string,
  proposal: CognitionProposal,
  resolved = false,
): ScanProposalView {
  const patch = proposal.ontologyMdPatch!;
  const mdDoc = safeReadMdDoc(userId, patch.ontologyId);
  const modTitle = mdDoc?.parsed.meta.title || patch.ontologyId;
  const mut = patch.mutation;
  const parsedTarget = proposal.target?.id ? parseMdRecordRef(proposal.target.id) : null;
  const changes: ScanProposalChange[] = [];
  const fields: ScanProposalField[] = [];
  let targetRecordKind = 'rule';
  let targetTitle = String(proposal.target?.title || '');

  if (mut.kind === 'upsertRule') {
    targetRecordKind = 'rule';
    targetTitle = mut.title;
    if (resolved) {
      if (mut.previousTitle && mut.previousTitle !== mut.title) {
        changes.push({ key: 'name', before: mut.previousTitle, after: mut.title });
      } else {
        fields.push({ key: 'name', value: mut.title });
      }
      fields.push({ key: 'module', value: modTitle });
      if (mut.condition) fields.push({ key: 'condition', value: mut.condition });
      fields.push({ key: 'requirement', value: mut.body });
      if (mut.exception) fields.push({ key: 'exception', value: mut.exception });
    } else {
      const allRules = mdDoc ? mdDoc.parsed.rules : [];
      const lookup = mut.previousTitle || mut.title;
      const existing = allRules.find(
        (r) => r.title === lookup || (parsedTarget?.label && r.anchorId === parsedTarget.label),
      );
      if (existing) {
        if (existing.title !== mut.title) changes.push({ key: 'name', before: existing.title, after: mut.title });
        if ((existing.condition || '') !== (mut.condition || '')) {
          changes.push({ key: 'condition', before: existing.condition || '', after: mut.condition || '' });
        }
        if (existing.body !== mut.body) changes.push({ key: 'requirement', before: existing.body, after: mut.body });
        if ((existing.exception || '') !== (mut.exception || '')) {
          changes.push({ key: 'exception', before: existing.exception || '', after: mut.exception || '' });
        }
      } else {
        fields.push({ key: 'name', value: mut.title });
        fields.push({ key: 'module', value: modTitle });
        if (mut.condition) fields.push({ key: 'condition', value: mut.condition });
        fields.push({ key: 'requirement', value: mut.body });
        if (mut.exception) fields.push({ key: 'exception', value: mut.exception });
      }
    }
  } else if (mut.kind === 'deleteRule') {
    targetRecordKind = 'rule';
    const allRules = mdDoc ? mdDoc.parsed.rules : [];
    const existing = allRules.find(
      (r) => (r.anchorId && r.anchorId === mut.ruleTitle) || r.title === mut.ruleTitle,
    );
    targetTitle = existing?.title || String(proposal.target?.title || mut.ruleTitle);
    if (existing) {
      changes.push({ key: 'requirement', before: existing.body, after: '' });
    } else if (resolved) {
      changes.push({ key: 'name', before: targetTitle, after: '' });
    }
  } else if (mut.kind === 'upsertEntity') {
    targetRecordKind = 'entity';
    targetTitle = mut.name;
    if (resolved) {
      if (mut.previousName && mut.previousName !== mut.name) {
        changes.push({ key: 'name', before: mut.previousName, after: mut.name });
      } else {
        fields.push({ key: 'name', value: mut.name });
      }
      fields.push({ key: 'module', value: modTitle });
      if (mut.entityType) fields.push({ key: 'type', value: mut.entityType });
      if (mut.summary) fields.push({ key: 'description', value: mut.summary });
    } else {
      const lookup = mut.previousName || mut.name;
      const existing = mdDoc?.parsed.entities.find(
        (e) => e.name === lookup || (parsedTarget?.label && e.anchorId === parsedTarget.label),
      );
      if (existing) {
        if ((existing.summary || '') !== (mut.summary || '')) {
          changes.push({ key: 'description', before: existing.summary || '', after: mut.summary || '' });
        }
      } else {
        fields.push({ key: 'name', value: mut.name });
        fields.push({ key: 'module', value: modTitle });
        if (mut.entityType) fields.push({ key: 'type', value: mut.entityType });
        if (mut.summary) fields.push({ key: 'description', value: mut.summary });
      }
    }
  } else if (mut.kind === 'upsertConcept') {
    targetRecordKind = 'definition';
    targetTitle = mut.name;
    if (resolved) {
      fields.push({ key: 'name', value: mut.name });
      fields.push({ key: 'module', value: modTitle });
      fields.push({ key: 'description', value: mut.description });
    } else {
      const existing = mdDoc?.parsed.concepts.find(
        (c) => c.name === mut.name || (parsedTarget?.label && c.anchorId === parsedTarget.label),
      );
      if (existing) {
        if (existing.description !== mut.description) {
          changes.push({ key: 'description', before: existing.description, after: mut.description });
        }
      } else {
        fields.push({ key: 'name', value: mut.name });
        fields.push({ key: 'module', value: modTitle });
        fields.push({ key: 'description', value: mut.description });
      }
    }
  }

  return {
    action: proposal.action,
    targetKind: 'ontology',
    targetRecordKind,
    targetTitle,
    targetVersion: patch.expectedVersion ?? proposal.targetVersion ?? null,
    assetId: String(proposal.target?.id || `md:${patch.ontologyId}`),
    moduleTitle: modTitle,
    mergeIntoTitle: '',
    mergeIntoVersion: null,
    changes,
    createFields: fields,
    reason: String(proposal.summary || ''),
    evidence: evidenceCounts(proposal),
    evidenceItems: evidenceItemsFrom(proposal),
  };
}

function botAttributionFrom(proposal: CognitionProposal): Pick<
  ScanProposalView,
  'sourceBotId' | 'sourceSpaceId' | 'sourceEnvelopeId' | 'sourceTriggerKind' | 'evidenceGrade'
> {
  return {
    ...(proposal.sourceBotId ? { sourceBotId: proposal.sourceBotId } : {}),
    ...(proposal.sourceSpaceId ? { sourceSpaceId: proposal.sourceSpaceId } : {}),
    ...(proposal.sourceEnvelopeId ? { sourceEnvelopeId: proposal.sourceEnvelopeId } : {}),
    ...(proposal.sourceTriggerKind ? { sourceTriggerKind: proposal.sourceTriggerKind } : {}),
    ...(proposal.evidenceGrade ? { evidenceGrade: proposal.evidenceGrade } : {}),
  };
}

export interface DescribeScanProposalOptions {
  resolved?: boolean;
}

export function describeScanProposal(
  userId: string,
  proposal: CognitionProposal,
  options: DescribeScanProposalOptions = {},
): ScanProposalView {
  const resolved = options.resolved ?? proposal.status !== 'pending_review';
  const attribution = botAttributionFrom(proposal);
  if (proposal.ontologyMdPatch) {
    return { ...describeOntologyMdPatch(userId, proposal, resolved), ...attribution };
  }
  const targetKind = proposal.target?.kind === 'skill' ? 'skill' : proposal.target?.kind === 'ontology' ? 'ontology' : null;
  if (targetKind === 'skill' || proposal.createRecord?.kind === 'skill') {
    const changes = (proposal.action === 'modify' || proposal.action === 'merge') && targetKind === 'skill'
      ? skillChanges(proposal)
      : [];
    return {
      action: proposal.action,
      targetKind,
      targetRecordKind: 'skill',
      targetTitle: targetKind === 'skill'
        ? String(proposal.target?.title || '')
        : String(proposal.createRecord?.name || ''),
      targetVersion: proposal.targetVersion ?? proposal.target?.version ?? null,
      assetId: targetKind === 'skill' ? `skill-${String(proposal.target?.id || '')}` : '',
      moduleTitle: '',
      mergeIntoTitle: String(proposal.mergeInto?.title || ''),
      mergeIntoVersion: proposal.mergeIntoVersion ?? proposal.mergeInto?.version ?? null,
      changes,
      createFields: proposal.action === 'create' ? skillCreateFields(proposal) : [],
      reason: String(proposal.summary || ''),
      evidence: evidenceCounts(proposal),
      evidenceItems: evidenceItemsFrom(proposal),
      ...attribution,
    };
  }
  const parsedMd = targetKind === 'ontology' && proposal.target?.id ? parseMdRecordRef(proposal.target.id) : null;
  if (parsedMd) {
    const mdDoc = safeReadMdDoc(userId, parsedMd.docId);
    const modTitle = mdDoc?.parsed.meta.title || parsedMd.docId;
    const existingRule = parsedMd.kind === 'rule'
      ? mdDoc?.parsed.rules.find((r) => (r.anchorId && r.anchorId === parsedMd.label) || r.title === parsedMd.label)
      : undefined;
    const targetTitle = existingRule?.title || String(proposal.target?.title || parsedMd.label);
    const changes: ScanProposalChange[] = proposal.action === 'archive_delete'
      ? (existingRule
        ? [{ key: 'requirement', before: existingRule.body, after: '' }]
        : resolved
          ? [{ key: 'name', before: targetTitle, after: '' }]
          : [])
      : [];
    return {
      action: proposal.action,
      targetKind: 'ontology',
      targetRecordKind: parsedMd.kind === 'concept' ? 'definition' : parsedMd.kind,
      targetTitle,
      targetVersion: proposal.targetVersion ?? proposal.target?.version ?? null,
      assetId: String(proposal.target?.id || ''),
      moduleTitle: modTitle,
      mergeIntoTitle: String(proposal.mergeInto?.title || ''),
      mergeIntoVersion: proposal.mergeIntoVersion ?? proposal.mergeInto?.version ?? null,
      changes,
      createFields: [],
      reason: String(proposal.summary || ''),
      evidence: evidenceCounts(proposal),
      evidenceItems: evidenceItemsFrom(proposal),
      ...attribution,
    };
  }
  return {
    action: proposal.action,
    targetKind,
    targetRecordKind: String(proposal.createRecord?.kind || ''),
    targetTitle: String(proposal.target?.title || proposal.createRecord?.name || ''),
    targetVersion: proposal.targetVersion ?? proposal.target?.version ?? null,
    assetId: String(proposal.target?.id || ''),
    moduleTitle: String(proposal.target?.moduleId || proposal.createRecord?.moduleId || ''),
    mergeIntoTitle: String(proposal.mergeInto?.title || ''),
    mergeIntoVersion: proposal.mergeIntoVersion ?? proposal.mergeInto?.version ?? null,
    changes: [],
    createFields: [],
    reason: String(proposal.summary || ''),
    evidence: evidenceCounts(proposal),
    evidenceItems: evidenceItemsFrom(proposal),
    ...attribution,
  };
}

/** Describe an already-resolved scan proposal using its recorded mutation fields instead of live ONTOLOGY.md diffing. */
export function describeResolvedScanProposal(
  userId: string,
  proposal: CognitionProposal,
): ScanProposalView {
  return describeScanProposal(userId, proposal, { resolved: true });
}
