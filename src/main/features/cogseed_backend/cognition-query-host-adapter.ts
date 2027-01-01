/**
 * CogSeed Runtime host-tool adapter for read-only cognition queries.
 *
 * Two tools: `ontology_task_query` (Stage 1 `runOntologyTaskQuery` kernel,
 * plus the query read receipt) and `search_ability_assets` (canonical knowledge
 * records with task admission and agent-read receipts).
 *
 * Hard rule: the Worker never supplies scope. Every identity/scope field
 * (user, agent, project, workspace, conversation) is re-derived here from the
 * persisted CogSeed task, session and conversation — the same chain
 * `ontologyPreflight` and `runtime-controller.buildTaskExecutionContext` use —
 * and any extra input field is rejected with a stable error code.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getActiveUserGeneration, getActiveUserId, hasActiveUser } from '../users';
import { CATALOG_RETRIEVAL } from '../cognition/catalog-params';
import { catalogMatches, type CatalogMatch } from '../cognition/catalog-relevance';
import type { RecallAbilityAssetRecord } from '../cognition/asset-types';
import { createLogger } from '../../logger';
import { esticogseedToolResultTokens } from '../../util/tool-result-cap';
import type { CogSeedHostToolResult, CogSeedHostToolScope } from './office-adapter';
import { localCalendarDay } from '../cognition/ontology-shared/calendar-day';
import { isCalendarDate, validateOntologyId } from '../cognition/ontology-primitives';
import { inferOntologyTaskKind } from '../cognition/ontology-shared/task-kind';
import { normalizeOntologySearchText, ontologySearchScore } from '../cognition/ontology-shared/search-text';
import type { OntologyTaskQueryLimits, OntologyTaskQueryResult } from '../cognition/ontology-md/task-query';

const log = createLogger('cogseed-backend:cognition-query');

export type CognitionQueryHostToolName = 'ontology_task_query' | 'search_ability_assets';

/** Strict per-tool input whitelist; anything else is a privilege escalation. */
const ONTOLOGY_TASK_QUERY_FIELDS = new Set(['query', 'queries', 'module_id', 'entity_id', 'purpose', 'task_kind', 'at']);
const SEARCH_ABILITY_ASSETS_FIELDS = new Set(['query', 'assetIds', 'k', 'offset', 'scope', 'spaceId', 'type']);
const MARKDOWN_RULE_ID = /^md-rule:([A-Za-z0-9_-]{1,120}):([^\u0000-\u001f\u007f/\\]{1,160})$/;

interface DerivedTaskScope {
  userId: string;
  taskId: string;
  executionId?: string;
  taskText: string;
  childTask: boolean;
  allowedSkillIds: readonly string[];
  agentId?: string;
  conversationId?: string;
  spaceId?: string;
  projectId?: string;
  workspaceId?: string;
  resolvedWorkspaceId?: string | null;
  conversationKind?: string;
}

function scopeError(content: string): { error: CogSeedHostToolResult } {
  return { error: { content, isError: true } };
}

/** Re-derive the read scope from persisted records; never trust call input. */
export async function deriveRuntimeTaskScope(scope: CogSeedHostToolScope): Promise<DerivedTaskScope | { error: CogSeedHostToolResult }> {
  const { readCogSeedTaskByRequestId } = await import('./task-store');
  const { readCogSeedSession } = await import('./session-store');
  const task = await readCogSeedTaskByRequestId(scope.userId, scope.requestId);
  if (!task || task.runtimeSessionId !== scope.runtimeSessionId)
    return scopeError('[E_COGNITION_QUERY_SCOPE_UNAVAILABLE] current task scope unavailable');
  const session = await readCogSeedSession(scope.userId, task.sessionId);
  if (!session || session.ownerId !== scope.userId || session.lifecycleState !== 'active'
    || session.runtimeSessionId !== scope.runtimeSessionId || session.activeTaskId !== task.taskId)
    return scopeError('[E_COGNITION_QUERY_SCOPE_UNAVAILABLE] current session scope unavailable');
  const conversationId = task.conversationId ?? session.conversationId;
  let projectId: string | undefined;
  let workspaceId: string | undefined;
  let resolvedWorkspaceId: string | null | undefined;
  let conversationKind: string | undefined;
  if (conversationId) {
    const { getConversation } = await import('../chats');
    const conversation = await getConversation(scope.userId, conversationId);
    if (!conversation || conversation.deleted_at) return scopeError('[E_COGNITION_QUERY_SCOPE_UNAVAILABLE] current conversation scope unavailable');
    const currentSpace = conversation.space_id || undefined;
    const taskSpace = task.spaceId || undefined;
    // A loaded conversation establishes default space; a task's missing field
    // alone cannot. Conflicting persisted owners leave the private scope unknown.
    if ((!taskSpace || taskSpace === currentSpace)
      && (!task.conversationId || !session.conversationId || task.conversationId === session.conversationId))
      resolvedWorkspaceId = currentSpace === undefined ? null : currentSpace;
    projectId = conversation.project_id || undefined;
    workspaceId = conversation.space_id || task.spaceId || undefined;
    conversationKind = conversation.kind || undefined;
  } else {
    workspaceId = task.spaceId || undefined;
  }
  return {
    userId: scope.userId,
    taskId: task.taskId,
    ...(task.executionId ? { executionId: task.executionId } : {}),
    taskText: task.task,
    childTask: Boolean(task.parentTaskId) || (task.coordinationDepth ?? 0) > 0,
    allowedSkillIds: task.allowedSkillIds ?? [],
    ...(task.agentId ? { agentId: task.agentId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(workspaceId ? { spaceId: workspaceId, workspaceId } : {}),
    ...(resolvedWorkspaceId !== undefined ? { resolvedWorkspaceId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(conversationKind ? { conversationKind } : {}),
  };
}

function rejectUnknownFields(name: CognitionQueryHostToolName, input: Record<string, unknown>): CogSeedHostToolResult | undefined {
  const allowed = name === 'ontology_task_query' ? ONTOLOGY_TASK_QUERY_FIELDS : SEARCH_ABILITY_ASSETS_FIELDS;
  const extra = Object.keys(input).filter(key => !allowed.has(key));
  if (extra.length) {
    return {
      content: `[E_COGNITION_QUERY_INPUT_REJECTED] ${name} does not accept: ${extra.sort().join(', ')}. Scope is derived by the host.`,
      isError: true,
    };
  }
  return undefined;
}

function stringList(value: unknown, max: number): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, max)
    : [];
}

const HOST_ONTOLOGY_QUERY_LIMITS: Partial<OntologyTaskQueryLimits> = {
  maxModules: 10,
  maxRecords: 10,
  maxFacts: 40,
  maxUncertainFacts: 20,
  maxRules: 20,
  maxConflicts: 20,
};
export const HOST_ONTOLOGY_QUERY_MAX_CHARS = 20_000;

function rowRefKey(row: { module: { id: string }; source: { recordId: string; version: number } }): string {
  return `${row.module.id}\0${row.source.recordId}\0${row.source.version}`;
}

function filterReadRefs(result: OntologyTaskQueryResult): OntologyTaskQueryResult['readRefs'] {
  const keys = new Set([...result.facts, ...result.uncertainFacts, ...result.rules].map(rowRefKey));
  return result.readRefs.filter(ref => keys.has(`${ref.moduleId}\0${ref.recordId}\0${ref.recordVersion}`));
}

/** The Runtime host transport caps results before they reach the model. Bound
 * the payload here first so the read receipt never cites rows that were cut. */
export function boundCognitionQueryResult(
  result: OntologyTaskQueryResult,
  maxChars = HOST_ONTOLOGY_QUERY_MAX_CHARS,
): OntologyTaskQueryResult {
  const fits = (value: OntologyTaskQueryResult) => JSON.stringify(value).length <= maxChars;
  if (fits(result)) return result;
  const bounded: OntologyTaskQueryResult = { ...result, truncated: { ...result.truncated } };
  if (bounded.records.length) {
    bounded.truncated.records += bounded.records.length;
    bounded.records = [];
  }
  if (!fits(bounded) && bounded.modules.length) {
    bounded.truncated.modules += bounded.modules.length;
    bounded.modules = [];
  }
  const trim = (key: 'rules' | 'facts' | 'uncertainFacts') => {
    while (!fits(bounded) && bounded[key].length > 0) {
      const keep = Math.floor(bounded[key].length / 2);
      bounded.truncated[key] += bounded[key].length - keep;
      if (key === 'rules') bounded.rules = bounded.rules.slice(0, keep);
      else if (key === 'facts') bounded.facts = bounded.facts.slice(0, keep);
      else bounded.uncertainFacts = bounded.uncertainFacts.slice(0, keep);
    }
  };
  if (!fits(bounded)) trim('rules');
  if (!fits(bounded)) trim('facts');
  if (!fits(bounded)) trim('uncertainFacts');
  if (!fits(bounded) && bounded.conflicts.length) {
    bounded.conflicts = [];
    bounded.conflictsComplete = false;
  }
  bounded.readRefs = filterReadRefs(bounded);
  return bounded;
}

/** Rebuild the visible Markdown result without persisting a read receipt.
 * History calls this again so an old result cannot outlive document visibility or contents. */
export async function currentRuntimeOntologyMdResult(
  input: Record<string, unknown>,
  derived: DerivedTaskScope,
  signal?: AbortSignal | null,
) {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const exactRule = MARKDOWN_RULE_ID.exec(query);
  if (!query || (!exactRule && query.length > 200)) return undefined;
  const requestedModule = typeof input.module_id === 'string' && input.module_id ? input.module_id : undefined;
  const explicitMarkdown = Boolean(exactRule || requestedModule?.startsWith('md:'));
  const { shouldPreferOntologyMdForStanding } = await import('../cognition/ontology-md/standing');
  if (!explicitMarkdown && !shouldPreferOntologyMdForStanding(derived.userId)) return undefined;
  if (requestedModule) validateOntologyId(requestedModule.startsWith('md:') ? requestedModule.slice(3) : requestedModule);

  const { boundOntologyMdTaskTopic, ontologyMdTaskContext, readOntologyMdTaskTopicHybrid } = await import('../cognition/ontology-md/task-read');
  const { ONTOLOGY_TASK_USAGE_RECEIPT_POLICY } = await import('../cognition/ontology-md/task-query');
  const context = ontologyMdTaskContext({
    agentId: derived.agentId,
    ...(derived.projectId && derived.resolvedWorkspaceId !== undefined ? { projectId: derived.projectId } : {}),
    workspaceId: derived.workspaceId,
    resolvedWorkspaceId: derived.resolvedWorkspaceId,
  });
  const queries = stringList(input.queries, 5).filter(value => value.length <= 200);
  const hasFilters = Boolean(input.at || input.entity_id || queries.length);
  if (exactRule && (hasFilters || requestedModule && requestedModule !== `md:${exactRule[1]}`)) return undefined;
  if (hasFilters) {
    const { runOntologyMdTaskQueryHybrid } = await import('../cognition/ontology-md/query');
    const purpose = typeof input.purpose === 'string' && input.purpose ? input.purpose : undefined;
    const result = await runOntologyMdTaskQueryHybrid({
      userId: derived.userId,
      context: { ...context, taskText: derived.taskText, purpose: purpose ?? derived.taskText },
      query,
      ...(queries.length ? { queries } : {}),
      at: typeof input.at === 'string' && input.at ? input.at : localCalendarDay(),
      ...(requestedModule ? { moduleId: requestedModule } : {}),
      ...(typeof input.entity_id === 'string' && input.entity_id ? { entityId: input.entity_id } : {}),
      ...(purpose ? { purpose } : {}),
      taskKind: typeof input.task_kind === 'string' && input.task_kind
        ? input.task_kind
        : inferOntologyTaskKind(purpose ?? derived.taskText),
      limits: HOST_ONTOLOGY_QUERY_LIMITS,
    }, signal ? { signal } : {});
    return { ...boundCognitionQueryResult(result, HOST_ONTOLOGY_QUERY_MAX_CHARS - 500), source: 'ontology-md' as const,
      usageReceiptPolicy: ONTOLOGY_TASK_USAGE_RECEIPT_POLICY };
  }
  const moduleId = exactRule ? `md:${exactRule[1]}` : requestedModule;
  const result = await readOntologyMdTaskTopicHybrid(
    derived.userId,
    query,
    moduleId,
    context,
    exactRule?.[2],
    signal ? { signal } : {},
  );
  return {
    ...boundOntologyMdTaskTopic(result, HOST_ONTOLOGY_QUERY_MAX_CHARS - 500),
    usageReceiptPolicy: ONTOLOGY_TASK_USAGE_RECEIPT_POLICY,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeRequestedOntologyDocId(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('md:')) return value.slice(3).trim();
  if (value === 'mod-personal') return 'personal';
  if (value.startsWith('mod-')) return value.slice(4).trim();
  return value;
}

function summarizeDocRuleTitles(doc: import('../cognition/ontology-md/model').OntologyMdDocument): string[] | undefined {
  const titles = doc.parsed.rules
    .slice(0, 6)
    .map((rule) => (rule.condition ? `${rule.title}（适用：${rule.condition.slice(0, 40)}）` : rule.title))
    .filter(Boolean);
  return titles.length ? titles : undefined;
}

/**
 * Deterministically re-verifies a recorded `ontology_task_query` Markdown receipt against
 * current active `ONTOLOGY.md` documents and caller scope — pure local reads, ZERO live
 * embedding calls, so transient semantic degradation or score differences never cause false
 * rejection while any edit (version bump or body change), archive, `owner_only` switch, or
 * scope shift invalidates the receipt immediately.
 */
export async function verifyRuntimeOntologyMdReceipt(
  input: Record<string, unknown>,
  derived: DerivedTaskScope,
  recorded: unknown,
): Promise<boolean> {
  if (!isPlainRecord(recorded) || recorded.source !== 'ontology-md') return false;
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const exactRule = MARKDOWN_RULE_ID.exec(query);
  if (!query || (!exactRule && query.length > 200)) return false;
  const requestedModule = typeof input.module_id === 'string' && input.module_id ? input.module_id : undefined;
  const explicitMarkdown = Boolean(exactRule || requestedModule?.startsWith('md:'));
  const { ontologyMdVisibleToTask, projectOntologyMdForBot, shouldPreferOntologyMdForStanding } = await import('../cognition/ontology-md/standing');
  if (!explicitMarkdown && !shouldPreferOntologyMdForStanding(derived.userId)) return false;
  if (requestedModule) {
    try {
      validateOntologyId(requestedModule.startsWith('md:') ? requestedModule.slice(3) : requestedModule);
    } catch {
      return false;
    }
  }
  const { ontologyMdTaskContext } = await import('../cognition/ontology-md/task-read');
  const context = ontologyMdTaskContext({
    agentId: derived.agentId,
    ...(derived.projectId && derived.resolvedWorkspaceId !== undefined ? { projectId: derived.projectId } : {}),
    workspaceId: derived.workspaceId,
    resolvedWorkspaceId: derived.resolvedWorkspaceId,
  });
  const queries = stringList(input.queries, 5).filter((value) => value.length <= 200);
  const hasFilters = Boolean(input.at || input.entity_id || queries.length);
  if (exactRule && (hasFilters || (requestedModule && requestedModule !== `md:${exactRule[1]}`))) return false;

  const { listOntologiesMd, readOntologyMd } = await import('../cognition/ontology-md/store');
  const { isOntologyMdRefId, mdCitationMarker, parseMdRecordRef, safeMdReadRefId } = await import('../cognition/ontology-md/ref-id');

  const summaries = listOntologiesMd(derived.userId, { includeArchived: false });
  const visibleDocs = new Map<string, import('../cognition/ontology-md/model').OntologyMdDocument>();
  const scopeExcluded = {
    ownerOnly: { modules: 0, records: 0 },
    otherScope: { modules: 0, records: 0 },
  };
  for (const summary of summaries) {
    const doc = readOntologyMd(derived.userId, summary.id);
    if (!doc || doc.parsed.meta.status !== 'active') continue;
    const { meta, rules, entities, concepts } = doc.parsed;
    if (!ontologyMdVisibleToTask(meta, context)) {
      const recordCount = rules.length + entities.length + concepts.length;
      if (meta.access === 'owner_only') {
        scopeExcluded.ownerOnly.modules += 1;
        scopeExcluded.ownerOnly.records += recordCount;
      } else {
        scopeExcluded.otherScope.modules += 1;
        scopeExcluded.otherScope.records += recordCount;
      }
      continue;
    }
    visibleDocs.set(doc.id, projectOntologyMdForBot(doc, context.agentId));
  }

  let targetDocId: string | undefined;
  if (exactRule) {
    targetDocId = exactRule[1];
    if (!visibleDocs.has(targetDocId)) return false;
  } else if (requestedModule) {
    const normalizedId = normalizeRequestedOntologyDocId(requestedModule);
    const matched = visibleDocs.get(normalizedId) ?? visibleDocs.get(requestedModule);
    if (!matched) return false;
    targetDocId = matched.id;
  }

  if (typeof input.entity_id === 'string' && input.entity_id) {
    if (isOntologyMdRefId(input.entity_id)) {
      const ref = parseMdRecordRef(input.entity_id);
      if (!ref || ref.kind !== 'entity' || !visibleDocs.has(ref.docId)) return false;
      if (targetDocId && ref.docId !== targetDocId) return false;
    } else {
      try {
        validateOntologyId(input.entity_id);
      } catch {
        return false;
      }
    }
  }

  const docVersion = (doc: import('../cognition/ontology-md/model').OntologyMdDocument): number => (
    Math.max(1, Math.trunc(doc.parsed.meta.version || 1))
  );
  const validDocForItem = (docId: unknown) => {
    if (typeof docId !== 'string' || !docId) return null;
    if (targetDocId && docId !== targetDocId) return null;
    return visibleDocs.get(docId) ?? null;
  };
  const validFactStatementsCache = new Map<string, Set<string>>();
  const validFactStatementsFor = (doc: import('../cognition/ontology-md/model').OntologyMdDocument): Set<string> => {
    let set = validFactStatementsCache.get(doc.id);
    if (set) return set;
    set = new Set<string>();
    for (const ent of doc.parsed.entities) {
      const recId = safeMdReadRefId('entity', doc.id, ent.name, ent.anchorId);
      for (const rel of ent.relations) set.add(`${recId}\0${ent.name} · ${rel.predicate} · ${rel.target}`);
      for (const fact of ent.facts) set.add(`${recId}\0${ent.name} · ${fact.key} · ${fact.value}`);
      if (ent.summary) set.add(`${recId}\0${ent.name} · 简介 · ${ent.summary}`);
    }
    for (const concept of doc.parsed.concepts) {
      const recId = safeMdReadRefId('concept', doc.id, concept.name, concept.anchorId);
      const statement = concept.boundary
        ? `${concept.name} · 概念 · ${concept.description}（边界：${concept.boundary}）`
        : `${concept.name} · 概念 · ${concept.description}`;
      set.add(`${recId}\0${statement}`);
    }
    validFactStatementsCache.set(doc.id, set);
    return set;
  };
  const validRecordIdsCache = new Map<string, Set<string>>();
  const validRecordIdsFor = (doc: import('../cognition/ontology-md/model').OntologyMdDocument): Set<string> => {
    let set = validRecordIdsCache.get(doc.id);
    if (set) return set;
    set = new Set<string>([`md:${doc.id}`]);
    for (const rule of doc.parsed.rules) set.add(safeMdReadRefId('rule', doc.id, rule.title, rule.anchorId));
    for (const ent of doc.parsed.entities) set.add(safeMdReadRefId('entity', doc.id, ent.name, ent.anchorId));
    for (const concept of doc.parsed.concepts) set.add(safeMdReadRefId('concept', doc.id, concept.name, concept.anchorId));
    validRecordIdsCache.set(doc.id, set);
    return set;
  };

  // Shape 1: Topic query (`readOntologyMdTaskTopicHybrid` + `boundOntologyMdTaskTopic`).
  if (recorded.mode === 'task') {
    if (hasFilters || recorded.query !== query) return false;
    if (!isDeepStrictEqual(recorded.scopeExcluded, {
      ownerOnly: scopeExcluded.ownerOnly.modules,
      otherScope: scopeExcluded.otherScope.modules,
    })) return false;
    if (!Array.isArray(recorded.modules) || !Array.isArray(recorded.rules)
      || !Array.isArray(recorded.entities) || !Array.isArray(recorded.concepts)
      || !Array.isArray(recorded.issues) || !Array.isArray(recorded.sources)
      || !Array.isArray(recorded.availableModules)) return false;

    for (const mod of recorded.modules) {
      if (!isPlainRecord(mod)) return false;
      const doc = validDocForItem(mod.id);
      if (!doc) return false;
      if (mod.version !== doc.parsed.meta.version
        || mod.title !== doc.parsed.meta.title
        || mod.description !== doc.parsed.meta.description
        || mod.scope !== doc.parsed.meta.scope
        || (mod.recordId !== undefined && mod.recordId !== `md:${doc.id}`)) return false;
    }

    const truncObj = isPlainRecord(recorded.truncated) ? recorded.truncated : {};
    const availTrunc = typeof truncObj.availableModules === 'number'
      && Number.isSafeInteger(truncObj.availableModules) && truncObj.availableModules >= 0
      ? truncObj.availableModules
      : 0;
    if (exactRule) {
      if (recorded.availableModules.length !== 0) return false;
    } else {
      if (recorded.availableModules.length + availTrunc !== visibleDocs.size) return false;
      const seenAvail = new Set<string>();
      for (const am of recorded.availableModules) {
        if (!isPlainRecord(am)) return false;
        const amId = am.id;
        if (typeof amId !== 'string' || seenAvail.has(amId)) return false;
        seenAvail.add(amId);
        const doc = visibleDocs.get(amId);
        if (!doc
          || am.title !== doc.parsed.meta.title
          || am.description !== doc.parsed.meta.description
          || (am.recordId !== undefined && am.recordId !== `md:${doc.id}`)
          || !isDeepStrictEqual(am.ruleTitles, summarizeDocRuleTitles(doc))) return false;
      }
    }

    for (const r of recorded.rules) {
      if (!isPlainRecord(r)) return false;
      const recordId = r.recordId;
      if (typeof recordId !== 'string') return false;
      const doc = validDocForItem(r.ontologyId);
      if (!doc) return false;
      const ver = docVersion(doc);
      if (r.version !== ver || r.ontologyTitle !== doc.parsed.meta.title) return false;
      const hit = doc.parsed.rules.find((row) => safeMdReadRefId('rule', doc.id, row.title, row.anchorId) === recordId);
      if (!hit
        || hit.title !== r.title
        || hit.body !== r.body
        || hit.condition !== r.condition
        || hit.exception !== r.exception
        || hit.unconditional !== r.unconditional
        || r.citation !== mdCitationMarker(doc.id, recordId, ver)) return false;
      if (exactRule && !((hit.anchorId && hit.anchorId === exactRule[2]) || hit.title === exactRule[2])) return false;
    }

    for (const e of recorded.entities) {
      if (!isPlainRecord(e)) return false;
      const recordId = e.recordId;
      if (typeof recordId !== 'string') return false;
      const doc = validDocForItem(e.ontologyId);
      if (!doc) return false;
      const ver = docVersion(doc);
      if (e.version !== ver || e.ontologyTitle !== doc.parsed.meta.title) return false;
      const hit = doc.parsed.entities.find((row) => safeMdReadRefId('entity', doc.id, row.name, row.anchorId) === recordId);
      if (!hit
        || hit.name !== e.name
        || hit.entityType !== e.entityType
        || hit.summary !== e.summary
        || !isDeepStrictEqual(hit.relations, e.relations)
        || !isDeepStrictEqual(hit.facts, e.facts)
        || e.citation !== mdCitationMarker(doc.id, recordId, ver)) return false;
    }

    for (const c of recorded.concepts) {
      if (!isPlainRecord(c)) return false;
      const recordId = c.recordId;
      if (typeof recordId !== 'string') return false;
      const doc = validDocForItem(c.ontologyId);
      if (!doc) return false;
      const ver = docVersion(doc);
      if (c.version !== ver || c.ontologyTitle !== doc.parsed.meta.title) return false;
      const hit = doc.parsed.concepts.find((row) => safeMdReadRefId('concept', doc.id, row.name, row.anchorId) === recordId);
      if (!hit
        || hit.name !== c.name
        || hit.description !== c.description
        || hit.boundary !== c.boundary
        || c.citation !== mdCitationMarker(doc.id, recordId, ver)) return false;
    }

    for (const iss of recorded.issues) {
      if (!isPlainRecord(iss)) return false;
      const doc = validDocForItem(iss.ontologyId);
      if (!doc || iss.ontologyTitle !== doc.parsed.meta.title) return false;
      if (!doc.parsed.openIssues.some((row) => !row.resolved && row.text === iss.text)) return false;
    }

    for (const src of recorded.sources) {
      if (!isPlainRecord(src)) return false;
      const doc = validDocForItem(src.ontologyId);
      if (!doc) return false;
      if (!doc.parsed.sources.some((row) => row.tag === src.tag && row.label === src.label)) return false;
    }

    return true;
  }

  // Shape 2: Filtered task query (`runOntologyMdTaskQueryHybrid` + `boundCognitionQueryResult`).
  if (recorded.queryScope === 'task_topic_search_not_owner_inventory') {
    if (!hasFilters || recorded.query !== query) return false;
    const recordedAt = recorded.at;
    if (typeof input.at === 'string' && input.at) {
      if (recordedAt !== input.at) return false;
    } else if (typeof recordedAt !== 'string' || !isCalendarDate(recordedAt)) {
      return false;
    }
    const currentRevision = [...visibleDocs.values()].reduce((max, doc) => Math.max(max, docVersion(doc)), 0);
    if (recorded.revision !== currentRevision) return false;
    if (!isDeepStrictEqual(recorded.scopeExcluded, scopeExcluded)) return false;
    if (!Array.isArray(recorded.modules) || !Array.isArray(recorded.facts)
      || !Array.isArray(recorded.uncertainFacts) || !Array.isArray(recorded.rules)
      || !Array.isArray(recorded.records) || !Array.isArray(recorded.readRefs)) return false;

    for (const mod of recorded.modules) {
      if (!isPlainRecord(mod)) return false;
      const doc = validDocForItem(mod.id);
      if (!doc || mod.name !== doc.parsed.meta.title) return false;
      const expectedScope = { kind: doc.parsed.meta.scope, ...(doc.parsed.meta.scopeId ? { id: doc.parsed.meta.scopeId } : {}) };
      if (!isDeepStrictEqual(mod.scope, expectedScope)) return false;
    }

    const modTrunc = isPlainRecord(recorded.truncated) && typeof recorded.truncated.modules === 'number'
      ? recorded.truncated.modules
      : 0;
    if (recorded.availableModules !== undefined) {
      if (!Array.isArray(recorded.availableModules) || recorded.availableModules.length !== Math.min(visibleDocs.size, 20)) return false;
      const seenAvail = new Set<string>();
      for (const am of recorded.availableModules) {
        if (!isPlainRecord(am)) return false;
        const amId = am.id;
        if (typeof amId !== 'string' || seenAvail.has(amId)) return false;
        seenAvail.add(amId);
        const doc = visibleDocs.get(amId);
        if (!doc || am.name !== doc.parsed.meta.title) return false;
        const expectedScope = { kind: doc.parsed.meta.scope, ...(doc.parsed.meta.scopeId ? { id: doc.parsed.meta.scopeId } : {}) };
        if (!isDeepStrictEqual(am.scope, expectedScope)) return false;
      }
    } else if (!requestedModule && recorded.modules.length === 0 && modTrunc === 0 && visibleDocs.size > 0) {
      return false;
    }

    for (const row of [...recorded.facts, ...recorded.uncertainFacts]) {
      if (!isPlainRecord(row) || !isPlainRecord(row.module) || !isPlainRecord(row.source)) return false;
      const doc = validDocForItem(row.module.id);
      if (!doc || row.module.name !== doc.parsed.meta.title) return false;
      const ver = docVersion(doc);
      const recordId = row.source.recordId;
      const statement = row.statement;
      if (row.source.version !== ver || typeof recordId !== 'string' || typeof statement !== 'string') return false;
      if (row.citation !== mdCitationMarker(doc.id, recordId, ver)) return false;
      if (!validFactStatementsFor(doc).has(`${recordId}\0${statement}`)) return false;
    }

    for (const row of recorded.rules) {
      if (!isPlainRecord(row) || !isPlainRecord(row.module) || !isPlainRecord(row.source)) return false;
      const doc = validDocForItem(row.module.id);
      if (!doc || row.module.name !== doc.parsed.meta.title) return false;
      const ver = docVersion(doc);
      const recordId = row.source.recordId;
      if (row.source.version !== ver || typeof recordId !== 'string') return false;
      if (row.citation !== mdCitationMarker(doc.id, recordId, ver)) return false;
      const hit = doc.parsed.rules.find((r) => safeMdReadRefId('rule', doc.id, r.title, r.anchorId) === recordId);
      if (!hit
        || hit.title !== row.name
        || hit.body !== row.requirement
        || (hit.exception || '') !== row.exception
        || (hit.unconditional ? 'required' : 'default') !== row.strength
        || (hit.condition ? !isDeepStrictEqual(row.applicableWhen, [hit.condition]) : row.applicableWhen !== undefined)) {
        return false;
      }
    }

    for (const rec of recorded.records) {
      if (!isPlainRecord(rec)) return false;
      const doc = validDocForItem(rec.moduleId ?? rec.id);
      if (!doc || rec.version !== docVersion(doc)) return false;
    }

    for (const ref of recorded.readRefs) {
      if (!isPlainRecord(ref)) return false;
      const recordId = ref.recordId;
      if (typeof recordId !== 'string') return false;
      const doc = validDocForItem(ref.moduleId);
      if (!doc || ref.recordVersion !== docVersion(doc)) return false;
      if (!validRecordIdsFor(doc).has(recordId)) return false;
    }

    return true;
  }

  // Shape 3: Direct record read (`manage` / `readOntologyMdRecord`).
  if (recorded.mode === 'manage') {
    if (recorded.accessible === false) return false;
    const docId = typeof recorded.ontologyId === 'string' ? recorded.ontologyId : recorded.id;
    const doc = validDocForItem(docId);
    if (!doc || recorded.version !== doc.parsed.meta.version) return false;
    if (recorded.kind === 'rule') {
      const hit = doc.parsed.rules.find((r) => safeMdReadRefId('rule', doc.id, r.title, r.anchorId) === recorded.recordId);
      return Boolean(hit && hit.title === recorded.title && hit.body === recorded.body
        && (hit.condition ? hit.condition === recorded.condition : recorded.condition === undefined)
        && (hit.exception ? hit.exception === recorded.exception : recorded.exception === undefined));
    }
    if (recorded.kind === 'entity') {
      const hit = doc.parsed.entities.find((e) => safeMdReadRefId('entity', doc.id, e.name, e.anchorId) === recorded.recordId);
      return Boolean(hit && hit.name === recorded.name
        && isDeepStrictEqual(hit.relations, recorded.relations)
        && isDeepStrictEqual(hit.facts, recorded.facts));
    }
    if (recorded.kind === 'concept') {
      const hit = doc.parsed.concepts.find((c) => safeMdReadRefId('concept', doc.id, c.name, c.anchorId) === recorded.recordId);
      return Boolean(hit && hit.name === recorded.name && hit.description === recorded.description
        && (hit.boundary ? hit.boundary === recorded.boundary : recorded.boundary === undefined));
    }
    return typeof recorded.markdown === 'string' && recorded.markdown === doc.raw;
  }

  // Shape 4: Inventory (`queryOntologyMdInventory`).
  if (recorded.mode === 'inventory') {
    if (!Array.isArray(recorded.ontologies)) return false;
    if (!isDeepStrictEqual(recorded.scopeExcluded, {
      ownerOnly: scopeExcluded.ownerOnly.modules,
      otherScope: scopeExcluded.otherScope.modules,
    })) return false;
    const expectedTotal = targetDocId ? (visibleDocs.has(targetDocId) ? 1 : 0) : visibleDocs.size;
    if (recorded.total !== expectedTotal) return false;
    return recorded.ontologies.every((item) => {
      if (!isPlainRecord(item)) return false;
      const doc = validDocForItem(item.ontologyId);
      return Boolean(doc && item.version === doc.parsed.meta.version && item.title === doc.parsed.meta.title);
    });
  }

  return false;
}

async function runOntologyTaskQueryTool(
  input: Record<string, unknown>,
  derived: DerivedTaskScope,
  signal?: AbortSignal | null,
): Promise<CogSeedHostToolResult> {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!query || ((query.length > 200 || query.startsWith('md-rule:')) && !MARKDOWN_RULE_ID.test(query)))
    return { content: '[E_COGNITION_QUERY_INVALID_INPUT] ontology_task_query requires a search of at most 200 characters or an exact Markdown rule reference', isError: true };
  const queries = stringList(input.queries, 5).filter(value => value.length <= 200);
  if (typeof input.at === 'string' && input.at && !isCalendarDate(input.at))
    return { content: '[E_COGNITION_QUERY_INVALID_TIME] at must be a calendar day', isError: true };
  if (typeof input.purpose === 'string' && input.purpose.length > 200)
    return { content: '[E_COGNITION_QUERY_INVALID_INPUT] purpose must be at most 200 characters', isError: true };
  if (typeof input.task_kind === 'string' && input.task_kind.length > 80)
    return { content: '[E_COGNITION_QUERY_INVALID_INPUT] task_kind must be at most 80 characters', isError: true };
  const context = {
    ...(derived.agentId ? { agentId: derived.agentId } : {}),
    taskText: derived.taskText,
    purpose: typeof input.purpose === 'string' && input.purpose ? input.purpose : derived.taskText,
    ...(derived.projectId ? { projectId: derived.projectId } : {}),
    ...(derived.workspaceId ? { workspaceId: derived.workspaceId } : {}),
    ...(derived.resolvedWorkspaceId !== undefined ? { resolvedWorkspaceId: derived.resolvedWorkspaceId } : {}),
    ...(derived.conversationKind ? { conversationKind: derived.conversationKind } : {}),
  };
  const taskKind = typeof input.task_kind === 'string' && input.task_kind
    ? input.task_kind
    : inferOntologyTaskKind(typeof input.purpose === 'string' && input.purpose ? input.purpose : derived.taskText);
  const markdown = await currentRuntimeOntologyMdResult(input, derived, signal);
  if (markdown) {
    const { ontologyMdTopicRefs } = await import('../cognition/ontology-md/task-read');
    const { recordOntologyMdReadReceipt } = await import('../cognition/harness/cognition-harness');
    const refs = 'readRefs' in markdown ? markdown.readRefs : ontologyMdTopicRefs(markdown);
    const receipt = await recordOntologyMdReadReceipt(derived.userId, derived.taskId, refs, derived.executionId);
    return { content: JSON.stringify({
      ...markdown, readReceipt: receipt.status === 'recorded' || receipt.status === 'unavailable' ? receipt.status : 'no_refs',
    }) };
  }
  if (query.startsWith('md-rule:')) {
    return { content: '[E_COGNITION_QUERY_INVALID_INPUT] Markdown rules require their own module and do not accept entity, date, or additional topic filters', isError: true };
  }
  const { runOntologyMdTaskQueryHybrid } = await import('../cognition/ontology-md/query');
  const { ONTOLOGY_TASK_USE_BOUNDARY } = await import('../cognition/ontology-md/task-query');
  const result = await runOntologyMdTaskQueryHybrid({
    userId: derived.userId,
    context,
    query,
    ...(queries.length ? { queries } : {}),
    at: typeof input.at === 'string' && input.at ? input.at : localCalendarDay(),
    limits: HOST_ONTOLOGY_QUERY_LIMITS,
    ...(typeof input.module_id === 'string' && input.module_id ? { moduleId: input.module_id } : {}),
    ...(typeof input.entity_id === 'string' && input.entity_id ? { entityId: input.entity_id } : {}),
    ...(typeof input.purpose === 'string' && input.purpose ? { purpose: input.purpose } : {}),
    ...(taskKind ? { taskKind } : {}),
  }, { useBoundary: ONTOLOGY_TASK_USE_BOUNDARY, ...(signal ? { signal } : {}) });
  const bounded = boundCognitionQueryResult(result);
  let readReceipt: 'recorded' | 'no_refs' | 'unavailable' = bounded.readRefs.length ? 'recorded' : 'no_refs';
  if (bounded.readRefs.length) {
    try {
      const { recordOntologyQueryReadReceipt } = await import('../cognition/ontology-shared/query-receipt');
      const receipt = await recordOntologyQueryReadReceipt(derived.userId, derived.taskId, bounded.readRefs, derived.executionId);
      if (!receipt) readReceipt = 'no_refs';
    } catch (error) {
      readReceipt = 'unavailable';
      log.warn('runtime ontology query read receipt failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { content: JSON.stringify({ ...bounded, readReceipt }) };
}

// The worker only sends an offset. Pin a bounded ordering, never the contents
// or a permission grant, for each task/filter/query. Re-read every page.
const searchPages = new Map<string, { snapshot: string; ids: string[]; total: number }>();
const MAX_SEARCH_PAGES = 64;
const LOCAL_SEARCH_WAIT_MS = 10_000;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function completeScores(userId: string, query: string, filtered: RecallAbilityAssetRecord[], cancelled?: AbortSignal | null) {
  const timeout = AbortSignal.timeout(LOCAL_SEARCH_WAIT_MS);
  const signal = cancelled ? AbortSignal.any([cancelled, timeout]) : timeout;
  if (signal.aborted) return;
  let onAbort: () => void;
  const interrupted = new Promise<undefined>(resolve => {
    onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const scores = await Promise.race([interrupted, catalogMatches(userId, query, filtered, { waitForMissing: true, signal })]);
    if (scores && filtered.every(asset => Number.isFinite(scores.get(asset.id)?.semantic))) return scores;
  } catch {
    // A local model failure cannot remove the existing lexical search path.
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function rankKnowledge(filtered: RecallAbilityAssetRecord[], query: string, scores?: Map<string, CatalogMatch>) {
  const normalized = normalizeOntologySearchText(query);
  return filtered.map(asset => {
    const lexical = query ? ontologySearchScore([
      asset.id, asset.title, asset.statement, ...(asset.applicableWhen ?? []), ...(asset.forbiddenWhen ?? []),
    ], query) : 1;
    const match = scores?.get(asset.id);
    const exact = scores && (asset.id === query || normalized && normalizeOntologySearchText(asset.title) === normalized);
    // A short standalone statement can itself supply a substantive headline
    // match (the shared scorer excludes generic conversational bigrams). Weak
    // semantics alone cannot add rows, even at the top of the semantic ranking.
    const corroborated = match && match.semantic >= CATALOG_RETRIEVAL.semanticRankFloor && match.lexical > 0
      && ontologySearchScore([asset.statement], query) > 0;
    return { asset, lexical, exact: Number(!!exact), score: match?.score ?? 0, eligible: lexical > 0 || match?.strong || corroborated };
  }).filter(match => match.eligible)
    .sort((a, b) => b.exact - a.exact || b.score - a.score || b.lexical - a.lexical
      || String(b.asset.updatedAt ?? '').localeCompare(String(a.asset.updatedAt ?? '')) || a.asset.id.localeCompare(b.asset.id))
    .map(match => match.asset);
}

/** Bind the whole authorized corpus to the result. A changed off-page row
 * invalidates totals and nextOffset too, even if the visible count is stable. */
export async function readAbilitySearchCorpus(input: Record<string, unknown>, derived: DerivedTaskScope) {
  const { listKnowledgeRecords, knowledgeActiveVersion } = await import('../cognition/knowledge-service');
  const generation = getActiveUserGeneration();
  const records = (await listKnowledgeRecords(derived.userId, { statuses: ['active'], taskScope: derived }))
    .filter(asset => (input.scope === undefined || asset.scope === input.scope)
      && (input.spaceId === undefined || asset.spaceId === input.spaceId)
      && (input.type === undefined || asset.type === (input.type === 'skill' ? 'skill_method' : input.type)));
  const snapshot = digest([generation, derived, typeof input.query === 'string' ? input.query.trim() : '',
    input.assetIds, input.scope, input.spaceId, input.type, records.map(asset =>
      digest([asset.id, knowledgeActiveVersion(asset), asset.title, asset.statement, asset.type, asset.scope,
        asset.applicableWhen, asset.forbiddenWhen, asset.updatedAt])).sort()]);
  return { records, snapshot };
}

async function runSearchAbilityAssetsTool(input: Record<string, unknown>, derived: DerivedTaskScope,
  scope: CogSeedHostToolScope, generation: number, signal?: AbortSignal | null): Promise<CogSeedHostToolResult> {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const assetIds = [...new Set(stringList(input.assetIds, 6).map(id => id.trim()))];
  const limit = input.k === undefined ? 20 : input.k;
  const offset = input.offset === undefined ? 0 : input.offset;
  if ((input.query !== undefined && typeof input.query !== 'string') || query.length > 400
    || (input.assetIds !== undefined && (!Array.isArray(input.assetIds) || !assetIds.length))
    || typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50
    || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000) {
    return { content: '[E_COGNITION_QUERY_INVALID_INPUT] Invalid ability search parameters', isError: true };
  }

  const { knowledgeActiveVersion } = await import('../cognition/knowledge-service');
  const unavailable = () => scopeError('[E_COGNITION_QUERY_SCOPE_UNAVAILABLE] search interrupted or scope changed').error;
  const accountChanged = () => signal?.aborted || generation !== getActiveUserGeneration()
    || hasActiveUser() && getActiveUserId() !== derived.userId;
  if (accountChanged()) return unavailable();
  const { records: filtered, snapshot } = await readAbilitySearchCorpus(input, derived);
  if (accountChanged()) return unavailable();
  // Embedding and read accounting both yield to changes in task ownership,
  // reception status, or record visibility. Neither operation grants access.
  const revalidate = async () => {
    if (accountChanged()) return;
    const current = await deriveRuntimeTaskScope(scope);
    if (!isDeepStrictEqual(current, derived) || await (await import('./runtime-tool-policy'))
      .isA2AReceptionRequest(scope.userId, scope.requestId, scope.runtimeSessionId)) return;
    const fresh = await readAbilitySearchCorpus(input, derived);
    if (!accountChanged() && fresh.snapshot === snapshot) return fresh;
  };
  const byId = new Map(filtered.map(asset => [asset.id, asset]));
  let matches: RecallAbilityAssetRecord[];
  let pageTotal: number | undefined;
  if (assetIds.length) {
    matches = assetIds.flatMap(id => { const asset = byId.get(id); return asset ? [asset] : []; });
  } else if (!query || !filtered.length && !offset) {
    matches = rankKnowledge(filtered, query);
  } else {
    const key = digest([derived.userId, scope.requestId, scope.runtimeSessionId, query, input.scope, input.spaceId, input.type]);
    const page = offset > 0 ? searchPages.get(key) : undefined;
    if (offset > 0 && (!page || snapshot !== page.snapshot)) {
      searchPages.delete(key);
      return scopeError('[E_COGNITION_QUERY_PAGE_CHANGED] knowledge changed, restart at offset 0').error;
    }
    if (page) {
      matches = page.ids.map(id => byId.get(id)!);
      pageTotal = page.total;
    } else {
      const scores = await completeScores(derived.userId, query, filtered, signal);
      const fresh = await revalidate();
      if (!fresh) {
        searchPages.delete(key);
        return unavailable();
      }
      matches = rankKnowledge(fresh.records, query, scores);
      log.debug('knowledge search ranking', { mode: scores ? 'hybrid' : 'lexical', candidates: fresh.records.length });
      searchPages.delete(key);
      // The token cap can split a page even when k covers every result.
      if (matches.length > 1) {
        searchPages.set(key, { snapshot, total: matches.length, ids: matches.slice(0, 10_050).map(asset => asset.id) });
        if (searchPages.size > MAX_SEARCH_PAGES) searchPages.delete(searchPages.keys().next().value!);
      }
    }
  }

  // Results are source-controlled, so pagination must work without a spill ref.
  const assets: Array<{
    id: string; title: string; type: string; scope: string; version: string; maturity?: string;
    statement?: string; applicableWhen?: string[]; forbiddenWhen?: string[]; bodyTooLarge?: true;
  }> = [];
  const total = pageTotal ?? matches.length;
  const encode = () => JSON.stringify({ assets, total, offset, sourceDigest: snapshot,
    nextOffset: offset + assets.length < total ? offset + assets.length : null });
  for (const asset of matches.slice(offset, offset + limit)) {
    const summary = { id: asset.id, title: asset.title, type: asset.type, scope: asset.scope,
      version: knowledgeActiveVersion(asset), maturity: asset.maturity };
    assets.push(assetIds.length ? { ...summary, statement: asset.statement,
      applicableWhen: asset.applicableWhen, forbiddenWhen: asset.forbiddenWhen } : summary);
    if (esticogseedToolResultTokens(encode()) <= 5_000) continue;
    assets.pop();
    if (assets.length) break;
    assets.push({ ...summary, title: summary.title.slice(0, 240), ...(assetIds.length ? { bodyTooLarge: true } : {}) });
  }
  const bodies = assets.filter(asset => typeof asset.statement === 'string');
  if (bodies.length) {
    const { recordAssetAgentReads } = await import('../cognition/agent-read-accounting');
    await recordAssetAgentReads({ userId: derived.userId, turnId: derived.taskId, spaceId: derived.spaceId },
      bodies.map(asset => ({ assetId: asset.id, assetVersion: asset.version })));
    if (!await revalidate()) return unavailable();
  }
  return accountChanged() ? unavailable() : { content: encode() };
}

export async function runCognitionQueryHostTool(
  name: CognitionQueryHostToolName,
  input: Record<string, unknown>,
  scope: CogSeedHostToolScope,
  signal?: AbortSignal | null,
): Promise<CogSeedHostToolResult> {
  const generation = getActiveUserGeneration();
  try {
    const rejected = rejectUnknownFields(name, input || {});
    if (rejected) return rejected;
    const derived = await deriveRuntimeTaskScope(scope);
    if ('error' in derived) return derived.error;
    if (derived.childTask) {
      return { content: '[E_COGNITION_QUERY_FORBIDDEN] delegated child tasks cannot read conversation cognition', isError: true };
    }
    const receptionTask = await import('./runtime-tool-policy')
      .then(module => module.isA2AReceptionRequest(scope.userId, scope.requestId, scope.runtimeSessionId))
      .catch(() => true);
    if (receptionTask) {
      return { content: '[E_COGNITION_QUERY_FORBIDDEN] reception tasks cannot read owner cognition', isError: true };
    }
    return name === 'search_ability_assets'
      ? await runSearchAbilityAssetsTool(input, derived, scope, generation, signal)
      : await runOntologyTaskQueryTool(input, derived, signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('cognition query host tool failed', { tool: name, error: message });
    return { content: `[E_COGNITION_QUERY_FAILED] ${message}`, isError: true };
  }
}
