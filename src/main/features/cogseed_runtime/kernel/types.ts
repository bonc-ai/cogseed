import type { RuntimeAttachment, RuntimeContextItem, RuntimeSkillVersionPin } from '../protocol';

export type RuntimeKernelEventType =
  | 'started'
  | 'model_delta'
  | 'tool_call'
  | 'tool_result'
  | 'kstar_forecast'
  /** joint-v1 only: how the first-round machine prediction block resolved.
   *  Metadata only (`status`/`code`/`forecast`); never user-visible text. */
  | 'forecast'
  | 'result'
  | 'error'
  | 'cancelled';

export interface RuntimeToolPolicy {
  fileRead: 'none' | 'explicit_roots' | 'all';
  fileWrite: 'none' | 'explicit_writable_roots' | 'all';
  shell: 'none' | 'low_risk_only' | 'allow_with_confirmation';
  skillRun: 'none' | 'allowlisted_skills';
  network: 'none';
  connectors: 'none' | 'enabled';
}

export interface RuntimeKernelRequest {
  userId: string;
  requestId: string;
  runtimeSessionId: string;
  /** Root task id of the delegation tree (observability only). */
  traceId?: string;
  task: string;
  context: RuntimeContextItem[];
  attachments: RuntimeAttachment[];
  readOnlyRoots: string[];
  writableRoots: string[];
  toolPolicy: RuntimeToolPolicy;
  /** Main-process-derived capability grants (see protocol.RuntimeRunRequest). */
  capabilities: string[];
  agentId?: string;
  executionKind: 'cogseed-native';
  allowedSkillIds: string[];
  skillVersionPins: RuntimeSkillVersionPin[];
  /** Optional cap on executed tool calls; absent keeps the previous behaviour. */
  maxToolCalls?: number;
  modelProfile?: string;
  workingDir?: string;
  workspaceRoot?: string;
}

export interface RuntimeKernelEvent {
  type: RuntimeKernelEventType;
  requestId: string;
  runtimeSessionId: string;
  text?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface RuntimeKernelRunOptions {
  signal?: AbortSignal | null;
}

export interface RuntimeKernelSessionSummary {
  runtimeSessionId: string;
  version: number;
  kernel: 'cogseed-agent-native';
  recordCount: number;
  lastRequestId?: string;
}
