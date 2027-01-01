import { safeId } from "../../storage";
import type { ContextConflictType, WorkflowStep } from '../collaboration_control/types';

export function normalizeConflictKey(value: unknown): string | undefined {
  const key = String(value || "")
    .trim()
    .toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{0,127}$/.test(key) ? key : undefined;
}

export function normalizeProposalKind(value: unknown): "decision" | "recommendation" {
  return value === "recommendation" ? "recommendation" : "decision";
}

export function normalizeConflictType(value: unknown): ContextConflictType {
  return value === "fact" ||
    value === "recommendation" ||
    value === "implementation" ||
    value === "quality" ||
    value === "preference" ||
    value === "safety"
    ? value
    : "recommendation";
}

const MAX_WORKFLOW_METADATA_ITEMS = 256;
const MAX_WORKFLOW_METADATA_STRING_LENGTH = 16_384;
const MAX_WORKFLOW_ID_LENGTH = 512;

function isCanonicalStoredStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > MAX_WORKFLOW_METADATA_ITEMS)
    return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (
      typeof item !== "string" ||
      !item ||
      item !== item.trim() ||
      item.length > MAX_WORKFLOW_METADATA_STRING_LENGTH ||
      seen.has(item)
    ) {
      return false;
    }
    seen.add(item);
  }
  return true;
}

export function hasInvalidStoredAccessMetadata(step: WorkflowStep): boolean {
  if (
    step.required_capabilities !== undefined &&
    !isCanonicalStoredStringArray(step.required_capabilities)
  ) {
    return true;
  }
  if (
    step.write_scopes !== undefined &&
    !isCanonicalStoredStringArray(step.write_scopes)
  ) {
    return true;
  }
  return (
    step.access_mode !== undefined &&
    step.access_mode !== "read" &&
    step.access_mode !== "write"
  );
}

export function normalizeBoundedStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value
        .slice(0, MAX_WORKFLOW_METADATA_ITEMS)
        .map((item) =>
          typeof item === "string"
            ? item.trim().slice(0, MAX_WORKFLOW_METADATA_STRING_LENGTH)
            : "",
        )
        .filter(Boolean),
    ),
  );
}

export function normalizeStringArray(value: unknown): string[] {
  return normalizeBoundedStringArray(value);
}

function normalizedWorkflowDependencyId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const dependency = value.trim();
  return dependency.length <= MAX_WORKFLOW_ID_LENGTH && safeId(dependency)
    ? dependency
    : null;
}

export function hasInvalidWorkflowDependencyIds(value: unknown): boolean {
  return (
    value !== undefined &&
    (!Array.isArray(value) ||
      value.length > MAX_WORKFLOW_METADATA_ITEMS ||
      value.some((item) => normalizedWorkflowDependencyId(item) === null))
  );
}

export function normalizeWorkflowDependencyIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value
        .slice(0, MAX_WORKFLOW_METADATA_ITEMS)
        .map(normalizedWorkflowDependencyId)
        .filter((item): item is string => item !== null),
    ),
  );
}

export function normalizeWorkflowDependencyInput(value: unknown): string[] {
  if (hasInvalidWorkflowDependencyIds(value))
    throw new Error("invalid workflow step dependency id");
  return normalizeWorkflowDependencyIds(value);
}

export function normalizeWorkflowAccessMode(value: unknown): "read" | "write" {
  return value === "read" ? "read" : "write";
}

export function normalizeContextDependencies(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value.map(normalizeConflictKey).filter((item): item is string => !!item),
    ),
  );
}

export function normalizeConflictIdArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(value.filter((item): item is string => safeId(item))),
  );
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
