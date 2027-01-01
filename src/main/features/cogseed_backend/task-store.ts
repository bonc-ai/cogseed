import { STATUS_EVENT, EVENT_STATUS, canTransitionTask, canPurgeTask, isAttemptTerminal, isFinalTaskStatus } from './task-status';
import { isTaskReviewReason } from '../../../shared/task-review';
import { taskLearningMetadata, type TaskLearningMetadata } from './types';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import { logErrorSummary, maskId } from '../../util/log-redact';
import { genId12, nowIso, removeJsonlStream, safeId, writeJson } from '../../storage';
import { CogSeedTaskEventAppendUncertainError, appendCogSeedTaskEvent, findCogSeedTaskEvent, readCogSeedTaskEvents } from './event-store';
import { fileEditLock } from '../../util/locks';
import { getOrCreateDeviceId } from '../../util/device_identity';
import { parseMilestones } from './milestone-evidence';
import {
  assertCogSeedRequestId,
  assertCogSeedAgentId,
  assertCogSeedConversationId,
  assertCogSeedCoordinationId,
  assertCogSeedTaskId,
  assertCogSeedUserId,
  cogseedRequestClaimFile,
  cogseedTaskEventsFile,
  cogseedTaskFile,
  cogseedTaskProjectionFile,
  cogseedTasksDirectory,
} from './paths';
import {
  getOrCreateCogSeedAgentSession,
  getOrCreateCogSeedSession,
  clearCogSeedSessionActiveTask,
  readCogSeedSession,
  setCogSeedSessionActiveTask,
} from './session-store';
import { resolveCogSeedSessionIdentity } from './actor-session-facade';
import {
  COGSEED_AGENT_BACKEND_SCHEMA_VERSION,
  type CogSeedRequestClaim,
  type CogSeedSessionRecord,
  type CogSeedTaskEventType,
  type CogSeedTaskRecord,
  type CogSeedTaskStatus,
  type CogSeedLocalCliConfig,
  type CogSeedTaskSkillVersionPin,
} from './types';
import { ensureSkillRuntimeSnapshot } from '../skills/runtime-snapshot-service';
import {
  hubPinIdentity, isHubManagedContent, resolveHubPinnedTree,
} from '../marketplace/version-store';
import { readDisabledSets } from '../component_enabled';
import { isContentDisabled } from '../marketplace/installed-version';
import { canonicalCogSeedRequestJson, cogSeedRequestFingerprint } from './request-fingerprint';
import { parseHostAcceptance } from '../kstar/execution-contract';

const COGSEED_TASK_STATUSES = new Set<string>([
  'planned',
  'created',
  'queued',
  'running',
  'waiting_user',
  'completed',
  'failed',
  'cancelled',
  'recoverable',
    // Decision 1B: a promoted run keeps going outside the turn.
    'background',
]);

export {
  getOrCreateCogSeedAgentSession,
  getOrCreateCogSeedSession,
  readCogSeedSession,
  listCogSeedSessions,
  setCogSeedSessionActiveTask,
  setCogSeedSessionDisplayName,
} from './session-store';

export interface CreateCogSeedTaskInput extends TaskLearningMetadata {
  /** Host-only new admission fence, never persisted or fingerprinted. */
  isCurrent?: () => boolean;
  requestId: string;
  task: string;
  initialStatus?: 'created' | 'planned';
  spaceId?: string;
  worktreeName?: string;
  sessionId?: string;
  conversationId?: string;
  agentId?: string;
  executionKind?: 'cogseed-native' | 'local-cli' | 'group-chat';
  /** Host-pinned KSTAR execution loop; absent means `legacy`. */
  executionRoute?: 'legacy' | 'joint-v1';
  /** Host-defined acceptance assertions; the model cannot supply these. */
  acceptance?: unknown[];
  /** Host-defined milestone evidence declarations (D08/WP8). */
  milestones?: Array<{ id: string; goal: string; requiredEvidence: string[] }>;
  groupChatRunId?: string;
  groupChatTurnId?: string;
  groupChatSourceMessageId?: string;
  groupChatMessageId?: string;
  groupChatActorKind?: 'commander' | 'agent' | 'worker';
  groupChatWorkflowRunId?: string;
  groupChatWorkflowStepId?: string;
  allowedSkillIds?: string[];
  skillVersionPins?: CogSeedTaskSkillVersionPin[];
  skillVersionPinStatus?: 'pinned' | 'unpinned';
  /** Internal retry path: preserve the already-persisted reference even when
   * a legacy version envelope cannot be re-read during migration. */
  preserveSkillVersionPins?: boolean;
  localCli?: CogSeedLocalCliConfig;
  profileId?: string;
  abilityAssetIds?: string[];
  workingDir?: string;
  retryOfTaskId?: string;
  coordinationId?: string;
  parentTaskId?: string;
  coordinationDepth?: number;
  kstarTaskId?: string;
  kstarRequirementId?: string;
  kstarProjectionId?: string;
  kstarForecastId?: string;
}

export interface CreateCogSeedTaskResult {
  task: CogSeedTaskRecord;
  created: boolean;
}

export interface AdmitPlannedCogSeedTaskInput extends CreateCogSeedTaskInput {
  runtimeWorkerId: string;
}

/**
 * 去掉被内容级停用的 Hub 内容（specs/010 FR-042 / FR-043）。
 *
 * **停用状态只在这里读一次**——即产生 pin 的这一刻。解析 pin 的路径**永不读它**
 * （见 `skill-tools.ts` 的来源分派），所以停用**不会中止已经开始的使用**：
 * 那次使用的 allowlist 与 pin 早已落盘，本函数影响不到它。
 *
 * 阻断方式是**不把它放进 allowlist**：运行时对 allowlist 外的 Skill 本就拒绝执行，
 * 因此无需在执行期再读一次状态，也不会有第二处停用判定。
 *
 * ⚠️ **不碰用户自己的启停选择**。恢复（status 不再是 `disabled`）之后，该内容自然
 * 重新进入 allowlist，用户原有的启停选择保持原样——不是「一律启用」（FR-044）。
 */
function withoutDisabledContent(userId: string, skillIds: string[]): string[] {
  const userDisabled = readDisabledSets(userId).skills;
  return skillIds.filter((skillId) => {
    if (userDisabled.has(skillId)) return false;
    if (!isHubManagedContent(userId, skillId)) return true;
    return !isContentDisabled(userId, skillId);
  });
}

async function resolveSkillVersionPins(
  userId: string,
  allowedSkillIds: string[] | undefined,
  requested: CogSeedTaskSkillVersionPin[] | undefined,
  preserveRequested: boolean,
  use: Pick<CreateCogSeedTaskInput, 'agentId' | 'conversationId' | 'spaceId'>,
  guards: Array<() => void>,
): Promise<CogSeedTaskSkillVersionPin[] | undefined> {
  if (!allowedSkillIds?.length && requested === undefined) return undefined;
  const allowed = new Set(allowedSkillIds || []);
  if (requested && requested.length > 128) throw new Error('too many Skill version pins');
  const skillIds = requested !== undefined
    ? requested.map((pin) => assertCogSeedAgentId(String(pin.skillId)))
    : allowedSkillIds || [];
  if (new Set(skillIds).size !== skillIds.length) throw new Error('duplicate Skill version pin');
  if (requested !== undefined && skillIds.some((skillId) => !allowed.has(skillId))) {
    throw new Error('skill version pin is outside the persisted Skill allowlist');
  }
  const resolved: Array<CogSeedTaskSkillVersionPin | undefined> = await Promise.all(skillIds.map(async (skillId, index): Promise<CogSeedTaskSkillVersionPin | undefined> => {
    const requestedPin = requested?.[index];

    // ── 按来源分派（specs/010 FR-029/FR-030）────────────────────────────────
    // Hub 官方副本的版本来自**不可变版本存储**，不是创作流的版本信封：
    // `listSkillVersions` 对 Hub 内容恒为空，沿用它会让 `versions[0]` 为 undefined、
    // 因而**不产生 pin**，PRD §7.8 的不变量对 Hub Skill 就是空的。
    // 创作流 Skill 不会命中本分支，落到下方原路径，逐字不变。
    if (isHubManagedContent(userId, skillId)) {
      if (requestedPin) {
        // 重建 / 恢复（含 recoverable Task 与 App 重启）：被钉那一版的副本仍在且
        // 身份摘要一致 → pin 原样保留，不重新解析到新版本。
        if (resolveHubPinnedTree(userId, skillId, requestedPin.version, requestedPin.manifestHash)) {
          return requestedPin;
        }
        if (preserveRequested) return requestedPin;
        throw new Error(`skill version pin is stale: ${skillId}`);
      }
      const hub = hubPinIdentity(userId, skillId);
      // 判不出实际版本、或该版本没有副本时**不产生 pin**——宁可没有，
      // 也不产生一个解析不到内容的 pin。
      return hub ? { skillId, version: hub.version, manifestHash: hub.manifestHash } : undefined;
    }

    // Authored Skill pinning depends on cognition and model services that
    // import this store. Resolve them only after the task needs a local pin.
    const { listSkillVersions } = await import('../skills/version-store');
    const versions = await listSkillVersions(userId, skillId);
    const current = requestedPin
      ? versions.find((record) => record.version === requestedPin.version
        && record.manifestHash === requestedPin.manifestHash
        && (requestedPin.revisionId === undefined || record.revisionId === requestedPin.revisionId))
      : versions[0];
    if (!current?.manifestHash || !current.revisionId || !current.files
      || current.manifestHash !== (requestedPin?.manifestHash || current.manifestHash)) {
      if (requestedPin && preserveRequested) return requestedPin;
      if (requestedPin) throw new Error(`skill version pin is stale: ${skillId}`);
      return undefined;
    }
    const { assertSkillVersionUse, captureSkillUseContext } = await import('../skills/learning-source-admission');
    const context: import('../skills/learning-source-admission').SkillVersionUseContext = use.conversationId ? await captureSkillUseContext(userId, use.conversationId, use.agentId)
      : { ...(use.agentId ? { agentId: use.agentId } : {}) };
    const admission = await assertSkillVersionUse(userId, skillId, current, context);
    if (admission.kind === 'scoped' && use.spaceId && context.resolvedWorkspaceId !== use.spaceId)
      throw new Error('skill source space differs from task scope');
    guards.push(admission.assertCurrent);
    await ensureSkillRuntimeSnapshot(userId, skillId, current);
    admission.assertCurrent();
    return {
      skillId,
      version: current.version,
      manifestHash: current.manifestHash,
      revisionId: current.revisionId,
    } satisfies CogSeedTaskSkillVersionPin;
  }));
  return resolved.filter((pin): pin is CogSeedTaskSkillVersionPin => !!pin);
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}

function normalizeAbilityAssetIds(value: string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 24) throw new Error('invalid CogSeed ability asset ids');
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const id = String(raw || '').trim();
    if (!id || seen.has(id)) continue;
    if (!safeId(id)) throw new Error('invalid CogSeed ability asset id');
    seen.add(id);
    ids.push(id);
  }
  return ids.length ? ids : undefined;
}

import { validateDirectNativeFormWait } from './native-form-record';

function validateTask(userId: string, value: unknown, expectedTaskId?: string): CogSeedTaskRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed CogSeed task');
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== COGSEED_AGENT_BACKEND_SCHEMA_VERSION) throw new Error('unsupported CogSeed task schema');
  if (row.ownerId !== userId) throw new Error('CogSeed task owner mismatch');
  if (typeof row.taskId !== 'string') throw new Error('malformed CogSeed task');
  assertCogSeedTaskId(row.taskId);
  if (expectedTaskId && row.taskId !== expectedTaskId) throw new Error('CogSeed task id mismatch');
  if (typeof row.sessionId !== 'string' || typeof row.runtimeSessionId !== 'string' || typeof row.requestId !== 'string') {
    throw new Error('malformed CogSeed task');
  }
  if (!row.runtimeSessionId.startsWith('mruntime-')) throw new Error('malformed CogSeed task');
  if (row.executionId !== undefined && (typeof row.executionId !== 'string' || !row.executionId.startsWith('cogseed-exec-'))) throw new Error('malformed CogSeed task');
  if (row.runtimeRunId !== undefined && (typeof row.runtimeRunId !== 'string' || !row.runtimeRunId.startsWith('run_'))) throw new Error('malformed CogSeed task');
  if (row.runtimeWorkerId !== undefined && (typeof row.runtimeWorkerId !== 'string' || !row.runtimeWorkerId.startsWith('cogseed-worker-'))) throw new Error('malformed CogSeed task');
  if (row.coordinationId !== undefined && (typeof row.coordinationId !== 'string' || !row.coordinationId.startsWith('cogseed-coord-'))) throw new Error('malformed CogSeed task');
  if (row.parentTaskId !== undefined && (typeof row.parentTaskId !== 'string' || !row.parentTaskId.startsWith('cogseed-task-'))) throw new Error('malformed CogSeed task');
  if (row.traceId !== undefined && (typeof row.traceId !== 'string' || !row.traceId.startsWith('cogseed-task-'))) throw new Error('malformed CogSeed task trace id');
  if (row.coordinationDepth !== undefined && (!Number.isInteger(row.coordinationDepth) || Number(row.coordinationDepth) < 1)) throw new Error('malformed CogSeed task');
  if (row.deviceId !== undefined && (typeof row.deviceId !== 'string' || !safeId(row.deviceId))) throw new Error('malformed CogSeed task device');
  if (row.kstarTaskId !== undefined && (typeof row.kstarTaskId !== 'string' || !safeId(row.kstarTaskId))) throw new Error('malformed CogSeed task');
  if (row.reviewStatus !== undefined && row.reviewStatus !== 'waiting_confirmation' && row.reviewStatus !== 'acknowledged')
    throw new Error('malformed task review status');
  if (row.reviewStatus === 'acknowledged' || row.reviewVersion !== undefined || row.reviewReasons !== undefined || row.reviewReceipt !== undefined) {
    const reasons = row.reviewReasons;
    const receipt = row.reviewReceipt as CogSeedTaskRecord['reviewReceipt'];
    if (!row.reviewStatus || !Array.isArray(reasons) || !reasons.length || !reasons.every(isTaskReviewReason)
      || new Set(reasons).size !== reasons.length || !Number.isSafeInteger(row.reviewVersion)
      || Number(row.reviewVersion) < reasons.length || Number(row.reviewVersion) > 2 * reasons.length
      || (row.reviewStatus === 'acknowledged' && !receipt)) throw new Error('malformed task review');
    if (receipt !== undefined) {
      if (!receipt || typeof receipt.acknowledgedAt !== 'string' || !Number.isFinite(Date.parse(receipt.acknowledgedAt))
        || !Number.isInteger(receipt.count) || !Number.isInteger(receipt.previousCount) || receipt.previousCount < 0
        || receipt.previousCount >= receipt.count || receipt.count > reasons.length
        || (receipt.count === reasons.length) !== (row.reviewStatus === 'acknowledged')) throw new Error('malformed review receipt');
      assertCogSeedRequestId(receipt.requestId);
    }
  }
  if (row.kstarRequirementId !== undefined && (typeof row.kstarRequirementId !== 'string' || !safeId(row.kstarRequirementId))) throw new Error('malformed CogSeed task');
  if (row.kstarProjectionId !== undefined && (typeof row.kstarProjectionId !== 'string' || !safeId(row.kstarProjectionId))) throw new Error('malformed CogSeed task');
  if (row.kstarForecastId !== undefined && (typeof row.kstarForecastId !== 'string' || !safeId(row.kstarForecastId))) throw new Error('malformed CogSeed task');
  if (row.formationCapture !== undefined) {
    const capture = row.formationCapture as Record<string, unknown>;
    if (!capture || typeof capture !== 'object' || Array.isArray(capture)
      || typeof capture.requestId !== 'string'
      || (capture.requestId !== row.requestId && capture.requestId !== row.lastResumeRequestId)
      || typeof capture.status !== 'string' || !['pending', 'built', 'held', 'failed', 'no_instance'].includes(capture.status)
      || !Array.isArray(capture.reasons) || capture.reasons.length > 64
      || capture.reasons.some(reason => typeof reason !== 'string' || reason.length > 120 || !/^[a-z][a-z0-9_]*$/.test(reason))
      || (capture.referenceId !== undefined && (typeof capture.referenceId !== 'string'
        || !capture.referenceId.startsWith('fref:') || !capture.referenceId.slice(5).trim() || capture.referenceId.length > 4096))
      || (capture.status === 'built' && capture.referenceId === undefined)) {
      throw new Error('malformed CogSeed formation capture');
    }
  }
  if (row.conversationId !== undefined) assertCogSeedConversationId(String(row.conversationId));
  if (row.agentId !== undefined) assertCogSeedAgentId(String(row.agentId));
  if (row.abilityAssetIds !== undefined) {
    if (!Array.isArray(row.abilityAssetIds) || row.abilityAssetIds.length > 24) throw new Error('malformed CogSeed task');
    const seen = new Set<string>();
    for (const raw of row.abilityAssetIds) {
      const id = String(raw || '');
      if (!safeId(id) || seen.has(id)) throw new Error('malformed CogSeed task');
      seen.add(id);
    }
  }
  if (row.workingDir !== undefined && (typeof row.workingDir !== 'string' || !path.isAbsolute(row.workingDir))) {
    throw new Error('malformed CogSeed task');
  }
  if (row.executionKind !== undefined && row.executionKind !== 'cogseed-native' && row.executionKind !== 'local-cli' && row.executionKind !== 'group-chat') {
    throw new Error('malformed CogSeed task');
  }
  if (row.resultDeliveryState !== undefined
    && row.resultDeliveryState !== 'not-applicable'
    && row.resultDeliveryState !== 'pending'
    && row.resultDeliveryState !== 'delivered'
    && row.resultDeliveryState !== 'pending-recovery') {
    throw new Error('malformed CogSeed task');
  }
  if (row.archivedAt !== undefined
    && (typeof row.archivedAt !== 'string' || !Number.isFinite(Date.parse(row.archivedAt)))) {
    throw new Error('malformed CogSeed task');
  }
  if (row.plannedAt !== undefined
    && (typeof row.plannedAt !== 'string' || !Number.isFinite(Date.parse(row.plannedAt)))) {
    throw new Error('malformed CogSeed task');
  }
  if (row.spaceId !== undefined && (typeof row.spaceId !== 'string' || !safeId(row.spaceId))) {
    throw new Error('malformed CogSeed task');
  }
  if (row.worktreeName !== undefined
    && (typeof row.worktreeName !== 'string' || path.basename(row.worktreeName) !== row.worktreeName
      || !/^cogseed-worktree-[A-Za-z0-9._-]+$/.test(row.worktreeName))) {
    throw new Error('malformed CogSeed task');
  }
  for (const key of ['groupChatRunId', 'groupChatTurnId', 'groupChatSourceMessageId', 'groupChatMessageId', 'groupChatWorkflowRunId', 'groupChatWorkflowStepId'] as const) {
    if (row[key] !== undefined && (typeof row[key] !== 'string' || !safeId(row[key]))) {
      throw new Error('malformed CogSeed task');
    }
  }
  if (row.groupChatActorKind !== undefined
    && row.groupChatActorKind !== 'commander'
    && row.groupChatActorKind !== 'agent'
    && row.groupChatActorKind !== 'worker') {
    throw new Error('malformed CogSeed task');
  }
  if (row.executionKind === 'group-chat' && row.groupChatRunId === undefined) throw new Error('malformed CogSeed task');
  if (row.allowedSkillIds !== undefined) {
    if (!Array.isArray(row.allowedSkillIds) || row.allowedSkillIds.length > 128) throw new Error('malformed CogSeed task');
    for (const skillId of row.allowedSkillIds) assertCogSeedAgentId(String(skillId));
  }
  if (row.skillVersionPins !== undefined) {
    if (!Array.isArray(row.skillVersionPins) || row.skillVersionPins.length > 128) throw new Error('malformed CogSeed task');
    const seen = new Set<string>();
    for (const raw of row.skillVersionPins) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('malformed CogSeed task');
      const pin = raw as Record<string, unknown>;
      const skillId = String(pin.skillId || '');
      assertCogSeedAgentId(skillId);
      if (seen.has(skillId) || typeof pin.version !== 'string' || !pin.version.trim()
        || typeof pin.manifestHash !== 'string' || !/^[a-f0-9]{64}$/.test(pin.manifestHash)
        || (pin.revisionId !== undefined && typeof pin.revisionId !== 'string')) throw new Error('malformed CogSeed task');
      seen.add(skillId);
    }
  }
  if (row.skillVersionPinStatus !== undefined && row.skillVersionPinStatus !== 'pinned' && row.skillVersionPinStatus !== 'unpinned') {
    throw new Error('malformed CogSeed task');
  }
  if (row.localCli !== undefined) {
    const localCli = row.localCli as Record<string, unknown>;
    if (!localCli || typeof localCli !== 'object' || Array.isArray(localCli)
      || typeof localCli.cli !== 'string' || !localCli.cli.trim()
      || (localCli.agentName !== undefined && typeof localCli.agentName !== 'string')
      || (localCli.model !== undefined && typeof localCli.model !== 'string')
      || (localCli.cliProviderId !== undefined && typeof localCli.cliProviderId !== 'string')
      || (localCli.viaP3394Gateway !== undefined && typeof localCli.viaP3394Gateway !== 'boolean')
      || (localCli.customArgs !== undefined && (!Array.isArray(localCli.customArgs)
        || localCli.customArgs.some((item) => typeof item !== 'string')))) {
      throw new Error('malformed CogSeed task');
    }
  }
  if (row.executionKind === 'local-cli' && row.localCli === undefined) throw new Error('malformed CogSeed task');
  assertCogSeedRequestId(row.requestId);
  if (row.requestFingerprint !== undefined
    && (typeof row.requestFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.requestFingerprint))) {
    throw new Error('malformed CogSeed task');
  }
  if (row.lastResumeRequestId !== undefined) assertCogSeedRequestId(String(row.lastResumeRequestId));
  if (row.resumeRequestIds !== undefined) {
    if (!Array.isArray(row.resumeRequestIds) || !row.resumeRequestIds.every(id => typeof id === 'string')) {
      throw new Error('malformed CogSeed task');
    }
    for (const requestId of row.resumeRequestIds) assertCogSeedRequestId(requestId);
  }
  if (row.lastResumeRequestFingerprint !== undefined
    && (typeof row.lastResumeRequestFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.lastResumeRequestFingerprint))) {
    throw new Error('malformed CogSeed task');
  }
  if (typeof row.task !== 'string' || typeof row.status !== 'string' || !COGSEED_TASK_STATUSES.has(row.status)
    || typeof row.createdAt !== 'string' || typeof row.updatedAt !== 'string') {
    throw new Error('malformed CogSeed task');
  }
  // Optional receipt extension keeps schema v1 records intact. Only new receipt
  // fields are bounded/validated; legacy milestones are not rewritten on read.
  if (Array.isArray(row.milestones)) {
    for (const item of row.milestones) {
      const milestone = item as Record<string, unknown>;
      if (!milestone || milestone.receipts === undefined) continue;
      if (!Array.isArray(milestone.receipts) || milestone.receipts.length > 8) throw new Error('malformed CogSeed milestone receipts');
      const seen = new Set<string>();
      for (const receipt of milestone.receipts) {
        if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
          || !['file', 'join'].includes(receipt.kind)
          || ['evidenceId', 'taskId', 'runtimeSessionId', 'workingDir', 'version'].some(key => typeof receipt[key] !== 'string' || receipt[key].length > 4096)
          || seen.has(receipt.evidenceId)
          || (receipt.realPath !== undefined && (typeof receipt.realPath !== 'string' || receipt.realPath.length > 4096))) {
          throw new Error('malformed CogSeed milestone receipts');
        }
        seen.add(receipt.evidenceId);
      }
    }
  }
  if (row.nativeFormWait !== undefined) validateDirectNativeFormWait(row as unknown as CogSeedTaskRecord, row.nativeFormWait);
  return {...row,...taskLearningMetadata(row)} as unknown as CogSeedTaskRecord;
}

function validateClaim(userId: string, requestId: string, value: unknown): CogSeedRequestClaim {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed CogSeed request claim');
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== COGSEED_AGENT_BACKEND_SCHEMA_VERSION || row.ownerId !== userId || row.requestId !== requestId) {
    throw new Error('malformed CogSeed request claim');
  }
  if (typeof row.taskId !== 'string' || typeof row.createdAt !== 'string') throw new Error('malformed CogSeed request claim');
  assertCogSeedTaskId(row.taskId);
  if (row.requestFingerprint !== undefined
    && (typeof row.requestFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.requestFingerprint))) {
    throw new Error('malformed CogSeed request claim');
  }
  return row as unknown as CogSeedRequestClaim;
}

function createRequestFingerprint(input: CreateCogSeedTaskInput, normalizedTask: string): string {
  return cogSeedRequestFingerprint('create', {
    ...taskLearningMetadata(input),
    initialStatus: input.initialStatus ?? 'created',
    task: normalizedTask,
    spaceId: input.spaceId,
    worktreeName: input.worktreeName,
    sessionId: input.sessionId,
    conversationId: input.conversationId,
    agentId: input.agentId,
    executionKind: input.executionKind,
    groupChatRunId: input.groupChatRunId,
    groupChatTurnId: input.groupChatTurnId,
    groupChatSourceMessageId: input.groupChatSourceMessageId,
    groupChatMessageId: input.groupChatMessageId,
    groupChatActorKind: input.groupChatActorKind,
    groupChatWorkflowRunId: input.groupChatWorkflowRunId,
    groupChatWorkflowStepId: input.groupChatWorkflowStepId,
    allowedSkillIds: input.allowedSkillIds ? [...input.allowedSkillIds].sort() : undefined,
    skillVersionPins: input.skillVersionPins
      ? [...input.skillVersionPins].sort((left, right) => left.skillId.localeCompare(right.skillId))
      : undefined,
    localCli: input.localCli,
    profileId: input.profileId,
    abilityAssetIds: input.abilityAssetIds ? [...input.abilityAssetIds].sort() : undefined,
    workingDir: input.workingDir?.trim(),
    retryOfTaskId: input.retryOfTaskId,
    coordinationId: input.coordinationId,
    parentTaskId: input.parentTaskId,
    coordinationDepth: input.coordinationDepth,
  });
}

function requestClaimForTask(
  userId: string,
  task: CogSeedTaskRecord,
  requestFingerprint: string,
): CogSeedRequestClaim {
  return {
    schemaVersion: COGSEED_AGENT_BACKEND_SCHEMA_VERSION,
    requestId: task.requestId,
    taskId: task.taskId,
    ownerId: userId,
    createdAt: task.createdAt,
    requestFingerprint,
  };
}

async function repairTaskCreationArtifacts(
  userId: string,
  task: CogSeedTaskRecord,
  newlyCreated = false,
): Promise<void> {
  const firstEvents = await readCogSeedTaskEvents(userId, task.taskId, 0, 1);
  const firstEvent = firstEvents[0];
  const creationEventType = task.plannedAt ? 'task.planned' : 'task.created';
  if (firstEvent?.type === creationEventType
    && firstEvent.payload.requestId !== undefined
    && firstEvent.payload.requestId !== task.requestId) {
    throw new Error('CogSeed task creation event is inconsistent');
  }
  if (firstEvent && firstEvent.type !== creationEventType
    && ((task.plannedAt && task.status === 'planned') || (!task.plannedAt && task.status === 'created'))) {
    throw new Error('CogSeed task creation event is inconsistent');
  }

  const session = await readCogSeedSession(userId, task.sessionId);
  if (!session) throw new Error('CogSeed task references a missing session');
  if (task.status !== 'planned' && session.activeTaskId !== task.taskId) {
    const currentActive = session.activeTaskId
      ? await readCogSeedTask(userId, session.activeTaskId)
      : null;
    const shouldRepairPointer = newlyCreated
      || !currentActive
      || (!firstEvent && currentActive.createdAt < task.createdAt);
    if (shouldRepairPointer) {
      await setCogSeedSessionActiveTask(userId, task.sessionId, task.taskId);
    }
  }

  if (!firstEvent) {
    await appendCogSeedTaskEvent(userId, task.taskId, task.sessionId, creationEventType, {
      requestId: task.requestId,
    }, taskEventRefs(task));
  }
}

/** Repair the artifacts that make an admitted task safe to recover. This is
 * intentionally idempotent so boot recovery can call it before changing a
 * freshly-created task's lifecycle state. */
export async function ensureCogSeedTaskCreationArtifacts(
  userId: string,
  task: CogSeedTaskRecord,
): Promise<void> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(task.taskId);
  await repairTaskCreationArtifacts(userId, task);
}

function repairPayloadForTask(
  task: CogSeedTaskRecord,
  override: Record<string, unknown>,
): Record<string, unknown> {
  if(task.status==='waiting_user' && task.nativeFormWait && !task.nativeFormWait.closedByRequestId){
    return {nativeFormMessageId:task.nativeFormWait.messageId,...(task.lastResumeRequestId?{continuationRequestId:task.lastResumeRequestId}:{}),...override};
  }
  if ((task.status === 'failed' || task.status === 'recoverable') && task.errorCode) {
    return { errorCode: task.errorCode, ...override };
  }
  return override;
}

/**
 * Reconcile the process-crash window between the atomic task JSON rename and
 * the matching JSONL append. This never invents intermediate states: it only
 * appends the event that describes the already-durable current task status.
 */
export async function ensureCogSeedTaskLifecycleArtifact(
  userId: string,
  taskId: string,
  payload: Record<string, unknown> = {},
  authorize?:()=>Promise<void>,
): Promise<boolean> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const file = cogseedTaskFile(userId, taskId);
  return fileEditLock(file).runExclusive(async () => {
    const task = await readCogSeedTask(userId, taskId);
    if (!task) throw new Error('CogSeed task not found');
    if (task.status === 'queued' && task.nativeFormWait?.closedByRequestId
      && (!authorize || payload.nativeFormMessageId !== task.nativeFormWait.messageId
        || payload.continuationRequestId !== task.nativeFormWait.closedByRequestId)) {
      throw new Error('native queued event requires original confirmed source');
    }
    const expectedType = STATUS_EVENT[task.status];
    if (task.status === 'created') return false; // Creation is owned by the admission path.
    await authorize?.();

    const last = await findCogSeedTaskEvent(userId, taskId, event => EVENT_STATUS.has(event.type), { latest: true });
    if (authorize && isAttemptTerminal(task.status)) {
      // A same-type latest event alone is not proof: the event lock verifies
      // exact task/session/refs/payload and rejects duplicate terminals.
      await appendCogSeedTaskEvent(userId, task.taskId, task.sessionId, expectedType,
        repairPayloadForTask(task, payload), taskEventRefs(task), authorize);
      return last?.type !== expectedType;
    }
    if (last?.type === expectedType) {
      if(task.status==='waiting_user' && task.nativeFormWait && last.payload.nativeFormMessageId!==task.nativeFormWait.messageId)throw new Error('native waiting event identity conflict');
      return false;
    }

    const lastStatus = last ? EVENT_STATUS.get(last.type) : undefined;
    if (lastStatus && isAttemptTerminal(lastStatus)) {
      throw new Error(`CogSeed task/event terminal state conflict: ${lastStatus} -> ${task.status}`);
    }
    await authorize?.();
    await appendCogSeedTaskEvent(
      userId,
      task.taskId,
      task.sessionId,
      expectedType,
      repairPayloadForTask(task, payload),

        taskEventRefs(task),
        authorize,
      );
    return true;
  });
}

export async function readCogSeedTask(userId: string, taskId: string): Promise<CogSeedTaskRecord | null> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  try {
    const text = await fs.readFile(cogseedTaskFile(userId, taskId), 'utf8');
    return validateTask(userId, JSON.parse(text), taskId);
  } catch (error) {
    if (isEnoent(error)) return null;
    if (error instanceof SyntaxError) throw new Error('malformed CogSeed task');
    throw error;
  }
}

/** An explicit read-only decision under the existing task lock. */
export const TASK_UNCHANGED = Symbol('task unchanged');

export async function updateCogSeedTask(
  userId: string,
  taskId: string,
  mutate: (current: CogSeedTaskRecord) => CogSeedTaskRecord | typeof TASK_UNCHANGED | Promise<CogSeedTaskRecord | typeof TASK_UNCHANGED>,
  isCurrent?: () => boolean,
): Promise<CogSeedTaskRecord> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const file = cogseedTaskFile(userId, taskId);
  return fileEditLock(file).runExclusive(async () => {
    const current = await readCogSeedTask(userId, taskId);
    if (!current) throw new Error('CogSeed task not found');
    const next = await mutate(current);
    if (next === TASK_UNCHANGED) return current;
    const validated = validateTask(userId, {...next,...taskLearningMetadata(current)}, taskId);
    await writeJson(file, validated, isCurrent);
    return validated;
  });
}

/** Persist one task mutation and its lifecycle event as one recoverable local
 * operation. Before-append failures restore the prior task under its lock.
 * Owned uncertain/postappend failures retain terminal JSON for exact event
 * replay. Ordinary terminal appends verify lost acknowledgements and
 * deduplicate retries under the event lock, including after a rollback. */
export async function updateCogSeedTaskWithEvent(
  userId: string,
  taskId: string,
  mutate: (current: CogSeedTaskRecord) => CogSeedTaskRecord | Promise<CogSeedTaskRecord>,
  event: { type: CogSeedTaskEventType; payload: Record<string, unknown> },
  authorize?: () => Promise<void>,
  isCurrent?: () => boolean,
): Promise<CogSeedTaskRecord> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const file = cogseedTaskFile(userId, taskId);
  return fileEditLock(file).runExclusive(async () => {
    const current = await readCogSeedTask(userId, taskId);
    if (!current) throw new Error('CogSeed task not found');
    const next = await mutate(current);
    if (next === current) return current;
    const validated = validateTask(userId, {...next,...taskLearningMetadata(current)}, taskId);
    await writeJson(file, validated, isCurrent);
    try {
      await appendCogSeedTaskEvent(userId, taskId, validated.sessionId, event.type, authorize ? repairPayloadForTask(validated, event.payload) : event.payload, taskEventRefs(current), authorize);
      return validated;
    } catch (error) {
      // Owned attempted/durable append leaves terminal JSON as an accurate
      // recoverable stage. Before-append failures and ordinary callers roll
      // back as before; no owning authority is returned on either failure.
      if (!(authorize && error instanceof CogSeedTaskEventAppendUncertainError)) await writeJson(file, current, isCurrent);
      throw error;
    }
  });
}

/** Append an execution-progress event only while the task is still active.
 * Taking the task lock before the event lock matches lifecycle transitions and
 * prevents a late Runtime callback from being written after a terminal event. */
/** Traceability refs for the task event stream (N-09). Pure: callers already
 *  hold the task record, so this costs no extra read. */
function taskEventRefs(task: {
  conversationId?: string;
  agentId?: string;
  groupChatRunId?: string;
}): { conversationId?: string; agentId?: string; runId?: string } {
  return {
    ...(task.conversationId ? { conversationId: task.conversationId } : {}),
    ...(task.agentId ? { agentId: task.agentId } : {}),
    ...(task.groupChatRunId ? { runId: task.groupChatRunId } : {}),
  };
}

export async function appendCogSeedTaskEventIfActive(
  userId: string,
  taskId: string,
  type: CogSeedTaskEventType,
  payload: Record<string, unknown>,
): Promise<import('./types').CogSeedTaskEvent | null> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const file = cogseedTaskFile(userId, taskId);
  return fileEditLock(file).runExclusive(async () => {
    const task = await readCogSeedTask(userId, taskId);
    if (!task) throw new Error('CogSeed task not found');
    // Runtime progress belongs only to an execution that still owns an active
    // state. Lifecycle events for created/queued/recoverable use the separate
    // atomic task+event transition path and must not be appended here.
    if (task.status !== 'running' && task.status !== 'waiting_user') return null;
    return appendCogSeedTaskEvent(userId, taskId, task.sessionId, type, payload, taskEventRefs(task));
  });
}


/**
 * Converge the group-chat task owned by a finished run.
 *
 * A task used to keep its non-terminal status after its run had finished: the
 * 2026-10-12 evidence shows a task created 17:14:22 still `waiting_user` at
 * 17:17:23 while its turn had already ended (`turn_end=1`), so the sidebar kept
 * reporting the run as executing. When a run reaches its derived terminal, the
 * task must follow it:
 *
 *   - run completed          → task completed (with a `task.completed` event)
 *   - run failed/blocked/... → task failed, carrying the run status as errorCode
 *   - stopped                → cancelled, never failed
 *   - blocked on input       → waiting_user, preserving an existing wait
 *
 * Returns the converged task, or null when there was nothing to converge.
 */
export async function convergeCogSeedTaskForRun(
  userId: string,
  input: {
    runId: string;
    outcome: 'completed' | 'failed' | 'cancelled' | 'waiting_user';
    conversationId?: string;
    /** Legacy callers could only signal a wait alongside a failed outcome.
     * They do not own a transition, so keep their original no-op semantics. */
    waitingForUser?: boolean;
    errorCode?: string;
  },
): Promise<{ taskId: string; status: CogSeedTaskRecord['status'] } | null> {
  assertCogSeedUserId(userId);
  if (input.waitingForUser) return null;

  // A child can finish after the root. Never retarget a late callback to that
  // child (or an older root) just because the actual owner has already ended.
  const target = (await listCogSeedTasks(userId))
    .filter(task => task.ownerId === userId && task.executionKind === 'group-chat'
      && !task.parentTaskId && task.groupChatRunId === input.runId
      && (!input.conversationId || task.conversationId === input.conversationId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.taskId.localeCompare(a.taskId))[0];
  const status = input.outcome;
  if (!target || target.archivedAt || isAttemptTerminal(target.status)
    || !canTransitionTask(target.status, status)) return null;

  let changed = false;
  const converged = await updateCogSeedTaskWithEvent(
    userId, target.taskId,
    current => {
      if (current.ownerId !== userId || current.archivedAt || current.parentTaskId
        || current.executionKind !== 'group-chat' || current.groupChatRunId !== input.runId
        || current.conversationId !== target.conversationId || current.executionId !== target.executionId
        || current.lastResumeRequestId !== target.lastResumeRequestId || current.status !== target.status
        || current.updatedAt !== target.updatedAt) return current;
      const now = nowIso();
      const next = { ...current, status, updatedAt: now };
      if (isFinalTaskStatus(status)) next.terminalAt = now;
      if (status === 'failed') next.errorCode = input.errorCode || 'run_failed';
      else delete next.errorCode;
      changed = true;
      return next;
    },
    { type: STATUS_EVENT[status], payload: { runId: input.runId, source: 'run-finalize' } },
  );
  return changed ? { taskId: converged.taskId, status: converged.status } : null;
}

export function cogSeedTaskRequestIds(task: Pick<CogSeedTaskRecord, 'requestId' | 'lastResumeRequestId' | 'resumeRequestIds'>): Set<string> {
  const ids = new Set([task.requestId, ...(task.resumeRequestIds ?? [])]);
  if (task.lastResumeRequestId) ids.add(task.lastResumeRequestId);
  return ids;
}

/** Exact native receipt read. Missing claims never scan, repair or create. */
export async function readCogSeedTaskByRequestIdStrict(userId: string, requestId: string): Promise<CogSeedTaskRecord | null> {
  assertCogSeedUserId(userId);
  const file = cogseedRequestClaimFile(userId, assertCogSeedRequestId(requestId));
  return fileEditLock(file).runExclusive(async () => {
    let raw: unknown;
    try { raw = JSON.parse(await fs.readFile(file,'utf8')); }
    catch(error) { if(isEnoent(error))return null;throw error; }
    const claim=validateClaim(userId,requestId,raw), task=await readCogSeedTask(userId,claim.taskId);
    if(!task || task.requestId!==requestId || !claim.requestFingerprint || !task.requestFingerprint
      || claim.requestFingerprint!==task.requestFingerprint)throw new Error('CogSeed strict request claim conflict');
    return task;
  });
}

export async function readCogSeedTaskByRequestId(userId: string, requestId: string): Promise<CogSeedTaskRecord | null> {
  assertCogSeedUserId(userId);
  const claimFile = cogseedRequestClaimFile(userId, assertCogSeedRequestId(requestId));
  try {
    // Purges remove the claim before its task under this same lock. Keep the
    // paired read atomic so callers receive a valid pre-purge task or the
    // normal post-purge `null` fallback, never the transient middle state.
    return await fileEditLock(claimFile).runExclusive(async () => {
      const claim = validateClaim(userId, requestId, JSON.parse(await fs.readFile(claimFile, 'utf8')));
      const task = await readCogSeedTask(userId, claim.taskId);
      if (!task) throw new Error('CogSeed request claim references a missing task');
      return task;
    });
  } catch (error) {
    if (isEnoent(error)) {
      // The request claim can disappear together with its task while a
      // teardown/purge is in flight. This lookup is a best-effort idempotency
      // fallback, so a directory entry that vanishes between readdir and read
      // means there is no recoverable task for this request.
      const orphaned = (await listCogSeedTasks(userId, 'dashboard'))
        .filter((task) => task.requestId === requestId || task.lastResumeRequestId === requestId);
      if (orphaned.length > 1) throw new Error('multiple CogSeed tasks found for request ID');
      return orphaned[0] ?? null;
    }
    if (error instanceof SyntaxError) throw new Error('malformed CogSeed request claim');
    throw error;
  }
}

/** Exact observed-turn lookup. Continuations retain their original request
 * identity, so request claims cannot index a later turn. No latest fallback. */
export async function readCogSeedGroupChatTurnTask(userId: string, input: {
  conversationId: string; runId: string; agentId: string; turnIds: readonly string[];
}): Promise<CogSeedTaskRecord | null> {
  const conversationId = assertCogSeedConversationId(input.conversationId);
  const agentId = assertCogSeedAgentId(input.agentId);
  if (!safeId(input.runId) || !input.turnIds.length || input.turnIds.length > 2
    || !input.turnIds.every(safeId)) return null;
  const turns = new Set(input.turnIds);
  const candidates = (await listCogSeedTasks(userId)).filter(task => task.ownerId === userId
    && task.executionKind === 'group-chat' && task.groupChatActorKind === 'agent'
    && task.conversationId === conversationId && task.groupChatRunId === input.runId
    && task.agentId === agentId && !!task.groupChatTurnId && turns.has(task.groupChatTurnId));
  return candidates.length === 1 ? candidates[0] : null;
}

export async function listCogSeedTasks(userId: string, mode: 'strict' | 'dashboard' = 'strict'): Promise<CogSeedTaskRecord[]> {
  assertCogSeedUserId(userId);
  let entries: import('node:fs').Dirent[];
  try { entries = await fs.readdir(cogseedTasksDirectory(userId), { withFileTypes: true }); }
  catch (error) { if (isEnoent(error)) return []; throw error; }
  const tasks: CogSeedTaskRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const taskId = entry.name.slice(0, -'.json'.length);
    // A purge may finish between listing the directory and opening this file.
    // Only display snapshots can omit a vanished row. Recovery and pin checks
    // require a complete scan. Parse, permission and validation errors propagate.
    const task = await readCogSeedTask(userId, taskId);
    if (task) tasks.push(task);
    else if (mode !== 'dashboard') throw new Error('CogSeed task disappeared during recovery');
  }
  return tasks.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/** Display-only snapshot of existing source-scoped task files. A future
 * status remains unknown in the projection and never reaches an executor. */
export async function readCogSeedTaskProjectionRows(
  userId: string, conversationIds: ReadonlySet<string>, proof: import('../../util/read-input-proof').ReadInputProof,
): Promise<Array<{ task: CogSeedTaskRecord; status: CogSeedTaskStatus | 'unknown' }>> {
  if (!conversationIds.size) return [];
  const directory = cogseedTasksDirectory(assertCogSeedUserId(userId));
  proof.directory(directory);
  let files: import('node:fs').Dirent[];
  try { files = await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if (isEnoent(error)) return []; throw error; }

  const rows: Array<{ task: CogSeedTaskRecord; status: CogSeedTaskStatus | 'unknown' }> = [];
  for (const entry of files) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -5);
    if (!safeId(id) || !id.startsWith('cogseed-task-')) continue;
    const file = cogseedTaskFile(userId, id);
    const first = JSON.parse(await fs.readFile(file, 'utf8'));
    if (first?.ownerId !== userId || !conversationIds.has(first.conversationId) || first.archivedAt) continue;
    proof.file(file);
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    if (raw?.ownerId !== userId || !conversationIds.has(raw.conversationId) || raw.archivedAt) continue;
    const unknown = typeof raw.status === 'string' && !COGSEED_TASK_STATUSES.has(raw.status);
    const task = validateTask(userId, unknown ? { ...raw, status: 'planned' } : raw, id);
    rows.push({ task, status: unknown ? 'unknown' : task.status });
  }
  return rows;
}

export interface CogSeedConversationPurgeReport {
  /** Tasks whose durable files were removed. */
  purgedTaskIds: string[];
  /** Protected, changed, or no longer available in the confirmed scope. */
  retainedTaskIds: string[];
  /** Could not be read or removed. Reported, never blindly deleted. */
  failedTaskIds: string[];
}

const purgeLog = createLogger('cogseed-backend:purge');

export type CogSeedArchivedTaskPurgeReport = CogSeedConversationPurgeReport;

/** Both deletion paths follow the admission / lifecycle lock order. Hold the
 * event lock through removal of the task so a queued append sees no owner. */
async function purgeTaskFiles(
  userId: string,
  candidate: CogSeedTaskRecord,
  scope: { kind: 'archive' } | { kind: 'conversation'; cid: string },
): Promise<boolean> {
  const { requestId, taskId } = candidate;
  const claimFile = cogseedRequestClaimFile(userId, requestId);
  const taskFile = cogseedTaskFile(userId, taskId);
  const eventsFile = cogseedTaskEventsFile(userId, taskId);
  return fileEditLock(claimFile).runExclusive(() => fileEditLock(taskFile).runExclusive(() =>
    fileEditLock(eventsFile).runExclusive(async () => {
      const task = await readCogSeedTask(userId, taskId);
      if (!task || task.requestId !== requestId) return false;
      if (scope.kind === 'archive') {
        const { cogseedBrowserManager } = await import('./browser-manager');
        if (!canPurgeTask(task, cogseedBrowserManager.hasOwned(task))) return false;
      } else if (task.executionKind !== 'group-chat' || task.conversationId !== scope.cid
        || task.resultDeliveryState === 'pending' || task.resultDeliveryState === 'pending-recovery') {
        return false;
      }
      // A surviving claim must never point to a deleted task.
      try {
        const claim = validateClaim(userId, requestId, JSON.parse(await fs.readFile(claimFile, 'utf8')));
        if (claim.taskId !== taskId) return false;
        await fs.rm(claimFile, { force: true });
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
      await removeJsonlStream(eventsFile);
      await fs.rm(cogseedTaskProjectionFile(userId, taskId), { force: true });
      if (scope.kind === 'archive') await clearCogSeedSessionActiveTask(userId, task.sessionId, taskId);
      await fs.rm(taskFile, { force: true });
      return true;
    })));
}

/** Permanently remove Run Center records that the current user already
 * archived, including cancelled terminal runs that the board automatically
 * places in its Archived column. Durable Recall execution proofs and shared
 * session/conversation assets intentionally remain outside this boundary. */
export async function purgeCogSeedArchivedTasks(
  userId: string,
  taskIds?: readonly string[],
): Promise<CogSeedArchivedTaskPurgeReport> {
  assertCogSeedUserId(userId);
  // The desktop always supplies the IDs from the confirmed view. Only an
  // internal maintenance call may omit the filter. Never widen an empty set.
  if (taskIds !== undefined && (!Array.isArray(taskIds) || !taskIds.length || taskIds.length > 500)) {
    throw new Error('Expected 1 to 500 archived task IDs');
  }
  const requested = taskIds && new Set(taskIds.map(id => assertCogSeedTaskId(id)));
  const report: CogSeedArchivedTaskPurgeReport = { purgedTaskIds: [], retainedTaskIds: [], failedTaskIds: [] };

  let entries: import('node:fs').Dirent[] = [];
  try { entries = await fs.readdir(cogseedTasksDirectory(userId), { withFileTypes: true }); }
  catch (error) { if (!isEnoent(error)) throw error; }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const taskId = entry.name.slice(0, -'.json'.length);
    if (requested && !requested.delete(taskId)) continue;
    let candidate: CogSeedTaskRecord | null = null;
    try { candidate = await readCogSeedTask(userId, taskId); }
    catch (error) {
      purgeLog.warn('Archived task read failed', { taskId: maskId(taskId), error: logErrorSummary(error) });
      report.failedTaskIds.push(taskId);
      continue;
    }
    if (!candidate || (!requested && !candidate.archivedAt && candidate.status !== 'cancelled')) {
      if (requested) report.retainedTaskIds.push(taskId);
      continue;
    }

    try {
      const removed = await purgeTaskFiles(userId, candidate, { kind: 'archive' });
      (removed ? report.purgedTaskIds : report.retainedTaskIds).push(taskId);
    } catch (error) {
      purgeLog.warn('Archived task removal failed', { taskId: maskId(taskId), error: logErrorSummary(error) });
      report.failedTaskIds.push(taskId);
    }
  }
  if (requested) report.retainedTaskIds.push(...requested);
  return report;
}

/** Remove the Group Chat shadow tasks a deleted conversation leaves behind.
 *
 * Only `group-chat` tasks whose `conversationId` matches exactly are touched.
 * A per-agent follow-up carries the same conversation id but runs as
 * `local-cli` / `cogseed-native`; that record is the user's work, not the
 * conversation's projection, and the Run Center already withholds its dead
 * conversation exit. Tasks whose terminal result is still undelivered are kept
 * for the reconciler — the destination being gone must not destroy the only
 * reference to a result it never received.
 *
 * Judged per task, never through the parent chain: a child can outlive a
 * missing parent and still belong to the conversation it names.
 */
export async function purgeCogSeedGroupChatTasksByConversation(
  userId: string,
  conversationId: string,
): Promise<CogSeedConversationPurgeReport> {
  assertCogSeedUserId(userId);
  const cid = assertCogSeedConversationId(conversationId);
  const report: CogSeedConversationPurgeReport = { purgedTaskIds: [], retainedTaskIds: [], failedTaskIds: [] };

  let entries: import('node:fs').Dirent[];
  try { entries = await fs.readdir(cogseedTasksDirectory(userId), { withFileTypes: true }); }
  catch (error) { if (isEnoent(error)) return report; throw error; }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const taskId = entry.name.slice(0, -'.json'.length);
    let task: CogSeedTaskRecord | null = null;
    try { task = await readCogSeedTask(userId, taskId); }
    catch { report.failedTaskIds.push(taskId); continue; }
    if (!task) continue;
    if (task.executionKind !== 'group-chat' || task.conversationId !== cid) continue;
    try {
      const removed = await purgeTaskFiles(userId, task, { kind: 'conversation', cid });
      (removed ? report.purgedTaskIds : report.retainedTaskIds).push(taskId);
    } catch (error) {
      purgeLog.warn('Conversation task removal failed', { taskId: maskId(taskId), error: logErrorSummary(error) });
      report.failedTaskIds.push(taskId);
    }
  }
  return report;
}

/**
 * A task is runtime-owned when its execution backend is the CogSeed Runtime.
 *
 * Group Chat also projects actor turns into CogSeed tasks (`executionKind:
 * 'group-chat'`) so Run Center can show them, but those tasks are owned and
 * executed by the Group Chat bus. Their status vocabulary overlaps the
 * runtime's, so callers that decide whether a task may be *continued* must
 * check the owner explicitly instead of inferring it from `status`.
 */
export function isRuntimeOwnedCogSeedTask(
  task: Pick<CogSeedTaskRecord, 'executionKind'> | null | undefined,
): boolean {
  return !!task && task.executionKind !== 'group-chat';
}

export async function readLatestCogSeedTaskForAgent(
  userId: string,
  conversationId: string,
  agentId: string,
): Promise<CogSeedTaskRecord | null> {
  const safeConversationId = assertCogSeedConversationId(conversationId);
  const safeAgentId = assertCogSeedAgentId(agentId);
  const session = await getOrCreateCogSeedAgentSession(userId, safeConversationId, safeAgentId);
  if (session.activeTaskId) {
    const active = await readCogSeedTask(userId, session.activeTaskId);
    if (active && active.conversationId === safeConversationId && active.agentId === safeAgentId) return active;
  }
  return (await listCogSeedTasks(userId)).find((task) => (
    task.conversationId === safeConversationId && task.agentId === safeAgentId
  )) ?? null;
}

export async function createCogSeedTask(userId: string, input: CreateCogSeedTaskInput): Promise<CreateCogSeedTaskResult> {
  assertCogSeedUserId(userId);
  // New bound-BOT roots have an actual agent identity in the task tree too.
  // Historical group records keep their original generic/Commander identity.
  if (input.executionKind === 'group-chat' && input.groupChatRunId && input.conversationId && !input.parentTaskId) {
    const run = await (await import('../group_chat/run_store')).readRun(userId, input.conversationId, input.groupChatRunId);
    if (run?.input_snapshot.personal_bot_root) {
      const owner = run.input_snapshot.personal_bot_owner_id!;
      // An invitation pins the owner separately from its sole recipient.
      // The access check validates both without adding the owner as a recipient.
      const targets = run.input_snapshot.collaboration_invite && run.input_snapshot.direct_delivery
        ? run.input_snapshot.mention_agent_ids : [owner];
      await (await import('../personal_bot_collaboration')).assertPersonalBotCollaborationAccess(userId, input.conversationId, run, targets);
      input = { ...input, agentId: owner, sessionId: (await import('../group_chat/state')).buildGmemberSessionId(input.conversationId, owner), groupChatActorKind: 'agent' };
    }
  }
  const requestId = assertCogSeedRequestId(String(input.requestId || ''));
  const task = String(input.task || '').trim();
  if (!task) throw new Error('CogSeed task is required');
  // Validate before creating sessions, claims or task records. All criteria
  // must survive persistence unchanged; silently slicing weakens the gate.
  const acceptance = parseHostAcceptance(input.acceptance);
  const milestones = parseMilestones(input.milestones);
  // Older fingerprints did not include executionRoute/acceptance. Compare
  // persisted contracts separately so old identical replays still work, but
  // the same request cannot silently acquire different completion criteria.
  const assertSameExecutionContract = (existing: CogSeedTaskRecord): void => {
    if ((input.executionRoute !== undefined && input.executionRoute !== (existing.executionRoute ?? 'legacy'))
      || canonicalCogSeedRequestJson(parseHostAcceptance(existing.acceptance)) !== canonicalCogSeedRequestJson(acceptance)
      || canonicalCogSeedRequestJson((existing.milestones ?? []).map(({ id, goal, requiredEvidence }) => ({ id, goal, requiredEvidence }))) !== canonicalCogSeedRequestJson(milestones)) {
      throw new Error('CogSeed request ID execution contract conflict');
    }
  };
  if (input.executionKind === 'local-cli' && !String(input.localCli?.cli || '').trim()) {
    throw new Error('CogSeed local CLI configuration is required');
  }
  for (const value of [input.groupChatRunId, input.groupChatTurnId, input.groupChatSourceMessageId, input.groupChatMessageId, input.groupChatWorkflowRunId, input.groupChatWorkflowStepId]) {
    if (value !== undefined && !safeId(value)) throw new Error('invalid CogSeed Group Chat correlation id');
  }
  if (input.executionKind === 'group-chat' && !input.groupChatRunId) {
    throw new Error('CogSeed Group Chat run id is required');
  }
  const initialStatus = input.initialStatus ?? 'created';
  if (initialStatus === 'planned' && input.executionKind === 'group-chat') {
    throw new Error('CogSeed Group Chat tasks cannot be saved as planned');
  }
  const spaceId = input.spaceId ? String(input.spaceId).trim() : undefined;
  if (spaceId && !safeId(spaceId)) throw new Error('invalid CogSeed space id');
  const worktreeName = input.worktreeName ? String(input.worktreeName).trim() : undefined;
  if (worktreeName && (path.basename(worktreeName) !== worktreeName
    || !/^cogseed-worktree-[A-Za-z0-9._-]+$/.test(worktreeName))) {
    throw new Error('invalid managed worktree name');
  }
  if (spaceId && worktreeName) throw new Error('CogSeed planned task cannot combine a space and Worktree');
  let requestFingerprint = createRequestFingerprint(input, task);
  const claimFile = cogseedRequestClaimFile(userId, requestId);

  return fileEditLock(claimFile).runExclusive(async () => {
    try {
      const claimText = await fs.readFile(claimFile, 'utf8');
      const claim = validateClaim(userId, requestId, JSON.parse(claimText));
      let existing = await readCogSeedTask(userId, claim.taskId);
      if(input.task_learning_deny_refs===undefined && input.task_learning_unresolved===undefined && existing)
        requestFingerprint=createRequestFingerprint({...input,...taskLearningMetadata(existing)},task);
      if (claim.requestFingerprint && claim.requestFingerprint !== requestFingerprint) {
        throw new Error('CogSeed request ID payload conflict');
      }
      if (!existing) throw new Error('CogSeed request claim references a missing task');
      if (existing.requestId !== requestId) throw new Error('CogSeed request claim references a mismatched task');
      if (claim.requestFingerprint && existing.requestFingerprint
        && claim.requestFingerprint !== existing.requestFingerprint) {
        throw new Error('CogSeed request fingerprint mismatch');
      }
      const persistedFingerprint = claim.requestFingerprint ?? existing.requestFingerprint;
      if (persistedFingerprint && persistedFingerprint !== requestFingerprint) {
        throw new Error('CogSeed request ID payload conflict');
      }
      if (!existing.requestFingerprint && claim.requestFingerprint) {
        existing = await updateCogSeedTask(userId, existing.taskId, (current) => ({
          ...current,
          requestFingerprint: claim.requestFingerprint,
        }));
      }
      if (!claim.requestFingerprint && existing.requestFingerprint) {
        await writeJson(claimFile, requestClaimForTask(userId, existing, existing.requestFingerprint));
      }
      assertSameExecutionContract(existing);
      await repairTaskCreationArtifacts(userId, existing);
      return { task: existing, created: false };
    } catch (error) {
      if (!isEnoent(error)) {
        if (error instanceof SyntaxError) throw new Error('malformed CogSeed request claim');
        throw error;
      }
    }

    const orphaned = (await listCogSeedTasks(userId)).filter((candidate) => candidate.requestId === requestId);
    if (orphaned.length > 1) {
      throw new Error('multiple CogSeed tasks found for request ID; refusing automatic claim repair');
    }
    if (orphaned.length === 1) {
      const existing = orphaned[0];
      assertSameExecutionContract(existing);
      if (!existing.requestFingerprint) {
        throw new Error('CogSeed orphan task request fingerprint is unavailable');
      }
      if (existing.requestFingerprint !== requestFingerprint) {
        throw new Error('CogSeed request ID payload conflict');
      }
      await writeJson(claimFile, requestClaimForTask(userId, existing, existing.requestFingerprint));
      await repairTaskCreationArtifacts(userId, existing);
      return { task: existing, created: false };
    }

    const requestedAgentId = input.agentId ? assertCogSeedAgentId(String(input.agentId)) : undefined;
    let requestedConversationId = input.conversationId
      ? assertCogSeedConversationId(String(input.conversationId))
      : undefined;
    if (input.sessionId) {
      const identity = resolveCogSeedSessionIdentity(input.sessionId,
        requestedConversationId && requestedAgentId
          ? { conversationId: requestedConversationId, actorId: requestedAgentId } : undefined);
      if (requestedConversationId && identity.conversationId && requestedConversationId !== identity.conversationId) {
        throw new Error('CogSeed task conversation/session mismatch');
      }
      if (!requestedConversationId) requestedConversationId = identity.conversationId;
      if (requestedAgentId && identity.sessionKind === 'member' && identity.actorId !== requestedAgentId) {
        throw new Error('CogSeed task Agent/session mismatch');
      }
    }
    const session: CogSeedSessionRecord = requestedAgentId && requestedConversationId
      ? await getOrCreateCogSeedAgentSession(userId, requestedConversationId, requestedAgentId)
      : await getOrCreateCogSeedSession(userId, input.sessionId);
    const createdAt = nowIso();
    const allowedSkillIds = input.allowedSkillIds !== undefined
      // 停用的 Hub 内容在此被挡在 allowlist 之外——阻断新的使用，不影响已开始的使用。
      ? withoutDisabledContent(
        userId,
        Array.from(new Set(input.allowedSkillIds.map((item) => assertCogSeedAgentId(String(item))))),
      )
      : undefined;
    const skillUseGuards: Array<() => void> = [];
    const skillVersionPins = await resolveSkillVersionPins(
      userId,
      allowedSkillIds,
      input.skillVersionPins,
      input.preserveSkillVersionPins === true,
      input, skillUseGuards,
    );
    const abilityAssetIds = normalizeAbilityAssetIds(input.abilityAssetIds);
    const workingDir = typeof input.workingDir === 'string' ? input.workingDir.trim() : undefined;
    if (workingDir && !path.isAbsolute(workingDir)) throw new Error('CogSeed working directory must be absolute');
    const taskId = `cogseed-task-${genId12()}`;
    // Root of a delegation tree owns the trace; a child inherits its parent's
    // trace so metrics and join results can be correlated across processes.
    const parentTaskId = input.parentTaskId ? assertCogSeedTaskId(String(input.parentTaskId)) : undefined;
    const parentTraceId = parentTaskId
      ? ((await readCogSeedTask(userId, parentTaskId))?.traceId ?? parentTaskId)
      : undefined;
    const taskRecord: CogSeedTaskRecord = {
      ...taskLearningMetadata(input),
      schemaVersion: COGSEED_AGENT_BACKEND_SCHEMA_VERSION,
      taskId,
      traceId: parentTraceId ?? taskId,
      sessionId: session.sessionId,
      runtimeSessionId: session.runtimeSessionId,
      ...(initialStatus === 'created' ? { executionId: 'cogseed-exec-' + genId12() } : {}),
      requestId,
      requestFingerprint,
      ownerId: userId,
      status: initialStatus,
      task,
      ...(initialStatus === 'planned' ? { plannedAt: createdAt } : {}),
      ...(spaceId ? { spaceId } : {}),
      ...(worktreeName ? { worktreeName } : {}),
      ...(requestedConversationId ? { conversationId: requestedConversationId } : {}),
      deviceId: getOrCreateDeviceId(userId),
      ...(requestedAgentId ? { agentId: requestedAgentId } : {}),
      ...(input.executionKind ? { executionKind: input.executionKind } : {}),
      ...(input.executionRoute ? { executionRoute: input.executionRoute } : {}),
      ...(acceptance.length ? { acceptance } : {}),
      ...(milestones.length ? { milestones } : {}),
      ...(initialStatus === 'planned'
        ? { resultDeliveryState: 'not-applicable' as const }
        : requestedConversationId && requestedAgentId && input.executionKind !== 'group-chat'
        ? { resultDeliveryState: 'pending' as const }
        : {}),
      ...(input.groupChatRunId ? { groupChatRunId: input.groupChatRunId } : {}),
      ...(input.groupChatTurnId ? { groupChatTurnId: input.groupChatTurnId } : {}),
      ...(input.groupChatSourceMessageId ? { groupChatSourceMessageId: input.groupChatSourceMessageId } : {}),
      ...(input.groupChatMessageId ? { groupChatMessageId: input.groupChatMessageId } : {}),
      ...(input.groupChatActorKind ? { groupChatActorKind: input.groupChatActorKind } : {}),
      ...(input.groupChatWorkflowRunId ? { groupChatWorkflowRunId: input.groupChatWorkflowRunId } : {}),
      ...(input.groupChatWorkflowStepId ? { groupChatWorkflowStepId: input.groupChatWorkflowStepId } : {}),
      ...(allowedSkillIds !== undefined ? { allowedSkillIds } : {}),
      ...(skillVersionPins?.length ? { skillVersionPins } : {}),
      ...(allowedSkillIds?.length ? { skillVersionPinStatus: skillVersionPins?.length === allowedSkillIds.length ? 'pinned' : 'unpinned' } : {}),
      ...(input.localCli ? {
        localCli: {
          cli: String(input.localCli.cli || '').trim(),
          ...(input.localCli.agentName ? { agentName: String(input.localCli.agentName) } : {}),
          ...(input.localCli.model ? { model: String(input.localCli.model) } : {}),
          ...(input.localCli.customArgs?.length ? { customArgs: input.localCli.customArgs.map(String) } : {}),
          ...(input.localCli.cliProviderId ? { cliProviderId: String(input.localCli.cliProviderId) } : {}),
          // 关键：外接智能体（runtime.kind='p3394-gateway'）执行必须保留
          // viaP3394Gateway 标记，否则 consumeRuntime 读回时退化成本机
          // CLI 直连（runCli），绕过 P3394 网关协作路径。
          ...(input.localCli.viaP3394Gateway ? { viaP3394Gateway: true } : {}),
        },
      } : {}),
      ...(input.profileId ? { profileId: String(input.profileId) } : {}),
      ...(abilityAssetIds?.length ? { abilityAssetIds } : {}),
      ...(workingDir ? { workingDir } : {}),
      ...(input.retryOfTaskId ? { retryOfTaskId: assertCogSeedTaskId(String(input.retryOfTaskId)) } : {}),
      ...(input.coordinationId ? { coordinationId: assertCogSeedCoordinationId(String(input.coordinationId)) } : {}),
      ...(parentTaskId ? { parentTaskId } : {}),
      ...(input.coordinationDepth !== undefined ? { coordinationDepth: (() => { const depth = Number(input.coordinationDepth); if (!Number.isInteger(depth) || depth < 1) throw new Error('invalid CogSeed coordination depth'); return depth; })() } : {}),
      ...(input.kstarTaskId ? { kstarTaskId: safeId(String(input.kstarTaskId)) ? String(input.kstarTaskId) : (() => { throw new Error('invalid KSTAR task id'); })() } : {}),
      ...(input.kstarRequirementId ? { kstarRequirementId: safeId(String(input.kstarRequirementId)) ? String(input.kstarRequirementId) : (() => { throw new Error('invalid KSTAR requirement id'); })() } : {}),
      ...(input.kstarProjectionId ? { kstarProjectionId: safeId(String(input.kstarProjectionId)) ? String(input.kstarProjectionId) : (() => { throw new Error('invalid KSTAR projection id'); })() } : {}),
      ...(input.kstarForecastId ? { kstarForecastId: safeId(String(input.kstarForecastId)) ? String(input.kstarForecastId) : (() => { throw new Error('invalid KSTAR forecast id'); })() } : {}),
      createdAt,
      updatedAt: createdAt,
    };
    const claim = requestClaimForTask(userId, taskRecord, requestFingerprint);
    const admissionCurrent = () => {
      if (input.isCurrent && !input.isCurrent()) return false;
      for (const guard of skillUseGuards) guard();
      return true;
    };
    await writeJson(cogseedTaskFile(userId, taskRecord.taskId), taskRecord, admissionCurrent);
    await repairTaskCreationArtifacts(userId, taskRecord, true);
    if (!admissionCurrent()) throw new Error('native admission changed');
    await writeJson(claimFile, claim, admissionCurrent);
    return { task: taskRecord, created: true };
  });
}

export async function admitPlannedCogSeedTask(
  userId: string,
  taskId: string,
  input: AdmitPlannedCogSeedTaskInput,
): Promise<CogSeedTaskRecord> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const requestedAgentId = input.agentId ? assertCogSeedAgentId(String(input.agentId)) : undefined;
  const requestedConversationId = input.conversationId
    ? assertCogSeedConversationId(String(input.conversationId))
    : undefined;
  const allowedSkillIds = input.allowedSkillIds !== undefined
    // 同上：admit 是 planned Task 真正开始执行的时刻，也是一次「新的使用」。
    ? withoutDisabledContent(
      userId,
      Array.from(new Set(input.allowedSkillIds.map((item) => assertCogSeedAgentId(String(item))))),
    )
    : undefined;
  const skillUseGuards: Array<() => void> = [];
  const plannedSource = await readCogSeedTask(userId, taskId);
  const skillVersionPins = await resolveSkillVersionPins(
    userId,
    allowedSkillIds,
    input.skillVersionPins,
    input.preserveSkillVersionPins === true,
    { ...input, spaceId: plannedSource?.spaceId }, skillUseGuards,
  );
  const abilityAssetIds = normalizeAbilityAssetIds(input.abilityAssetIds);
  const workingDir = typeof input.workingDir === 'string' ? input.workingDir.trim() : undefined;
  if (workingDir && !path.isAbsolute(workingDir)) throw new Error('CogSeed working directory must be absolute');
  const runtimeWorkerId = String(input.runtimeWorkerId || '').trim();
  if (!runtimeWorkerId.startsWith('cogseed-worker-')) throw new Error('invalid CogSeed Runtime worker id');

  const admitted = await updateCogSeedTaskWithEvent(userId, taskId, (current) => {
    for (const guard of skillUseGuards) guard();
    if (current.status !== 'planned') return current;
    if (current.archivedAt) throw new Error('CogSeed planned task is archived');
    if (current.task !== String(input.task || '').trim()
      || current.agentId !== requestedAgentId
      || current.conversationId !== requestedConversationId) {
      throw new Error('CogSeed planned task launch payload mismatch');
    }
    const updatedAt = nowIso();
    return {
      ...current,
      status: 'queued',
      executionId: current.executionId || `cogseed-exec-${genId12()}`,
      runtimeWorkerId,
      ...(input.executionKind ? { executionKind: input.executionKind } : {}),
      ...(allowedSkillIds !== undefined ? { allowedSkillIds } : {}),
      ...(skillVersionPins?.length ? { skillVersionPins } : {}),
      ...(allowedSkillIds?.length
        ? { skillVersionPinStatus: skillVersionPins?.length === allowedSkillIds.length ? 'pinned' as const : 'unpinned' as const }
        : {}),
      ...(input.localCli ? {
        localCli: {
          cli: String(input.localCli.cli || '').trim(),
          ...(input.localCli.agentName ? { agentName: String(input.localCli.agentName) } : {}),
          ...(input.localCli.model ? { model: String(input.localCli.model) } : {}),
          ...(input.localCli.customArgs?.length ? { customArgs: input.localCli.customArgs.map(String) } : {}),
          ...(input.localCli.cliProviderId ? { cliProviderId: String(input.localCli.cliProviderId) } : {}),
          ...(input.localCli.viaP3394Gateway ? { viaP3394Gateway: true } : {}),
        },
      } : {}),
      ...(input.profileId ? { profileId: String(input.profileId) } : {}),
      ...(abilityAssetIds?.length ? { abilityAssetIds } : {}),
      ...(workingDir ? { workingDir } : {}),
      resultDeliveryState: requestedConversationId && requestedAgentId ? 'pending' : 'not-applicable',
      updatedAt,
    };
  }, { type: 'task.queued', payload: { source: 'planned' } }, undefined, () => {
    if (input.isCurrent && !input.isCurrent()) return false;
    for (const guard of skillUseGuards) guard();
    return true;
  });
  if (admitted.status === 'queued') {
    await setCogSeedSessionActiveTask(userId, admitted.sessionId, admitted.taskId);
  }
  return admitted;
}
