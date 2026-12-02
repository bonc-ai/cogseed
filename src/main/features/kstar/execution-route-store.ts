/**
 * Conversation-level execution-route pin (P1/P2, D10).
 *
 * The route is a HOST decision and it is fixed for one run. It is stored on the
 * conversation's KSTAR task-state record so a turn, a resume and a retry all
 * read the same value; nothing here changes product authorization.
 *
 * Resolution order (documented, fail-safe):
 * 1. an open requirement (task in flight) keeps the persisted route — a run
 *    never switches loop mid-flight, even if the operator flag changed;
 * 2. otherwise an explicit persisted value wins;
 * 3. otherwise the operator rollout flag `COGSEED_KSTAR_EXECUTION_ROUTE` may
 *    open `joint-v1` for this process;
 * 4. otherwise `legacy`, which is byte-identical to the pre-existing behaviour.
 *
 * A malformed persisted value is a hold for reads (treated as legacy) and is
 * reported by `resolveConversationExecutionRoute` as `persisted_invalid`; it is
 * never guessed into joint-v1.
 */

import { createLogger } from '../../logger';
import { readConversationTaskState, replaceConversationTaskState } from './requirement-store';
import type { ExecutionRoute } from './execution-contract';

export const EXECUTION_ROUTE_ENV = 'COGSEED_KSTAR_EXECUTION_ROUTE';

const log = createLogger('kstar.execution-route');

export interface ResolveConversationRouteInput {
  persisted?: unknown;
  /** Operator rollout flag value (env or explicit test input). */
  requested?: unknown;
  /** True when a requirement is still open for this conversation. */
  taskOpen?: boolean;
}

export interface ConversationRouteResolution {
  route: ExecutionRoute;
  /** Where the route came from; useful in a turn's trace line. */
  source: 'persisted' | 'requested' | 'default' | 'pinned_open_task';
  /** True when the persisted value could not be understood. */
  persistedInvalid?: boolean;
}

export function readRouteEnvOverride(env: NodeJS.ProcessEnv = process.env): ExecutionRoute | undefined {
  const raw = String(env[EXECUTION_ROUTE_ENV] || '').trim();
  if (!raw) return undefined;
  return raw === 'joint-v1' || raw === 'legacy' ? raw : undefined;
}

export function resolveConversationExecutionRoute(
  input: ResolveConversationRouteInput,
): ConversationRouteResolution {
  const persistedValid = input.persisted === 'legacy' || input.persisted === 'joint-v1'
    ? input.persisted as ExecutionRoute
    : undefined;
  const persistedInvalid = input.persisted !== undefined && persistedValid === undefined;
  const requested = input.requested === 'legacy' || input.requested === 'joint-v1'
    ? input.requested as ExecutionRoute
    : undefined;
  if (persistedValid && input.taskOpen) {
    return { route: persistedValid, source: 'pinned_open_task' };
  }
  if (persistedValid) return { route: persistedValid, source: 'persisted' };
  if (requested) return { route: requested, source: 'requested' };
  return {
    route: 'legacy',
    source: 'default',
    ...(persistedInvalid ? { persistedInvalid: true } : {}),
  };
}

/** Read-only resolution for one turn. Never throws: a broken state is legacy. */
export async function readConversationExecutionRoute(
  userId: string,
  conversationId: string,
  options: { requested?: unknown; env?: NodeJS.ProcessEnv } = {},
): Promise<ConversationRouteResolution> {
  let persisted: unknown;
  let taskOpen = false;
  try {
    const state = await readConversationTaskState(userId, conversationId);
    persisted = state?.executionRoute;
    taskOpen = Boolean(state?.currentRequirementId);
  } catch (error) {
    log.warn('conversation route state unreadable; using legacy', {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { route: 'legacy', source: 'default' };
  }
  const requested = options.requested ?? readRouteEnvOverride(options.env);
  const resolved = resolveConversationExecutionRoute({ persisted, requested, taskOpen });
  if (resolved.persistedInvalid) {
    log.warn('persisted execution route invalid; using legacy', { conversationId });
  }
  return resolved;
}

/**
 * Host-only write. Used by tests and future host surfaces; a route cannot be
 * changed while a requirement is open (one run, one loop).
 */
export async function setConversationExecutionRoute(
  userId: string,
  conversationId: string,
  route: ExecutionRoute,
): Promise<ConversationRouteResolution> {
  if (route !== 'legacy' && route !== 'joint-v1') throw new Error('invalid execution route');
  const state = await readConversationTaskState(userId, conversationId);
  if (state?.currentRequirementId && (state.executionRoute ?? 'legacy') !== route) {
    return { route: state.executionRoute ?? 'legacy', source: 'pinned_open_task' };
  }
  const base = state ?? {
    schemaVersion: 1 as const,
    ownerId: userId,
    id: conversationId,
    conversationId,
    taskComplete: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await replaceConversationTaskState(userId, {
    ...(base as Record<string, unknown>),
    executionRoute: route,
    updatedAt: new Date().toISOString(),
  } as never);
  return { route, source: 'requested' };
}
