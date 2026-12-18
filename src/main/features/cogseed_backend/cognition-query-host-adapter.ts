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
import { CATALOG_RETRIEVAL } from '../recall/catalog-params';
import { catalogMatches, type CatalogMatch } from '../recall/catalog-relevance';
import type { RecallAbilityAssetRecord } from '../recall/candidate-service';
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
export async function currentRuntimeOntologyMdResult(input: Record<string, unknown>, derived: DerivedTaskScope) {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const exactRule = MARKDOWN_RULE_ID.exec(query);
  if (!query || (!exactRule && query.length > 200)) return undefined;
  const requestedModule = typeof input.module_id === 'string' && input.module_id ? input.module_id : undefined;
  const explicitMarkdown = Boolean(exactRule || requestedModule?.startsWith('md:'));
  const { shouldPreferOntologyMdForStanding } = await import('../cognition/ontology-md/standing');
  if (!explicitMarkdown && !shouldPreferOntologyMdForStanding(derived.userId)) return undefined;
  if (requestedModule) validateOntologyId(requestedModule.startsWith('md:') ? requestedModule.slice(3) : requestedModule);

  const { boundOntologyMdTaskTopic, ontologyMdTaskContext, readOntologyMdTaskTopic } = await import('../cognition/ontology-md/task-read');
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
    const { runOntologyMdTaskQuery } = await import('../cognition/ontology-md/query');
    const purpose = typeof input.purpose === 'string' && input.purpose ? input.purpose : undefined;
    const result = runOntologyMdTaskQuery({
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
    });
    return { ...boundCognitionQueryResult(result, HOST_ONTOLOGY_QUERY_MAX_CHARS - 500), source: 'ontology-md' as const,
      usageReceiptPolicy: ONTOLOGY_TASK_USAGE_RECEIPT_POLICY };
  }
  const moduleId = exactRule ? `md:${exactRule[1]}` : requestedModule;
  const result = readOntologyMdTaskTopic(derived.userId, query, moduleId, context, exactRule?.[2]);
  return {
    ...boundOntologyMdTaskTopic(result, HOST_ONTOLOGY_QUERY_MAX_CHARS - 500),
    usageReceiptPolicy: ONTOLOGY_TASK_USAGE_RECEIPT_POLICY,
  };
}

async function runOntologyTaskQueryTool(
  input: Record<string, unknown>,
  derived: DerivedTaskScope,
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
  const markdown = await currentRuntimeOntologyMdResult(input, derived);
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
  const { runOntologyTaskQuery } = await import('../cognition/ontology-md/task-query');
  const result = await runOntologyTaskQuery({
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
  });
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
    const { recordAssetAgentReads } = await import('../recall/agent-read-accounting');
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
      : await runOntologyTaskQueryTool(input, derived);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('cognition query host tool failed', { tool: name, error: message });
    return { content: `[E_COGNITION_QUERY_FAILED] ${message}`, isError: true };
  }
}
