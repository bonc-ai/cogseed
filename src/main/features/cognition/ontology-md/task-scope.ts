import { createHash } from 'node:crypto';
import type { OntologyTaskScopeContext } from '../ontology-primitives';

export type OntologyMdTaskScope = OntologyTaskScopeContext & {
  agentId?: string;
  /** Confirmed workspace, including an explicit null for the default scope. */
  resolvedWorkspaceId?: string | null;
};

export function kstarOntologyMdId(agentId: string, workspaceId: string | null, projectId?: string): string {
  const digest = createHash('sha256').update(JSON.stringify([agentId, workspaceId, projectId ?? null])).digest('hex');
  return `kstar-auto-${digest.slice(0, 32)}`;
}

export function isKstarOntologyMdId(id: string): boolean {
  return /^kstar-auto-[a-f0-9]{32}$/.test(id);
}

/** A generated document belongs to the exact source assistant, workspace and
 * project. Its ID is derived by Main so an editable frontmatter cannot widen it. */
export function ontologyMdTaskAssignmentMatches(id: string, context: OntologyMdTaskScope = {}): boolean {
  if (!isKstarOntologyMdId(id)) return true;
  const { agentId, resolvedWorkspaceId, workspaceId, projectId } = context;
  return Boolean(agentId && resolvedWorkspaceId !== undefined && (workspaceId ?? null) === resolvedWorkspaceId
    && id === kstarOntologyMdId(agentId, resolvedWorkspaceId, projectId));
}
