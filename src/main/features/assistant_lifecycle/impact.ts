// Read-only DS-04 delete impact. Strict owning queries are the sole reference
// sources. Raw persisted target configuration is never display-enriched or
// normalized away. Missing/unreadable activity is an error, never no work.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { agentDefinitionFile, userMarketplaceAgentDir } from '../../paths';
import { readJson, safeId } from '../../storage';
import { listAssistantConversationReferencesStrict } from '../chats';
import { listAssistantRoutineReferencesStrict } from '../auto_tasks';
import { listAssistantSpaceReferencesStrict } from '../spaces';
import { readAssistantLifecycleGate } from './store';
import { withAssistantLifecycleGateLock } from './admission';
import type {
  AssistantDeleteImpact, AssistantLifecycleGate, AssistantLifecycleState,
  AssistantSpaceReference,
} from './types';
import { AssistantLifecycleError } from './types';

type Activity = AssistantDeleteImpact['activity'];
export interface AssistantLifecycleImpactDeps {
  listConversations?: (userId: string, agentId: string) => Promise<string[]>;
  listRoutines?: (userId: string, agentId: string) => Promise<Array<{ id: string; enabled: boolean }>>;
  listSpaceReferences?: (userId: string, agentId: string) => Promise<AssistantSpaceReference[]>;
  readActivity?: (userId: string, agentId: string) => Promise<Activity>;
}

function invalid(message: string): never {
  throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_INVALID', message);
}

async function present(file: string): Promise<boolean> {
  try { await fs.stat(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Read the same selected physical target as agents, without its tolerant
 * fallback, schema projection, skill/memory enrichment or enabled caches. */
async function readTarget(userId: string, agentId: string): Promise<Record<string, unknown> & { name: string }> {
  if (!safeId(userId) || !safeId(agentId) || agentId === 'commander') invalid('unsupported assistant target');
  // Marketplace wins a collision. Even a broken selected definition must not
  // let a custom collision become a deletable target.
  if (await present(path.join(userMarketplaceAgentDir(userId, agentId), 'agent.json'))) {
    invalid('only user-created native assistants support lifecycle operations');
  }
  const raw = await readJson<unknown>(agentDefinitionFile(userId, agentId), { strict: true });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('invalid assistant definition');
  const row = raw as Record<string, unknown>;
  if (row.agent_id !== agentId || typeof row.name !== 'string' || !row.name.trim()
      || typeof row.workflow !== 'string'
      || (row.source !== undefined && row.source !== 'custom')
      || row.seed_source !== undefined || row.bundled === true
      || row.interaction_mode !== undefined) {
    invalid('unsupported or invalid assistant definition');
  }
  if (row.runtime !== undefined) {
    const runtime = row.runtime;
    if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)
        || (runtime as Record<string, unknown>).kind !== 'in_process') invalid('unsupported assistant runtime');
  }
  return row as Record<string, unknown> & { name: string };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row).sort().map((key) => `${JSON.stringify(key)}:${canonical(row[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function idSet(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id)) invalid('invalid assistant reference/activity set');
  return [...new Set(value as string[])].sort();
}

function targetConfiguration(target: Record<string, unknown>): Record<string, unknown> {
  // Exclude only known volatile metadata; unknown persisted configuration is
  // intentionally retained. Inputs/options/workflow remain ordered sequences.
  const { created_at: _created, updated_at: _updated, stats: _stats, runtime_stats: _runtimeStats, ...config } = target;
  for (const key of ['skill_list', 'enabled_connectors']) {
    if (config[key] !== undefined) config[key] = idSet(config[key]);
  }
  if (config.tools && typeof config.tools === 'object' && !Array.isArray(config.tools)) {
    const tools = { ...config.tools as Record<string, unknown> };
    for (const key of ['allow', 'deny']) if (tools[key] !== undefined) tools[key] = idSet(tools[key]);
    config.tools = tools;
  }
  return config;
}

async function readActivityDefault(userId: string, agentId: string): Promise<Activity> {
  // The execution owner supplies this strict reader. Lazy loading keeps an
  // unavailable reader a fail-closed impact error, not a module-load failure
  // that would also prevent injected composition readers from operating.
  const modulePath = './activity';
  const owner = await import(modulePath) as {
    readAssistantLifecycleActivityStrict?: (uid: string, id: string) => Promise<Activity>;
  };
  if (typeof owner.readAssistantLifecycleActivityStrict !== 'function') invalid('assistant activity reader unavailable');
  return owner.readAssistantLifecycleActivityStrict(userId, agentId);
}

/** Public snapshot: gate and all owning reads share one lifecycle lock. */
export async function readAssistantDeleteImpact(
  userId: string,
  agentId: string,
  deps: AssistantLifecycleImpactDeps = {},
): Promise<AssistantDeleteImpact> {
  return withAssistantLifecycleGateLock(userId, agentId, () =>
    readAssistantDeleteImpactAdmitted(userId, agentId, deps));
}

/** Internal read-only composition for the lifecycle service. The caller must
 * already hold this (userId, agentId) lifecycle lock; this reader never takes
 * admission or calls a public lock-taking reader. No writes happen here. */
export async function readAssistantDeleteImpactAdmitted(
  userId: string,
  agentId: string,
  deps: AssistantLifecycleImpactDeps = {},
): Promise<AssistantDeleteImpact> {
  try {
    const agent = await readTarget(userId, agentId);
    const gate = await readAssistantLifecycleGate(userId, agentId);
    const [conversations, routines, spaces, rawActivity] = await Promise.all([
      (deps.listConversations ?? listAssistantConversationReferencesStrict)(userId, agentId),
      (deps.listRoutines ?? listAssistantRoutineReferencesStrict)(userId, agentId),
      (deps.listSpaceReferences ?? listAssistantSpaceReferencesStrict)(userId, agentId),
      (deps.readActivity ?? readActivityDefault)(userId, agentId),
    ]);
    const conversationIds = idSet(conversations);
    const routineMap = new Map<string, { id: string; enabled: boolean }>();
    if (!Array.isArray(routines)) invalid('invalid assistant routine references');
    for (const routine of routines) {
      if (!routine || typeof routine.id !== 'string' || !routine.id || typeof routine.enabled !== 'boolean') invalid('invalid assistant routine reference');
      const previous = routineMap.get(routine.id);
      if (previous && previous.enabled !== routine.enabled) invalid('ambiguous assistant routine reference');
      routineMap.set(routine.id, { id: routine.id, enabled: routine.enabled });
    }
    const routineItems = [...routineMap.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const spaceMap = new Map<string, AssistantSpaceReference>();
    if (!Array.isArray(spaces)) invalid('invalid assistant space references');
    for (const reference of spaces) {
      if (!reference || typeof reference.spaceId !== 'string' || !reference.spaceId
          || typeof reference.name !== 'string' || !['direct', 'base', 'template'].includes(reference.kind)) invalid('invalid assistant space reference');
      const item = { spaceId: reference.spaceId, name: reference.name, kind: reference.kind };
      spaceMap.set(canonical(item), item);
    }
    const spaceItems = [...spaceMap.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, item]) => item);
    if (!rawActivity || typeof rawActivity !== 'object') invalid('invalid assistant activity');
    const activity: Activity = {
      activeTaskIds: idSet(rawActivity.activeTaskIds),
      waitingTaskIds: idSet(rawActivity.waitingTaskIds),
      recoverableTaskIds: idSet(rawActivity.recoverableTaskIds),
      unknownTaskIds: idSet(rawActivity.unknownTaskIds),
    };
    const references = {
      conversations: { total: conversationIds.length, ids: conversationIds },
      spaces: { total: spaceItems.length, items: spaceItems },
      routines: {
        total: routineItems.length,
        enabled: routineItems.filter(routine => routine.enabled).length,
        ids: routineItems.map(routine => routine.id),
      },
    };
    const archivePlan = {
      paths: [
        `cloud/agents/${agentId}`,
        `cloud/chats/agent/${agentId}`,
        `cloud/sessions/agent-${agentId}.jsonl`,
        `cloud/sessions/agent-${agentId}.tool-results`,
      ],
      complete: false,
    };
    const revision = crypto.createHash('sha256').update(canonical({
      target: targetConfiguration(agent), references, routines: routineItems, activity, archivePlan,
    })).digest('hex');
    const lifecycleState: AssistantLifecycleState = gate?.state ?? 'available';
    return { schemaVersion: 1, agentId, name: agent.name, revision, lifecycleState, references, activity, archivePlan };
  } catch (error) {
    if (error instanceof AssistantLifecycleError) throw error;
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_INVALID',
      `assistant impact read failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function impactMatchesGate(impact: AssistantDeleteImpact, gate: AssistantLifecycleGate | null): boolean {
  return !!gate && gate.revision === impact.revision;
}
