// DS-04 stage 1: durable lifecycle gate/tombstone and read-only delete impact.
// No archive/cleanup/restore execution lives here yet.

export type AssistantLifecycleState =
  | 'available'
  | 'deletion_pending'
  | 'archived'
  | 'deleted';

export const ASSISTANT_LIFECYCLE_STATES: readonly AssistantLifecycleState[] =
  ['available', 'deletion_pending', 'archived', 'deleted'];

export interface AssistantLifecycleGate {
  schemaVersion: 1;
  ownerId: string;
  agentId: string;
  state: AssistantLifecycleState;
  /** Canonical preview fingerprint the operation was admitted against. */
  revision: string;
  operationId?: string;
  archiveBatchId?: string;
  updatedAt: string;
}

export interface AssistantLifecycleReceipt {
  schemaVersion: 1;
  ownerId: string;
  agentId: string;
  operationId: string;
  state: AssistantLifecycleState;
  revision: string;
  startedAt: string;
}

export interface AssistantSpaceReference {
  spaceId: string;
  name: string;
  kind: 'direct' | 'base' | 'template';
}

export interface AssistantDeleteImpact {
  schemaVersion: 1;
  agentId: string;
  name: string;
  revision: string;
  lifecycleState: AssistantLifecycleState;
  references: {
    conversations: { total: number; ids: string[] };
    spaces: { total: number; items: AssistantSpaceReference[] };
    routines: { total: number; enabled: number; ids: string[] };
  };
  activity: {
    activeTaskIds: string[];
    waitingTaskIds: string[];
    recoverableTaskIds: string[];
    unknownTaskIds: string[];
  };
  /** Stage 2 fills the strict backup plan; stage 1 reports the known set only. */
  archivePlan: { paths: string[]; complete: boolean };
}

export type AssistantLifecycleErrorCode =
  | 'E_ASSISTANT_LIFECYCLE_INVALID'
  | 'E_ASSISTANT_LIFECYCLE_CORRUPT'
  | 'E_ASSISTANT_LIFECYCLE_BLOCKED'
  | 'E_ASSISTANT_LIFECYCLE_ACTIVE_WORK'
  | 'E_ASSISTANT_LIFECYCLE_REVISION_STALE'
  | 'E_ASSISTANT_LIFECYCLE_ALREADY_PROCESSING';

export class AssistantLifecycleError extends Error {
  readonly code: AssistantLifecycleErrorCode;
  readonly state?: AssistantLifecycleState;
  readonly operationId?: string;
  constructor(code: AssistantLifecycleErrorCode, message: string, extra: {
    state?: AssistantLifecycleState; operationId?: string;
  } = {}) {
    super(message);
    this.name = 'AssistantLifecycleError';
    this.code = code;
    this.state = extra.state;
    this.operationId = extra.operationId;
  }
}

export function isAssistantLifecycleState(value: unknown): value is AssistantLifecycleState {
  return typeof value === 'string' && (ASSISTANT_LIFECYCLE_STATES as readonly string[]).includes(value);
}
