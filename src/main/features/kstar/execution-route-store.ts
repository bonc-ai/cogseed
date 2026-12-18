/**
 * Conversation-level execution-route pin (P1/P2, D10).
 *
 * The route is a HOST decision and it is fixed for one run. It is stored on the
 * conversation's KSTAR task-state record so a turn, a resume and a retry all
 * read the same value; nothing here changes product authorization.
 *
 * Post-cutover resolution order:
 * 1. an open requirement (task in flight) keeps the active route (`joint-v1`);
 * 2. persisted historical `legacy` records normalize to `joint-v1` without
 *    blocking old conversations from loading;
 * 3. explicit or default post-cutover resolution always uses `joint-v1`.
 *
 * A malformed persisted value is reported by
 * `resolveConversationExecutionRoute` as `persistedInvalid` while still
 * resolving safely to `joint-v1`.
 */

import { createLogger } from '../../logger';
import { readConversationTaskState } from './requirement-store';
import { DEFAULT_EXECUTION_ROUTE, type ExecutionRoute } from './execution-contract';

const log = createLogger('kstar.execution-route');

export interface ResolveConversationRouteInput {
  persisted?: unknown;
  /** Optional explicit route request (`joint-v1` only post-cutover). */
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

export function resolveConversationExecutionRoute(
  input: ResolveConversationRouteInput,
): ConversationRouteResolution {
  const persistedKnown = input.persisted === 'legacy' || input.persisted === 'joint-v1';
  const persistedInvalid = input.persisted !== undefined && !persistedKnown;
  const requestedActive = input.requested === 'joint-v1' ? 'joint-v1' as const : undefined;
  if (persistedKnown && input.taskOpen) {
    return { route: DEFAULT_EXECUTION_ROUTE, source: 'pinned_open_task' };
  }
  if (persistedKnown) {
    return { route: DEFAULT_EXECUTION_ROUTE, source: 'persisted' };
  }
  if (requestedActive) {
    return {
      route: requestedActive,
      source: 'requested',
      ...(persistedInvalid ? { persistedInvalid: true } : {}),
    };
  }
  return {
    route: DEFAULT_EXECUTION_ROUTE,
    source: 'default',
    ...(persistedInvalid ? { persistedInvalid: true } : {}),
  };
}

/** Read-only resolution for one turn. Never throws: defaults to `joint-v1`. */
export async function readConversationExecutionRoute(
  userId: string,
  conversationId: string,
  options: { requested?: unknown } = {},
): Promise<ConversationRouteResolution> {
  let persisted: unknown;
  let taskOpen = false;
  try {
    const state = await readConversationTaskState(userId, conversationId);
    persisted = state?.executionRoute;
    taskOpen = Boolean(state?.currentRequirementId);
  } catch (error) {
    log.warn('conversation route state unreadable; using joint-v1', {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { route: DEFAULT_EXECUTION_ROUTE, source: 'default' };
  }
  const resolved = resolveConversationExecutionRoute({
    persisted,
    requested: options.requested,
    taskOpen,
  });
  if (resolved.persistedInvalid) {
    log.warn('persisted execution route invalid; using joint-v1', { conversationId });
  }
  return resolved;
}
