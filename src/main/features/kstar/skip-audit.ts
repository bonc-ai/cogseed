import { createLogger } from '../../logger';
import { nowIso, safeId } from '../../storage';
import { listKstarJsonRecords, readKstarJsonRecord, writeKstarJsonRecord } from './episode-store';
import { readConversationTaskState, readKstarRequirement } from './requirement-store';
import { detectTaskIntent } from './task-intent';
import type { KstarJsonRecord } from './types';

const log = createLogger('kstar.skip-audit');
const COLLECTION = 'skip-audits';
const KSTAR_TOOL_NAMES = new Set(['kstar_task', 'kstar_forecast']);
// Delegated work has its own KSTAR decision at dispatch time; the commander
// turn that merely dispatches must not be counted as a skipped loop.
const DELEGATION_TOOL_NAMES = new Set(['dispatch_to', 'run_worker', 'hand_off_to']);

// A write-like tool means the turn changed durable state or produced a file,
// which is exactly the kind of work KSTAR is meant to govern. Read-like
// office/file tools are excluded even though "office" appears in their name.
const WRITE_TOOL_PATTERN = /(?:^|_)(?:write|edit|delete|create|patch|apply|rename|move|copy|office|artifact|generate_image|image_gen|markdown_to_pdf|html_to_pdf)(?:_|$)/;
const READ_TOOL_PATTERN = /(?:^|_)(?:read|list|search|stat|get|query|preview|inspect|show|view)(?:_|$)/;

export type KstarSkipAuditSignal =
  | 'write_tool'
  | 'produced_files'
  | 'multi_step_task';

export interface KstarSkipToolSignals {
  toolCalls: number;
  toolNames: string[];
}

export interface KstarSkipAuditRecord extends KstarJsonRecord {
  schemaVersion: 1;
  conversationId: string;
  turnId: string;
  actorId: string;
  sourceMessageId?: string;
  userTextExcerpt?: string;
  taskShaped: boolean;
  toolCalls: number;
  toolNames: string[];
  writeTools: string[];
  producedFiles: string[];
  finalTextChars: number;
  signals: KstarSkipAuditSignal[];
  reason: 'verifiable_work_without_kstar_loop';
  createdAt: string;
}

export interface KstarSkipAuditTurnInput {
  userId: string;
  conversationId: string;
  turnId: string;
  actorId: string;
  sourceMessageId?: string;
  userText?: string;
  toolCalls: number;
  toolNames: string[];
  producedFiles: string[];
  finalTextChars: number;
}

function isWriteTool(name: string): boolean {
  return WRITE_TOOL_PATTERN.test(name) && !READ_TOOL_PATTERN.test(name);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
}

/** Collect tool starts from the persisted process trail. The caller may prefer
 *  the runtime's authoritative `tool_calls` count when it is available. */
export function collectKstarToolSignals(items: readonly unknown[]): KstarSkipToolSignals {
  const names = new Set<string>();
  let toolCalls = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { type?: unknown; event?: unknown };
    if (row.type !== 'event' && row.type !== 'progress') continue;
    const event = row.event;
    if (!event || typeof event !== 'object') continue;
    if ((event as { stream?: unknown }).stream !== 'tool') continue;
    const data = (event as { data?: unknown }).data;
    if (!data || typeof data !== 'object') continue;
    if ((data as { phase?: unknown }).phase !== 'start') continue;
    const name = (data as { name?: unknown }).name;
    if (typeof name === 'string' && name.trim()) names.add(name.trim());
    toolCalls += 1;
  }
  return { toolCalls, toolNames: [...names] };
}

export function detectSkippedKstarWork(input: {
  taskShaped: boolean;
  toolCalls: number;
  toolNames: readonly string[];
  producedFiles: readonly string[];
  finalTextChars: number;
}): { shouldAudit: boolean; writeTools: string[]; signals: KstarSkipAuditSignal[] } {
  const writeTools = unique(input.toolNames.filter(isWriteTool));
  const signals: KstarSkipAuditSignal[] = [];
  if (writeTools.length) signals.push('write_tool');
  if (input.producedFiles.length) signals.push('produced_files');
  if (input.taskShaped && input.toolCalls >= 2) signals.push('multi_step_task');
  return { shouldAudit: signals.length > 0, writeTools, signals };
}

function validateAudit(value: KstarJsonRecord): KstarSkipAuditRecord | null {
  const row = value as Partial<KstarSkipAuditRecord>;
  if (row.schemaVersion !== 1) return null;
  if (typeof row.conversationId !== 'string' || !row.conversationId) return null;
  if (typeof row.turnId !== 'string' || !row.turnId) return null;
  if (typeof row.actorId !== 'string' || !row.actorId) return null;
  if (typeof row.createdAt !== 'string' || !row.createdAt) return null;
  if (typeof row.toolCalls !== 'number' || !Number.isFinite(row.toolCalls)) return null;
  if (!Array.isArray(row.toolNames) || !Array.isArray(row.writeTools)
    || !Array.isArray(row.producedFiles) || !Array.isArray(row.signals)) return null;
  if (row.reason !== 'verifiable_work_without_kstar_loop') return null;
  return row as KstarSkipAuditRecord;
}

/**
 * Record a skipped loop only when this turn did verifiable work and neither
 * opened/finished KSTAR nor left an existing loop open. Fire-and-forget from
 * the turn finalizer: it never blocks a reply and never rewrites task state.
 */
export async function auditSkippedKstarTurn(
  input: KstarSkipAuditTurnInput,
): Promise<KstarSkipAuditRecord | null> {
  if (!safeId(input.userId) || !safeId(input.conversationId) || !safeId(input.turnId)) return null;
  try {
    const state = await readConversationTaskState(input.userId, input.conversationId);
    // An open loop means the turn was governed; a missed finish is a
    // different problem (the runner already forces a close before the reply).
    const requirement = state?.currentRequirementId
      ? await readKstarRequirement(input.userId, state.currentRequirementId)
      : null;
    if (requirement?.status === 'open') return null;

    const decisions = state?.routingDecisions || [];
    const usedThisTurn = Boolean(input.sourceMessageId) && decisions.some((decision) => (
      decision.sourceMessageId === input.sourceMessageId
      && (decision.kind === 'model_tool_open' || decision.kind === 'model_tool_finish' || decision.kind === 'model_tool_abandon')
    ));
    if (usedThisTurn || input.toolNames.some((name) => KSTAR_TOOL_NAMES.has(name))) return null;
    if (input.toolNames.some((name) => DELEGATION_TOOL_NAMES.has(name))) return null;

    const taskShaped = detectTaskIntent(input.userText).isTask;
    const detected = detectSkippedKstarWork({
      taskShaped,
      toolCalls: input.toolCalls,
      toolNames: input.toolNames,
      producedFiles: input.producedFiles,
      finalTextChars: input.finalTextChars,
    });
    if (!detected.shouldAudit) return null;
    if (await readKstarJsonRecord(input.userId, COLLECTION, input.turnId)) return null;

    const record: KstarSkipAuditRecord = {
      schemaVersion: 1,
      ownerId: input.userId,
      id: input.turnId,
      conversationId: input.conversationId,
      turnId: input.turnId,
      actorId: input.actorId,
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
      ...(input.userText
        ? { userTextExcerpt: input.userText.replace(/\s+/g, ' ').trim().slice(0, 500) }
        : {}),
      taskShaped,
      toolCalls: input.toolCalls,
      toolNames: unique(input.toolNames),
      writeTools: detected.writeTools,
      producedFiles: unique(input.producedFiles),
      finalTextChars: input.finalTextChars,
      signals: detected.signals,
      reason: 'verifiable_work_without_kstar_loop',
      createdAt: nowIso(),
    };
    const written = await writeKstarJsonRecord(input.userId, COLLECTION, record);
    log.warn('kstar loop skipped on verifiable work', {
      cid: input.conversationId,
      turnId: input.turnId,
      toolCalls: input.toolCalls,
      writeTools: detected.writeTools,
      producedFiles: input.producedFiles.length,
      signals: detected.signals,
    });
    return written as KstarSkipAuditRecord;
  } catch (error) {
    log.warn('kstar skip audit failed', {
      cid: input.conversationId,
      turnId: input.turnId,
      error: (error as Error).message,
    });
    return null;
  }
}

export async function listKstarSkipAudits(
  userId: string,
  options: { conversationId?: string; limit?: number } = {},
): Promise<KstarSkipAuditRecord[]> {
  if (!safeId(userId)) return [];
  const limit = Math.max(1, Math.min(200, Math.floor(Number(options.limit) || 50)));
  const rows = await listKstarJsonRecords(userId, COLLECTION);
  return rows
    .map(validateAudit)
    .filter((row): row is KstarSkipAuditRecord => (
      !!row && (!options.conversationId || row.conversationId === options.conversationId)
    ))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, limit);
}
