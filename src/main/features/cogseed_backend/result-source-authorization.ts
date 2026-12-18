/** Host-only, local source reauthorization. Raw execution records are the
 * authority index, never Worker/model supplied origin fields or cached prose.
 * Deliberately do not cache permission decisions: toggles apply on every read.
 * History and result reads share this owning service and ancestry checks.
 */
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { filterRuntimeToolCatalogByCapabilities, filterRuntimeToolCatalogByPolicy, getRuntimeToolCatalog } from '../cogseed_runtime/kernel/tools/catalog';
import { promptRecordDigest, type RuntimeHistorySourceCoordinate, type RuntimeHistoryAuthorization } from '../cogseed_runtime/kernel/prompt-transcript';
import { assertRuntimePathAllowed } from '../cogseed_runtime/kernel/tools/protected-paths';
import { isTranscriptToolName } from '../transcript-tool-contract';
import { isGovernedCognitionResult } from '../../util/tool-result-ref';
import type { ResultReadAuthority } from '../../util/tool-result-reader';
import { isToolExecutionUnconfirmed } from '../tool-execution-contract';
import { readNativeRuntimeSession, type NativeRuntimeTurnRecord } from '../cogseed_runtime/kernel/session-store';
import type { RuntimeKernelRequest } from '../cogseed_runtime/kernel/types';
import { promptScopeHash } from '../cogseed_runtime/kernel/prompt-checkpoint';
import { normalizeReadableRuntimePath } from '../cogseed_runtime/kernel/tools/file-tools';
import { combineResultAuthorities } from '../cogseed_runtime/kernel/tools/result-tools';
import { assertCogSeedUserId, assertCogSeedRequestId } from './paths';
import { assertCapabilityScope, canAccessConnector, canAccessConnectorTool, canAccessKbSource, type CogSeedCapabilityScope } from './capability-scope';

function isControlledOrigin(name: string): boolean {
  return isGovernedCognitionResult(name) || ['ontology_task_query', 'search_ability_assets', 'ontology_graph_read'].includes(name);
}

function validIdentity(userId: string, request: RuntimeKernelRequest): boolean {
  try {
    assertCogSeedUserId(userId); assertCogSeedRequestId(request.requestId);
    return request.userId === userId && /^mruntime-[A-Za-z0-9._-]+$/.test(request.runtimeSessionId);
  } catch { return false; }
}

/** No filesystem source read until the owning raw session proves an origin. */
export async function authorizeRuntimeResultSource(userId: string, request: RuntimeKernelRequest, ref: string, scope?: CogSeedCapabilityScope): Promise<ResultReadAuthority | null> {
  if (!validIdentity(userId, request) || typeof ref !== 'string' || !/^[A-Za-z0-9_-]{1,48}\.(?:[a-f0-9]{16}|[a-f0-9]{64})$/.test(ref)) return null;
  try {
    const session = await readNativeRuntimeSession(userId, request.runtimeSessionId);
    const rows = session.records.filter((r): r is NativeRuntimeTurnRecord => r.type === 'turn');
    return await authorizeRef(userId, request, ref, rows, new Set(), scope);
  } catch { return null; }
}

async function authorizeRef(userId: string, request: RuntimeKernelRequest, ref: string, rows: readonly NativeRuntimeTurnRecord[], seen: Set<string>, scope?: CogSeedCapabilityScope, history = false): Promise<ResultReadAuthority | null> {
  if (seen.has(ref) || seen.size >= 32 || isControlledOrigin(ref.split('.')[0])) return null;
  const nextSeen = new Set(seen).add(ref);
  const origins = rows.filter(row => row.role === 'tool' && row.tool?.result.persistedOutput?.ref === ref);
  if (!origins.length) return null;
  const authorities: ResultReadAuthority[] = [];
  for (const row of origins) {
    const authority = await authorizeRecord(userId, request, row, rows, nextSeen, scope, history);
    if (!authority) return null; // Every origin must still be permitted.
    authorities.push(authority);
  }
  return combineResultAuthorities(authorities);
}

/** Shared per-record source checks. History also accepts scoped summary receipts;
 * the default result-read path retains its original source-only admission. */
export async function authorizeRuntimeResultRecord(userId: string, request: RuntimeKernelRequest, row: NativeRuntimeTurnRecord,
  rows: readonly NativeRuntimeTurnRecord[], scope?: CogSeedCapabilityScope, history = false): Promise<ResultReadAuthority | null> {
  return authorizeRecord(userId, request, row, rows, new Set(), scope, history);
}

async function authorizeRecord(userId: string, request: RuntimeKernelRequest, row: NativeRuntimeTurnRecord,
  rows: readonly NativeRuntimeTurnRecord[], seen: Set<string>, scope?: CogSeedCapabilityScope, history = false): Promise<ResultReadAuthority | null> {
  if (!validIdentity(userId, request) || row.role !== 'tool' || !row.tool) return null;
  const { name, input, result } = row.tool;
  if (isControlledOrigin(name) && (!history || seen.size > 0 || row.request_id !== request.requestId)) return null;
  const receipt = result.persistedOutput;
  const own: ResultReadAuthority = {
    ...(receipt?.sourceVersion !== undefined ? { sourceVersion: receipt.sourceVersion } : {}),
    sourceStatus: receipt?.sourceStatus ?? 'unknown', sourceIsError: result.isError === true,
    sourceUnconfirmed: isToolExecutionUnconfirmed(result.execution),
  };
  if (own.sourceVersion !== undefined && !/^[a-f0-9]{64}$/.test(own.sourceVersion)) return null;
  try {
    if (name === 'tool_result_read_chunk' || name === 'tool_result_search') {
      const retrieval = result.retrieval;
      if (typeof input.ref !== 'string' || (retrieval && input.ref.trim() !== retrieval.ref)
        || (!retrieval && (!history || result.isError !== true))) return null;
      const parent = await authorizeRef(userId, request, input.ref.trim(), rows, seen, scope, history);
      if (!parent) return null;
      // A known failed read has no coverage receipt, but its refusal is still
      // replayable when the exact original source is currently authorized.
      if (!retrieval) return combineResultAuthorities([own, { ...parent, sourceVersion: undefined }]);
      // Child bytes have their own version; state/permission follows ancestry.
      return combineResultAuthorities([own, { ...parent, sourceVersion: undefined },
        { sourceStatus: retrieval.sourceStatus, sourceIsError: retrieval.sourceIsError, sourceUnconfirmed: retrieval.sourceUnconfirmed }]);
    }
    if (name === 'office_read') {
      if (request.toolPolicy.fileRead === 'none' || typeof input.path !== 'string') return null;
      const sameScope = row.prompt_scope_hash === promptScopeHash(request);
      // A relative origin belongs to its execution cwd, never today's cwd.
      // Missing cwd leaves the adapter's process.cwd() fallback unproven.
      if (!path.isAbsolute(input.path) && (!sameScope || !request.workingDir || !path.isAbsolute(request.workingDir))) return null;
      const { resolveRuntimeOfficePath, runtimeOfficePathError } = await import('./office-adapter');
      const file = resolveRuntimeOfficePath(input.path, request);
      if (!file || runtimeOfficePathError(file, [...request.readOnlyRoots, ...request.writableRoots], 'read')) return null;
      assertRuntimePathAllowed(userId, file, 'read');
      // History still requires the owning task/actor/capability gate.
      if (history) return await authorizeHistoryReceipt(userId, request, row, rows, scope) ? own : null;
      return own;
    }
    if (['read_file', 'stat_file'].includes(name)) {
      if (request.toolPolicy.fileRead === 'none' || typeof input.path !== 'string') return null;
      normalizeReadableRuntimePath(input.path, { userId, toolPolicy: request.toolPolicy,
        allowedRoots: [...request.readOnlyRoots, ...request.writableRoots] });
      return own;
    }
    if (name === 'call_connector_tool') {
      if (request.toolPolicy.connectors !== 'enabled' || typeof input.connector_id !== 'string'
        || typeof input.tool_name !== 'string' || !input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) return null;
      const id = input.connector_id.trim(), tool = input.tool_name.trim();
      if (!id || !tool) return null;
      const { resolveVisibleConnectors } = await import('../connectors/tools-adapter');
      const { listInstances } = await import('../connectors/manager');
      const { findCatalogEntry } = await import('../connectors/catalog');
      const visible = await resolveVisibleConnectors(userId, request.agentId);
      // A disabled desktop id must never fall through to the parallel store.
      if (listInstances(userId).some(i => i.id === id) || findCatalogEntry(id)) {
        return visible.some(v => v.instance.id === id && v.tools.some(t => t.name === tool)) ? own : null;
      }
      if (request.agentId) return null;
      // Same optional owning-host scope as connector-manager connection/callTool.
      // Production native callers currently omit it; never source it from tool input.
      assertCapabilityScope(userId, scope);
      if (!canAccessConnector(scope, id) || !canAccessConnectorTool(scope, id, tool)) return null;
      const { readCogSeedConnectorSourceMetadata } = await import('./connector-store');
      const metadata = await readCogSeedConnectorSourceMetadata(userId, id);
      return metadata.status === 'connected' && metadata.toolsCache.some(t => t.name === tool)
        && (metadata.enabledSubtools === null || metadata.enabledSubtools.includes(tool)) ? own : null;
    }
    // Shell/skills/search can contain several sources. Only exact original
    // scope + current policy is provable; never infer roots from output text.
    if (row.prompt_scope_hash !== promptScopeHash(request)) return null;
    if (name === 'bash') return request.toolPolicy.shell !== 'none' && request.readOnlyRoots.length + request.writableRoots.length > 0 ? own : null;
    if (name === 'run_skill') {
      if (request.toolPolicy.skillRun === 'none' || typeof input.skill_id !== 'string' || !request.allowedSkillIds.includes(input.skill_id)) return null;
      // The scope hash includes the entire allowlist and all version pins.
      return request.skillVersionPins.some(pin => pin.skillId === input.skill_id && pin.version && pin.manifestHash) ? own : null;
    }
    // History summary receipts do not grant a new Result Store read capability.
    if (history && (name === 'write_file' || name === 'edit_file')) {
      if (typeof input.path !== 'string') return null;
      assertRuntimePathAllowed(userId, input.path, 'write');
      return request.toolPolicy.fileWrite !== 'none' && typeof input.path === 'string'
        && (request.toolPolicy.fileWrite === 'all' || (await import('../../util/path-sandbox')).isPathAllowed(input.path, request.writableRoots)) ? own : null;
    }
    if (history && (isTranscriptToolName(name) || ['list_skills', 'list_connector_tools', 'kstar_forecast'].includes(name))) return own;
    if (name === 'search_files' || name === 'grep_files') return request.toolPolicy.fileRead !== 'none' && request.readOnlyRoots.length + request.writableRoots.length > 0 ? own : null;
    if (history && await authorizeHistoryReceipt(userId, request, row, rows, scope)) return own;
    return null;
  } catch { return null; }
}

/** Additional catalog receipts are prompt-only. Never reached by ordinary ref
 * reads. The active persisted task/session/actor and existing catalog gates are
 * required in addition to the raw-session coordinate/digest proof. No action is
 * re-executed here. Domain/KB reads are fresh originals only: this is not a grant
 * for a later request or a Result Store descendant. */
async function authorizeHistoryReceipt(userId: string, request: RuntimeKernelRequest, row: NativeRuntimeTurnRecord,
  rows: readonly NativeRuntimeTurnRecord[], capabilityScope?: CogSeedCapabilityScope): Promise<boolean> {
  const { name, input } = row.tool!;
  const hostScope = { userId, requestId: request.requestId, runtimeSessionId: request.runtimeSessionId,
    readOnlyRoots: request.readOnlyRoots, writableRoots: request.writableRoots, workingDir: request.workingDir };
  const { currentRuntimeOntologyMdResult, deriveRuntimeTaskScope } = await import('./cognition-query-host-adapter');
  const derived = await deriveRuntimeTaskScope(hostScope);
  if ('error' in derived || derived.agentId !== request.agentId) return false;
  assertCapabilityScope(userId, capabilityScope);
  const { resolveRuntimeCapabilities } = await import('./messaging-capability-policy');
  const capabilities = await resolveRuntimeCapabilities(userId, request.requestId, request.runtimeSessionId);
  const catalog = filterRuntimeToolCatalogByPolicy(filterRuntimeToolCatalogByCapabilities(getRuntimeToolCatalog(), capabilities), request.toolPolicy);
  if (!catalog.some(tool => tool.name === name)) return false;
  const { isPathAllowed } = await import('../../util/path-sandbox');
  const allowedPath = (raw: unknown, action: 'read' | 'write') => {
    if (typeof raw !== 'string' || !raw.trim()) return false;
    const file = path.resolve(request.workingDir ?? '.', raw);
    assertRuntimePathAllowed(userId, file, action);
    return isPathAllowed(file, action === 'write' ? request.writableRoots : [...request.readOnlyRoots, ...request.writableRoots]);
  };
  switch (name) {
    case 'office_read': case 'office_create': case 'office_edit': case 'office_render': {
      const { resolveRuntimeOfficePath, runtimeOfficePathError } = await import('./office-adapter');
      const file = resolveRuntimeOfficePath(input.path, hostScope);
      const write = name === 'office_create' || name === 'office_edit';
      return !runtimeOfficePathError(file, write ? request.writableRoots : [...request.readOnlyRoots, ...request.writableRoots], write ? 'write' : 'read')
        && allowedPath(input.path, write ? 'write' : 'read');
    }
    case 'publish_outputs': {
      if (!Array.isArray(input.paths)) return false;
      const { resolveRuntimePublishRequestedPaths } = await import('./publish-runtime-outputs');
      const requested = resolveRuntimePublishRequestedPaths(input.paths, request.workingDir);
      if (input.paths.length > 0 && requested.length === 0) return false;
      const { collectRuntimeWrittenPaths } = await import('./runtime-written-paths');
      // Only earlier successful writes in this raw session prove publication.
      const written = collectRuntimeWrittenPaths(rows.slice(0, rows.indexOf(row)), request.workingDir, {
        includeBrowserScreenshots: true,
      });
      return requested.every(file => allowedPath(file, 'write') && written.has(file));
    }
    case 'browser_open': {
      const { publicUrl } = await import('./browser-manager');
      return typeof input.url === 'string' && !!publicUrl(input.url);
    }
    case 'browser_snapshot': case 'browser_click': case 'browser_type':
      // Browser storage and references are keyed by user + runtime session in
      // the owning manager. The accepted raw receipt proves that invocation.
      return true;
    case 'browser_screenshot': {
      const { browserScreenshotPathAllowed } = await import('./browser-manager');
      return (input.path === undefined || typeof input.path === 'string')
        && browserScreenshotPathAllowed(input.path as string | undefined, hostScope)
        && (input.path === undefined || path.extname(input.path as string).toLowerCase() === '.png');
    }
    case 'ontology_task_query': case 'search_ability_assets': {
      if (row.request_id !== request.requestId) return false;
      // Cognition's owning query adapter rejects child/reception reads. A
      // receipt cannot inherit a grant after its task loses that authority.
      const { isA2AReceptionRequest } = await import('./runtime-tool-policy');
      if (derived.childTask || await isA2AReceptionRequest(userId, request.requestId, request.runtimeSessionId)) return false;
      if (row.tool!.result.isError) return true;
      if (name === 'search_ability_assets') {
        // An old page is not a read grant. Recheck its exact record versions
        // without re-running retrieval, embedding, or recording another read.
        const { readAbilitySearchCorpus } = await import('./cognition-query-host-adapter');
        const { knowledgeActiveVersion } = await import('../cognition/knowledge-service');
        const { records: readable, snapshot } = await readAbilitySearchCorpus(input, derived);
        const byId = new Map(readable.map(record => [record.id, record]));
        const { assets, total, sourceDigest } = JSON.parse(row.tool!.result.content);
        return sourceDigest === snapshot && Array.isArray(assets) && Number.isSafeInteger(total) && total <= readable.length && assets.every(item => {
          const record = byId.get(item.id);
          return !!record && item.version === knowledgeActiveVersion(record)
            && (item.title === record.title || item.title === record.title.slice(0, 240))
            && (item.statement === undefined || item.statement === record.statement
              && isDeepStrictEqual(item.applicableWhen, record.applicableWhen)
              && isDeepStrictEqual(item.forbiddenWhen, record.forbiddenWhen));
        });
      }
      const parsed = JSON.parse(row.tool!.result.content);
      if (parsed.source !== 'ontology-md') {
        const { shouldPreferOntologyMdForStanding } = await import('../cognition/ontology-md/standing');
        return !shouldPreferOntologyMdForStanding(userId);
      }
      const { readReceipt: _receipt, ...recorded } = parsed;
      return isDeepStrictEqual(recorded, await currentRuntimeOntologyMdResult(input, derived));
    }
    case 'ontology_graph_read':
      return row.request_id === request.requestId;
    case 'read_mate_kb':
      return row.request_id === request.requestId && typeof input.source_id === 'string'
        && canAccessKbSource(capabilityScope, input.source_id);
    case 'search_mate_kb':
      // No exact search-source set in this raw contract under a restricted KB
      // slice. Do not infer one from capped model-visible text.
      return row.request_id === request.requestId && !capabilityScope?.allowedKbSourceIds;
    case 'ontology_projection_apply':
      return row.request_id === request.requestId && allowedPath(input.record_path, 'read');
    case 'cogseed_delegate': case 'cogseed_join': case 'cogseed_tasks': case 'cogseed_cancel':
    case 'cogseed_retry_step': case 'cogseed_skip_step': case 'cogseed_resume_workflow': case 'cogseed_workflow':
    case 'messaging_list_targets': case 'messaging_send': case 'p3394_send':
      // The same owning capability resolver and catalog gates as dispatch.
      return true;
    default: return false; // New catalog entries require explicit source rules.
  }
}

/** Host envelope selects identity/session; Worker only supplies coordinates and
 * digests. Never accept connector ids, tool names, or private bodies here. */
export async function authorizeRuntimeHistorySources(userId: string, request: RuntimeKernelRequest,
  sources: readonly RuntimeHistorySourceCoordinate[], scope?: CogSeedCapabilityScope): Promise<RuntimeHistoryAuthorization | null> {
  if (!validIdentity(userId, request) || !Array.isArray(sources)
    || !sources.every(s => s && Number.isSafeInteger(s.rawIndex) && s.rawIndex >= 0
      && typeof s.sourceDigest === 'string' && /^[a-f0-9]{64}$/.test(s.sourceDigest)
      && Object.keys(s).every(k => k === 'rawIndex' || k === 'sourceDigest'))
    || new Set(sources.map(s => s.rawIndex)).size !== sources.length) return null;
  try {
    const session = await readNativeRuntimeSession(userId, request.runtimeSessionId);
    const rows = session.records.filter((r): r is NativeRuntimeTurnRecord => r.type === 'turn');
    const result: RuntimeHistoryAuthorization = { allowed: [], denied: [] };
    for (const source of sources) {
      const row = rows[source.rawIndex];
      if (!row || promptRecordDigest(row) !== source.sourceDigest) {
        result.denied.push({ rawIndex: source.rawIndex, reason: 'record_changed' });
      } else if (await authorizeRuntimeResultRecord(userId, request, row, rows, scope, true)) result.allowed.push(source.rawIndex);
      else result.denied.push({ rawIndex: source.rawIndex, reason: 'source_unavailable' });
    }
    return result;
  } catch { return null; }
}
