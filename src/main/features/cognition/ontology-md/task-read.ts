import type { OntologyQueryReadRef } from '../ontology-shared/query-receipt';
import { MD_RECORD_REF_RE } from './ref-id';
import type { OntologyMdTaskScope } from './task-scope';
import {
  queryOntologyMdByTopic,
  queryOntologyMdByTopicHybrid,
  type OntologyMdTopicQueryHybridOptions,
  type OntologyMdTopicQueryResult,
} from './query';

/** Only the host's current conversation can establish an explicit workspace. */
export function ontologyMdTaskContext(context: OntologyMdTaskScope = {}) {
  const workspaceId = typeof context.resolvedWorkspaceId === 'string'
    && context.workspaceId === context.resolvedWorkspaceId ? context.resolvedWorkspaceId : undefined;
  const confirmedSpace = (context.workspaceId ?? null) === context.resolvedWorkspaceId ? context.resolvedWorkspaceId : undefined;
  return {
    ...(context.agentId ? { agentId: context.agentId } : {}),
    ...(confirmedSpace !== undefined ? { resolvedWorkspaceId: confirmedSpace } : {}),
    ...(context.projectId ? { projectId: context.projectId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

export function readOntologyMdTaskTopic(userId: string, query: string, moduleId: string | undefined,
  context: OntologyMdTaskScope, ruleTitle?: string) {
  const result = queryOntologyMdByTopic(userId, { query, moduleId, context: ontologyMdTaskContext(context), ruleTitle });
  return {
    ...result,
    modules: result.modules.map(row => ({ ...row, recordId: `md:${row.id}` })),
    availableModules: result.availableModules.map(row => ({ ...row, recordId: `md:${row.id}` })),
  };
}

export async function readOntologyMdTaskTopicHybrid(
  userId: string,
  query: string,
  moduleId: string | undefined,
  context: OntologyMdTaskScope,
  ruleTitle?: string,
  options: Omit<OntologyMdTopicQueryHybridOptions, 'query' | 'moduleId' | 'context' | 'ruleTitle'> = {},
) {
  const result = await queryOntologyMdByTopicHybrid(userId, {
    ...options,
    query,
    moduleId,
    context: ontologyMdTaskContext(context),
    ruleTitle,
  });
  return {
    ...result,
    modules: result.modules.map(row => ({ ...row, recordId: `md:${row.id}` })),
    availableModules: result.availableModules.map(row => ({ ...row, recordId: `md:${row.id}` })),
  };
}

export function boundOntologyMdTaskTopic(result: ReturnType<typeof readOntologyMdTaskTopic>, maxChars: number) {
  const bounded = { ...result };
  const sections = ['sources', 'availableModules', 'issues', 'concepts', 'entities', 'rules', 'modules'] as const;
  const truncated: Partial<Record<(typeof sections)[number], number>> = {};
  for (const key of sections) {
    while (bounded[key].length && JSON.stringify(bounded).length > maxChars) {
      const keep = Math.floor(bounded[key].length / 2);
      truncated[key] = (truncated[key] ?? 0) + bounded[key].length - keep;
      Object.assign(bounded, { [key]: bounded[key].slice(0, keep) });
    }
  }
  return { ...bounded, truncated };
}

export function ontologyMdReadRef(moduleId: string, recordId: string, version: number,
  kind: OntologyQueryReadRef['kind']): OntologyQueryReadRef | undefined {
  if (!MD_RECORD_REF_RE.test(recordId)) return undefined;
  return { moduleId, recordId, recordVersion: version, kind, sourceKind: 'user' };
}

/** Receipt references are derived from the exact rows prepared for delivery. */
export function ontologyMdTopicRefs(result: OntologyMdTopicQueryResult): OntologyQueryReadRef[] {
  const refs = [
    ...result.rules.map(row => ontologyMdReadRef(row.ontologyId, row.recordId, row.version, 'rule')),
    ...result.entities.map(row => ontologyMdReadRef(row.ontologyId, row.recordId, row.version, 'entity')),
    ...result.concepts.map(row => ontologyMdReadRef(row.ontologyId, row.recordId, row.version, 'definition')),
  ];
  return refs.filter((row): row is OntologyQueryReadRef => Boolean(row));
}
