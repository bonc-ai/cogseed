import * as path from "node:path";
import type { ContextItemSource, ContextConfidence, ContextConflictType } from '../collaboration_control/types';
import {
  normalizeConflictKey,
  normalizeProposalKind,
  normalizeConflictType,
  normalizeStringArray,
  isPlainRecord,
} from './workflow-metadata';

export interface ContextItemDraft {
  text: string;
  source?: ContextItemSource;
  source_ref?: string;
  confidence?: ContextConfidence;
}

export interface DecisionDraft extends ContextItemDraft {
  reason?: string;
  conflicts_with?: string[];
  conflict_key?: string;
  proposal_kind?: "decision" | "recommendation";
  conflict_type?: ContextConflictType;
  evidence_refs?: string[];
}

export interface RiskDraft extends ContextItemDraft {
  severity?: "low" | "medium" | "high";
}

export interface ArtifactRefDraft {
  id?: string;
  type: string;
  path?: string;
  summary?: string;
}

export interface ContextPatch {
  added_by: string;
  base_context_revision?: number;
  summary?: string;
  facts_add?: ContextItemDraft[];
  decisions_proposed?: DecisionDraft[];
  risks_add?: RiskDraft[];
  open_questions_add?: ContextItemDraft[];
  artifacts_add?: ArtifactRefDraft[];
  obsolete_item_ids?: string[];
}

export interface ExtractedContextPatchBlocks {
  cleanText: string;
  patches: ContextPatch[];
  errors: string[];
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function normalizeConfidence(value: unknown): ContextConfidence | undefined {
  return value === "low" || value === "medium" || value === "high"
    ? value
    : undefined;
}

function normalizeSource(value: unknown): ContextItemSource | undefined {
  return value === "user" ||
    value === "agent" ||
    value === "code" ||
    value === "artifact" ||
    value === "system" ||
    value === "spec"
    ? value
    : undefined;
}

function normalizeTextDraftArray(
  value: unknown,
): ContextItemDraft[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const drafts: ContextItemDraft[] = [];
  for (const raw of value) {
    if (!isPlainRecord(raw)) continue;
    const text = stringOrUndefined(raw.text);
    if (!text) continue;
    drafts.push({
      text,
      source: normalizeSource(raw.source),
      source_ref: stringOrUndefined(raw.source_ref),
      confidence: normalizeConfidence(raw.confidence),
    });
  }
  return drafts.length ? drafts : undefined;
}

function normalizeDecisionDraftArray(
  value: unknown,
): DecisionDraft[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const drafts: DecisionDraft[] = [];
  for (const raw of value) {
    if (!isPlainRecord(raw)) continue;
    const text = stringOrUndefined(raw.text);
    if (!text) continue;
    drafts.push({
      text,
      source: normalizeSource(raw.source),
      source_ref: stringOrUndefined(raw.source_ref),
      confidence: normalizeConfidence(raw.confidence),
      reason: stringOrUndefined(raw.reason),
      conflicts_with: Array.isArray(raw.conflicts_with)
        ? raw.conflicts_with
            .map((item) => stringOrUndefined(item))
            .filter((item): item is string => !!item)
        : undefined,
      conflict_key: normalizeConflictKey(raw.conflict_key),
      proposal_kind: normalizeProposalKind(raw.proposal_kind),
      conflict_type: normalizeConflictType(raw.conflict_type),
      evidence_refs: normalizeStringArray(raw.evidence_refs),
    });
  }
  return drafts.length ? drafts : undefined;
}

function normalizeRiskDraftArray(value: unknown): RiskDraft[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const drafts: RiskDraft[] = [];
  for (const raw of value) {
    if (!isPlainRecord(raw)) continue;
    const text = stringOrUndefined(raw.text);
    if (!text) continue;
    const severity =
      raw.severity === "low" ||
      raw.severity === "medium" ||
      raw.severity === "high"
        ? raw.severity
        : undefined;
    drafts.push({
      text,
      source: normalizeSource(raw.source),
      source_ref: stringOrUndefined(raw.source_ref),
      confidence: normalizeConfidence(raw.confidence),
      severity,
    });
  }
  return drafts.length ? drafts : undefined;
}

function normalizeArtifactDraftArray(
  value: unknown,
): ArtifactRefDraft[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const drafts: ArtifactRefDraft[] = [];
  for (const raw of value) {
    if (!isPlainRecord(raw)) continue;
    const type = stringOrUndefined(raw.type) || "artifact";
    const id = stringOrUndefined(raw.id);
    const artifactPath = stringOrUndefined(raw.path);
    const summary = stringOrUndefined(raw.summary);
    if (!id && !artifactPath && !summary) continue;
    drafts.push({ id, type, path: artifactPath, summary });
  }
  return drafts.length ? drafts : undefined;
}

function normalizeContextPatch(
  value: unknown,
  addedBy: string,
): ContextPatch | null {
  if (!isPlainRecord(value)) return null;
  const patch: ContextPatch = { added_by: addedBy };
  if (
    Number.isSafeInteger(value.base_context_revision) &&
    (value.base_context_revision as number) >= 0
  ) {
    patch.base_context_revision = value.base_context_revision as number;
  }
  const summary = stringOrUndefined(value.summary);
  if (summary) patch.summary = summary;
  const facts = normalizeTextDraftArray(value.facts_add);
  if (facts) patch.facts_add = facts;
  const decisions = normalizeDecisionDraftArray(value.decisions_proposed);
  if (decisions) patch.decisions_proposed = decisions;
  const risks = normalizeRiskDraftArray(value.risks_add);
  if (risks) patch.risks_add = risks;
  const questions = normalizeTextDraftArray(value.open_questions_add);
  if (questions) patch.open_questions_add = questions;
  const artifacts = normalizeArtifactDraftArray(value.artifacts_add);
  if (artifacts) patch.artifacts_add = artifacts;
  if (Array.isArray(value.obsolete_item_ids)) {
    const ids = value.obsolete_item_ids
      .map((item) => stringOrUndefined(item))
      .filter((item): item is string => !!item);
    if (ids.length) patch.obsolete_item_ids = ids;
  }
  const hasMutation = !!(
    patch.summary ||
    patch.facts_add?.length ||
    patch.decisions_proposed?.length ||
    patch.risks_add?.length ||
    patch.open_questions_add?.length ||
    patch.artifacts_add?.length ||
    patch.obsolete_item_ids?.length
  );
  return hasMutation ? patch : null;
}

export function extractContextPatchBlocks(
  text: string,
  addedBy: string,
): ExtractedContextPatchBlocks {
  const source = String(text || "");
  if (!source) return { cleanText: "", patches: [], errors: [] };
  const re = /<context-patch>\s*([\s\S]*?)\s*<\/context-patch>/gi;
  let lastIndex = 0;
  let changed = false;
  let clean = "";
  const patches: ContextPatch[] = [];
  const errors: string[] = [];
  for (const match of source.matchAll(re)) {
    const full = match[0];
    const body = match[1] || "";
    const index = match.index ?? 0;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch (err) {
      errors.push(`invalid context-patch JSON: ${(err as Error).message}`);
      clean += source.slice(lastIndex, index);
      changed = true;
      lastIndex = index + full.length;
      continue;
    }
    const patch = normalizeContextPatch(parsed, String(addedBy || "agent"));
    if (!patch) {
      errors.push("invalid context-patch payload: no supported patch fields");
      clean += source.slice(lastIndex, index);
      changed = true;
      lastIndex = index + full.length;
      continue;
    }
    clean += source.slice(lastIndex, index);
    lastIndex = index + full.length;
    patches.push(patch);
    changed = true;
  }
  clean += source.slice(lastIndex);
  const unclosed = clean.search(/<context-patch(?:>|$)/i);
  if (unclosed >= 0) { clean = clean.slice(0, unclosed); changed = true; }
  if (changed) clean = clean.replace(/[ \t]*\n[ \t]*\n/g, "\n").trim();
  return { cleanText: changed ? clean : source, patches, errors };
}
