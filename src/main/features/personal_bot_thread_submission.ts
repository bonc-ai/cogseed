// DS-T03 stage 1: a thin request -> original-cid routing pin. This is route
// metadata only; execution, task state and receipts remain with their original
// owners (group_chat submit claims / task store / runtime controller).
import { parseComposerReferences, type ComposerReference } from './group_chat/composer-references';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileEditLock } from '../util/locks';
import { createLogger } from '../logger';
import { logErrorRef } from '../util/log-redact';
import { safeId, writeJson } from '../storage';
import { userPersonalBotThreadSubmissionFile } from '../paths';
import { createReadInputProof } from '../util/read-input-proof';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { cogSeedRequestFingerprint } from './cogseed_backend/request-fingerprint';
import { isResumablePersonalBotSession, resolvePersonalBotAgent, validatePersonalBotSpace } from './personal_bot';
import {
  adoptPersonalDraftSelection, captureAdoptedPersonalDraft, personalDraftAdoptionPlan, verifyPersonalDraftSelection,
  type PersonalDraftAdoption, type PersonalDraftSelection,
} from './chat_attachments';
import { capturePersonalBotConversationScopeProof, readConversationSourceSync, withPersonalBotConversationResolution, type Conversation } from './chats';
import {
  _readSubmitClaimStrict, submitPayloadForFingerprint, submitPayloadFingerprint,
  type SubmitClaim, type SubmitPayloadFingerprintInput,
} from './group_chat';

const log = createLogger('personal-bot-thread-submission');
type RunStatus = NonNullable<NonNullable<
  import('../../shared/personal-bot-thread-contract').PersonalBotThreadStatusResult
>['runStatus']>;

export interface PersonalBotThreadNewWorkTarget {
  kind: 'new-work';
  assistantId: string;
  spaceId: string | null;
}

type PersonalBotThreadTarget = PersonalBotThreadNewWorkTarget | {
  kind: 'checkpoint-branch' | 'resume-session'; assistantId: string; spaceId: string | null; cid: string;
};

export interface PersonalBotThreadSubmissionInput {
  requestId: string;
  target: PersonalBotThreadTarget;
  expectedCid?: string;
  /** Original send body. This module never dispatches it. */
  content: string;
  excludeFromLearning?: boolean;
  attachments?: string[];
  draftAttachments?: PersonalDraftSelection;
  composerReferences?: ComposerReference[];
  references?: Array<{ source_cid: string; source_msg_id: string }>;
  useSelections?: Array<{ kind: 'skill' | 'connector'; id: string; name?: string }>;
  recipientAgentId?: string;
  recipientOrigin?: 'user_selection' | 'cli_fallback' | 'active_floor';
  memberAgentIds?: string[];
  mentionAgentIds?: string[];
  executionConfig?: { provider?: string; model?: string; effort?: 'off' | 'low' | 'high' } | null;
  executionConfigs?: Record<string, { provider?: string; model?: string; effort?: 'off' | 'low' | 'high' }> | null;
  /** Host-only original-account fence; never accepted from IPC JSON. */
  isCurrent?: () => boolean;
}

export interface PersonalBotThreadPin {
  schemaVersion: 1;
  ownerId: string;
  requestId: string;
  target: PersonalBotThreadTarget;
  fingerprint: string;
  /** Hash of the exact original submit intent at the pinned cid. Not a pin hash. */
  submitHash: string;
  cid: string;
  adoption?: PersonalDraftAdoption;
  status: 'pinned';
  createdAt: string;
  updatedAt: string;
  /** Versioned route-record consistency digest; corruption detection only. */
  digestVersion: 1;
  digest: string;
}

export interface PersonalBotThreadSubmissionReceipt {
  requestId: string;
  cid: string;
  fingerprint: string;
  target: PersonalBotThreadTarget;
  created: boolean;
  attachments: string[];
  attachmentState?: 'pending' | 'ready';
  claim: {
    state: SubmitClaim['state'];
    runId: string;
    messageId: string;
    recipientIds: string[];
    dispatchTurnIds: Record<string, string>;
  } | null;
}

export class PersonalBotThreadSubmissionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PersonalBotThreadSubmissionError';
    this.code = code;
  }
}

const HASH = /^[a-f0-9]{64}$/;

function assertRequestId(value: unknown): string {
  // Match the original submit/strict-receipt rule exactly: safeId and <=64.
  if (typeof value !== 'string' || !safeId(value) || value.length > 64) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_ID', 'invalid personal bot thread request id');
  }
  return value;
}

function assertStringArray(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item)) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', `invalid ${label}`);
  }
  return value.slice();
}

function assertReferences(value: unknown): Array<{ source_cid: string; source_msg_id: string }> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid references');
  return value.map((item) => {
    if (!item || typeof item !== 'object'
      || typeof (item as any).source_cid !== 'string' || !safeId((item as any).source_cid)
      || typeof (item as any).source_msg_id !== 'string' || !(item as any).source_msg_id) {
      throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid references');
    }
    return { source_cid: (item as any).source_cid, source_msg_id: (item as any).source_msg_id };
  });
}

function assertUseSelections(value: unknown): Array<{ kind: 'skill' | 'connector'; id: string; name?: string }> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid use selections');
  return value.map((item) => {
    if (!item || typeof item !== 'object'
      || ((item as any).kind !== 'skill' && (item as any).kind !== 'connector')
      || typeof (item as any).id !== 'string' || !safeId((item as any).id)) {
      throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid use selections');
    }
    return {
      kind: (item as any).kind,
      id: (item as any).id,
      ...(typeof (item as any).name === 'string' ? { name: (item as any).name } : {}),
    };
  });
}

function assertTarget(value: unknown): PersonalBotThreadTarget {
  const target = value as Partial<PersonalBotThreadTarget> | null;
  const kind = target?.kind;
  if (!target || typeof target !== 'object' || (kind !== 'new-work' && kind !== 'checkpoint-branch' && kind !== 'resume-session')) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_UNSUPPORTED_TARGET', 'unsupported personal bot thread target');
  }
  const { assistantId, spaceId } = target;
  if (typeof assistantId !== 'string' || !safeId(assistantId)) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid personal bot assistant id');
  }
  if (spaceId !== null && (typeof spaceId !== 'string' || !safeId(spaceId))) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid personal bot space id');
  }
  if (target.kind === 'new-work') return { kind: target.kind, assistantId, spaceId };
  if (typeof target.cid !== 'string' || !safeId(target.cid)
    || (kind === 'checkpoint-branch' && !/^branch-[a-f0-9]{32}$/.test(target.cid))) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid conversation target');
  }
  return { kind: target.kind, assistantId, spaceId, cid: target.cid };
}

type ThreadPayload = Omit<SubmitPayloadFingerprintInput, 'cid'>;

function normalizePayload(input: PersonalBotThreadSubmissionInput): ThreadPayload {
  if (typeof input.content !== 'string') {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid content');
  }
  const attachments = assertStringArray(input.attachments, 'attachments');
  const references = assertReferences(input.references);
  const useSelections = assertUseSelections(input.useSelections);
  const memberAgentIds = assertStringArray(input.memberAgentIds, 'member agent ids');
  const mentionAgentIds = assertStringArray(input.mentionAgentIds, 'mention agent ids');
  if (input.recipientAgentId !== undefined && (typeof input.recipientAgentId !== 'string' || !safeId(input.recipientAgentId))) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid recipient agent id');
  }
  const recipientOrigin = input.recipientOrigin;
  if (recipientOrigin !== undefined && !['user_selection', 'cli_fallback', 'active_floor'].includes(recipientOrigin)) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid recipient origin');
  }
  if (input.executionConfig !== undefined && input.executionConfig !== null
    && (typeof input.executionConfig !== 'object' || Array.isArray(input.executionConfig))) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid execution config');
  }
  if (input.executionConfigs !== undefined && input.executionConfigs !== null
    && (typeof input.executionConfigs !== 'object' || Array.isArray(input.executionConfigs))) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid execution configs');
  }
  return {
    text: input.content.trim(),
    ...(input.excludeFromLearning === true ? { exclude_from_learning: true } : {}),
    model_text: '',
    attachments,
    use_selections: useSelections,
    references,
    ...(input.composerReferences !== undefined ? { composer_references: parseComposerReferences(input.composerReferences) } : {}),
    recipient_agent_id: input.recipientAgentId || '',
    recipient_origin: recipientOrigin,
    execution_config: input.executionConfig ?? undefined,
    member_agent_ids: memberAgentIds,
    mention_agent_ids: mentionAgentIds,
    execution_configs: input.executionConfigs ?? undefined,
  };
}

function pinFingerprint(target: PersonalBotThreadTarget, payload: ThreadPayload, adoption?: PersonalDraftAdoption): string {
  return cogSeedRequestFingerprint('submit', {
    pin: 'personal_bot_thread_submission',
    target,
    ...(adoption ? { adoption } : {}),
    payload: submitPayloadForFingerprint({ ...payload, cid: '' }),
  });
}

function submitHash(cid: string, payload: ThreadPayload): string {
  return submitPayloadFingerprint({ ...payload, cid });
}

function pinFile(userId: string, requestId: string): string {
  return userPersonalBotThreadSubmissionFile(userId, requestId);
}

function pinLock(userId: string, requestId: string): string {
  return `${pinFile(userId, requestId)}.lock`;
}

function routeDigest(pin: Omit<PersonalBotThreadPin, 'digestVersion' | 'digest'>): string {
  return createHash('sha256').update(JSON.stringify({
    digestVersion: 1,
    ownerId: pin.ownerId,
    requestId: pin.requestId,
    target: pin.target,
    fingerprint: pin.fingerprint,
    submitHash: pin.submitHash,
    cid: pin.cid,
    ...(pin.adoption ? { adoption: pin.adoption } : {}),
  })).digest('hex');
}

function parsePin(userId: string, requestId: string, raw: unknown): PersonalBotThreadPin {
  if (raw === null || raw === undefined) {
    // A missing file is handled by readPin. An existing JSON null is corruption.
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_PIN_CORRUPT', 'invalid personal bot thread pin');
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_PIN_CORRUPT', 'invalid personal bot thread pin');
  }
  const row = raw as Record<string, any>;
  let target: PersonalBotThreadTarget;
  try { target = assertTarget(row.target); }
  catch { throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_PIN_CORRUPT', 'invalid personal bot thread pin'); }
  if (row.schemaVersion !== 1 || row.ownerId !== userId || row.requestId !== requestId
    || row.status !== 'pinned' || typeof row.fingerprint !== 'string' || !HASH.test(row.fingerprint)
    || typeof row.submitHash !== 'string' || !HASH.test(row.submitHash)
    || typeof row.cid !== 'string' || !safeId(row.cid)
    || typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt))
    || typeof row.updatedAt !== 'string' || !Number.isFinite(Date.parse(row.updatedAt))
    || row.digestVersion !== 1 || typeof row.digest !== 'string' || !HASH.test(row.digest)
    || (target.kind !== 'new-work' && target.cid !== row.cid)) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_PIN_CORRUPT', 'invalid personal bot thread pin');
  }
  const pin: PersonalBotThreadPin = {
    schemaVersion: 1, ownerId: userId, requestId,
    target,
    fingerprint: row.fingerprint, submitHash: row.submitHash, cid: row.cid,
    status: 'pinned', createdAt: row.createdAt, updatedAt: row.updatedAt,
    digestVersion: 1, digest: row.digest,
  };
  if (row.adoption !== undefined) {
    const plan = personalDraftAdoptionPlan(requestId, row.adoption?.draftCid, row.adoption?.items);
    if (JSON.stringify(plan) !== JSON.stringify(row.adoption)) {
      throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_PIN_CORRUPT', 'invalid personal draft pin adoption');
    }
    pin.adoption = plan;
  }
  if (routeDigest(pin) !== pin.digest) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_PIN_CORRUPT', 'personal bot thread pin is corrupt: digest mismatch for cid/submitHash');
  }
  return pin;
}

type PinnedSourceSnapshot = { conversation: Conversation; assertCurrent(): void };

function authorityError(error: unknown): PersonalBotThreadSubmissionError {
  if (error instanceof PersonalBotThreadSubmissionError) return error;
  const reason = error instanceof Error ? error.message : String(error);
  return new PersonalBotThreadSubmissionError(
    'E_PERSONAL_BOT_THREAD_AUTHORITY_CHANGED',
    `personal bot thread authority changed: ${reason}`,
  );
}

function pinProofCurrent(proof: ReturnType<typeof createReadInputProof>): void {
  try {
    proof.assertCurrent();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PersonalBotThreadSubmissionError(
      'E_PERSONAL_BOT_THREAD_PIN_CORRUPT',
      `personal bot thread pin changed during read: ${reason}`,
    );
  }
}

function sourceProofCurrent(source: PinnedSourceSnapshot): void {
  try {
    source.assertCurrent();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PersonalBotThreadSubmissionError(
      'E_PERSONAL_BOT_THREAD_SOURCE_INVALID',
      `personal bot source changed: ${reason}`,
    );
  }
}

async function readPin(
  userId: string,
  requestId: string,
  proof: ReturnType<typeof createReadInputProof>,
): Promise<PersonalBotThreadPin | null> {
  const file = pinFile(userId, requestId);
  // Observe the exact pin input before the first read and retain it through
  // the caller's awaits, so a replacement cannot return the old receipt.
  try {
    proof.file(file);
    const pin = parsePin(userId, requestId, JSON.parse(await readFile(file, 'utf8')));
    pinProofCurrent(proof);
    return pin;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      pinProofCurrent(proof);
      return null;
    }
    if (error instanceof PersonalBotThreadSubmissionError) throw error;
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_PIN_CORRUPT', 'invalid personal bot thread pin');
  }
}

function assertWorkspaceSkillSelection(
  allowed: ReadonlySet<string> | undefined, selections: SubmitPayloadFingerprintInput['use_selections'],
): void {
  if (allowed && selections?.some(selection => selection.kind === 'skill' && !allowed.has(selection.id))) {
    throw new PersonalBotThreadSubmissionError(
      'E_PERSONAL_BOT_THREAD_SKILL_OUTSIDE_SPACE', 'Selected skill is unavailable in this workspace',
    );
  }
}

async function loadPinnedSource(
  userId: string,
  pin: Pick<PersonalBotThreadPin, 'cid' | 'target'>,
  operation: 'read' | 'execute',
  proof: ReturnType<typeof createReadInputProof>,
  selections?: SubmitPayloadFingerprintInput['use_selections'],
): Promise<PinnedSourceSnapshot> {
  // The original store and selected raw records own this proof. The caller
  // retains its original account generation across the entire operation.
  const conversation = readConversationSourceSync(userId, pin.cid);
  if (!conversation) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_SOURCE_INVALID', 'pinned cid no longer exists');
  }
  if (conversation.deleted_at
    || conversation.personal_bot_agent_id !== pin.target.assistantId
    || (conversation.space_id || null) !== pin.target.spaceId
    || conversation.kind === 'checkpoint-branch-preparing'
    || (pin.target.kind !== 'new-work' && pin.target.cid !== pin.cid)
    || (pin.target.kind === 'resume-session' && !isResumablePersonalBotSession(conversation))
    || (pin.target.kind === 'checkpoint-branch' ? conversation.kind !== 'checkpoint-branch'
      : conversation.kind === 'checkpoint-branch')) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_SOURCE_INVALID', 'pinned cid no longer matches the original assistant/space source');
  }
  if (pin.target.spaceId === null) {
    if (conversation.personal_bot_default_scope !== true || conversation.project_id || conversation.space_id) {
      throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_SOURCE_INVALID', 'pinned cid is not a strict personal default source');
    }
  }
  const scope = capturePersonalBotConversationScopeProof(userId, pin.cid, pin.target.assistantId, conversation);
  try {
    await resolvePersonalBotAgent(userId, pin.target.assistantId, operation === 'execute' ? { submit: true, proof } : { proof });
    const skills = await validatePersonalBotSpace(userId, pin.target.spaceId, pin.target.assistantId, proof, operation);
    assertWorkspaceSkillSelection(skills, selections);
    proof.assertCurrent();
    scope.assertCurrent();
  } catch (error) {
    if (error instanceof Error && /read proof input changed/.test(error.message)) throw authorityError(error);
    throw error;
  }
  return { conversation, assertCurrent: scope.assertCurrent };
}

async function checkpointBranchGuard(userId: string, target: PersonalBotThreadTarget, source: PinnedSourceSnapshot) {
  if (target.kind !== 'checkpoint-branch') return () => {};
  const { captureCheckpointBranchWorkspace } = await import('./cogseed_backend/workspace-checkpoint-branches');
  return captureCheckpointBranchWorkspace(userId, source.conversation);
}

function receipt(pin: PersonalBotThreadPin, created: boolean, claim: SubmitClaim | null, attachmentsReady = true): PersonalBotThreadSubmissionReceipt {
  return {
    requestId: pin.requestId, cid: pin.cid, fingerprint: pin.fingerprint, target: pin.target, created,
    attachments: attachmentsReady ? pin.adoption?.items.map(item => item.destinationName) ?? [] : [],
    ...(pin.adoption ? { attachmentState: attachmentsReady ? 'ready' as const : 'pending' as const } : {}),
    claim: claim ? {
      state: claim.state, runId: claim.run_id, messageId: claim.message_id,
      recipientIds: claim.recipient_ids.slice(), dispatchTurnIds: { ...claim.dispatch_turn_ids },
    } : null,
  };
}

async function adoptedPinCurrent(userId: string, pin: PersonalBotThreadPin, source: PinnedSourceSnapshot): Promise<() => void> {
  return pin.adoption
    ? captureAdoptedPersonalDraft(userId, pin.cid, source.conversation.project_id ?? null, pin.target.spaceId, pin.adoption)
    : () => undefined;
}

async function completeDraftAdoption(
  userId: string, pin: PersonalBotThreadPin, source: PinnedSourceSnapshot, bindingToken: string | undefined,
  assertRoute: () => void,
): Promise<void> {
  if (!pin.adoption) return;
  try {
    const adopted = await adoptedPinCurrent(userId, pin, source);
    assertRoute();
    adopted();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT' || !bindingToken) throw error;
    await adoptPersonalDraftSelection(userId, {
      cid: pin.cid, projectId: source.conversation.project_id ?? null,
      assistantId: pin.target.assistantId, spaceId: pin.target.spaceId,
    }, pin.adoption, bindingToken, assertRoute);
  }
}

/** The original send path uses this host-only fence from claim through
 * acceptance. Its own progress updates can move the conversation index; only
 * a change to the selected original scope invalidates execution. */
export async function capturePersonalBotThreadDispatch(
  userId: string,
  request: unknown,
  payload: SubmitPayloadFingerprintInput,
): Promise<() => boolean> {
  const requestId = assertRequestId(request);
  const account = captureSessionAccountGuard(userId);
  const pinProof = createReadInputProof();
  const access = createReadInputProof();
  const pin = await readPin(userId, requestId, pinProof);
  if (!pin || payload.cid !== pin.cid || submitPayloadFingerprint(payload) !== pin.submitHash) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_CONFLICT', 'personal bot thread submission payload or source conflict');
  }
  const source = await loadPinnedSource(userId, pin, 'execute', access, payload.use_selections);
  const assertWorkspace = await checkpointBranchGuard(userId, pin.target, source);
  const assertFiles = await adoptedPinCurrent(userId, pin, source);
  const current = () => {
    account();
    pinProofCurrent(pinProof);
    access.assertCurrent();
    sourceProofCurrent(source);
    assertWorkspace();
    assertFiles();
    return true;
  };
  current();
  return current;
}

/**
 * Pin one request to the original cid that the owning personal-Bot ensure
 * selected. Same request + same full intent reuses the pin; any target or
 * payload change conflicts before another cid can be created.
 */
export async function pinPersonalBotThreadSubmission(
  userId: string,
  input: PersonalBotThreadSubmissionInput,
): Promise<PersonalBotThreadSubmissionReceipt> {
  const requestId = assertRequestId(input?.requestId);
  const target = assertTarget(input?.target);
  const expectedCid = input.expectedCid;
  if (expectedCid !== undefined && (target.kind !== 'new-work' || typeof expectedCid !== 'string' || !safeId(expectedCid))) {
    throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_TARGET', 'invalid conversation guard');
  }
  const checkDestination = (cid: string | undefined) => {
    if (expectedCid !== undefined && expectedCid !== cid) {
      throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_CHANGED', 'The active conversation changed');
    }
  };
  const payload = normalizePayload(input);
  const draft = input.draftAttachments;
  const adoption = draft ? personalDraftAdoptionPlan(requestId, draft.draftCid, draft.selected) : undefined;
  if (adoption) {
    if (payload.attachments.length || typeof draft!.bindingToken !== 'string') {
      throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_ATTACHMENTS_UNSUPPORTED', 'invalid personal thread attachment selection');
    }
    payload.attachments = adoption.items.map(item => item.destinationName);
  }
  const fingerprint = pinFingerprint(target, payload, adoption);
  const account = captureSessionAccountGuard(userId);
  const proof = createReadInputProof();
  let draftCurrent: (() => void) | undefined;
  const current = (): boolean => {
    try {
      account();
      proof.assertCurrent();
      draftCurrent?.();
    } catch (error) {
      throw authorityError(error);
    }
    if (input.isCurrent && !input.isCurrent()) {
      throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_AUTHORITY_CHANGED', 'personal bot thread account changed');
    }
    return true;
  };
  current();
  // Original-owner lifecycle admission is the OUTER scope. The request pin lock
  // and original Bot-open resolver are acquired only inside it, in that order.
  return withPersonalBotConversationResolution(
    userId,
    target.assistantId,
    target.spaceId,
    { isCurrent: current, checkLatest: checkDestination },
    (resolveOnce) => fileEditLock(pinLock(userId, requestId)).runExclusive(async () => {
      // Recheck the original authority only after waiting for the pin lock.
      current();
      const pinProof = createReadInputProof();
      const existing = await readPin(userId, requestId, pinProof);
      if (existing) {
        if (existing.target.assistantId !== target.assistantId || existing.target.spaceId !== target.spaceId
          || existing.fingerprint !== fingerprint) {
          throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_CONFLICT', 'personal bot thread submission payload conflict');
        }
        checkDestination(existing.cid);
        const source = await loadPinnedSource(userId, existing, 'execute', proof);
        const assertWorkspace = await checkpointBranchGuard(userId, existing.target, source);
        if (submitHash(existing.cid, payload) !== existing.submitHash) {
          throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_PIN_CORRUPT', 'personal bot thread pin submit hash does not match the current intent');
        }
        const assertExisting = () => { current(); sourceProofCurrent(source); pinProofCurrent(pinProof); assertWorkspace(); };
        await completeDraftAdoption(userId, existing, source, draft?.bindingToken, assertExisting);
        assertExisting();
        return receipt(existing, false, null);
      }
      if (payload.attachments.length && !adoption) {
        // No stable attachment identity/draft-scope mapping exists yet. Do not
        // pin a name-only array as if it were a safe first-send contract.
        throw new PersonalBotThreadSubmissionError(
          'E_PERSONAL_BOT_THREAD_ATTACHMENTS_UNSUPPORTED',
          'first personal bot thread submission with attachments is unsupported until draft identity is mapped',
        );
      }
      current();
      await resolvePersonalBotAgent(userId, target.assistantId, { submit: true, proof });
      current();
      const skills = await validatePersonalBotSpace(userId, target.spaceId, target.assistantId, proof, 'execute');
      assertWorkspaceSkillSelection(skills, payload.use_selections);
      current();
      if (adoption) {
        const verified = await verifyPersonalDraftSelection(userId, {
          ...target, draftCid: adoption.draftCid, selected: adoption.items, bindingToken: draft!.bindingToken,
        });
        draftCurrent = verified.assertCurrent;
        current();
      }
      // This is the only resolution/creation call. Existing pins/conflicts
      // above never consume resolveOnce. The resolver owns lifecycle/admission;
      // do not call the public ensure or re-enter lifecycle here.
      const ensured = target.kind === 'new-work' ? await resolveOnce() : null;
      const cid = target.kind === 'new-work' ? ensured!.conversation.conversation_id : target.cid;
      current();
      // Capture one concrete-cid snapshot after original creation and retain it
      // through the guarded rename below.
      const source = await loadPinnedSource(
        userId, { cid, target }, 'execute', proof,
      );
      const assertWorkspace = await checkpointBranchGuard(userId, target, source);
      const guarded = (): boolean => {
        try {
          current();
        } catch (error) {
          throw authorityError(error);
        }
        sourceProofCurrent(source);
        assertWorkspace();
        return true;
      };
      // The first-missing proof remains alive through the final rename. It must
      // reject if another writer created this pin between the strict read and
      // the guarded write; after our write it is intentionally not consulted.
      const guardedFirstWrite = (): boolean => {
        guarded();
        pinProofCurrent(pinProof);
        return true;
      };
      guardedFirstWrite();
      const now = new Date().toISOString();
      const base: Omit<PersonalBotThreadPin, 'digestVersion' | 'digest'> = {
        schemaVersion: 1,
        ownerId: userId,
        requestId,
        target,
        fingerprint,
        submitHash: submitHash(cid, payload),
        cid,
        ...(adoption ? { adoption } : {}),
        status: 'pinned',
        createdAt: now,
        updatedAt: now,
      };
      const pin: PersonalBotThreadPin = { ...base, digestVersion: 1, digest: routeDigest(base) };
      await writeJson(pinFile(userId, requestId), pin, guardedFirstWrite);
      guarded();
      if (adoption) {
        const retainedPin = createReadInputProof();
        if ((await readPin(userId, requestId, retainedPin))?.digest !== pin.digest) {
          throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_PIN_CORRUPT', 'personal bot thread pin changed after write');
        }
        const assertRoute = () => { guarded(); pinProofCurrent(retainedPin); };
        await completeDraftAdoption(userId, pin, source, draft!.bindingToken, assertRoute);
        assertRoute();
      }
      return receipt(pin, ensured?.created ?? false, null);
    }),
  );
}

/** Read the pin and the exact original strict claim; never repairs or reselects. */
export async function readPersonalBotThreadSubmission(
  userId: string,
  requestId: string,
  inspect?: (submission: PersonalBotThreadSubmissionReceipt, projectId: string | null) => Promise<void>,
): Promise<PersonalBotThreadSubmissionReceipt | null> {
  const id = assertRequestId(requestId);
  const account = captureSessionAccountGuard(userId);
  const pinProof = createReadInputProof();
  const proof = createReadInputProof();
  const pin = await readPin(userId, id, pinProof);
  if (!pin) {
    account();
    pinProofCurrent(pinProof);
    return null;
  }
  account();
  const source = await loadPinnedSource(userId, pin, 'read', proof);
  const claim = await _readSubmitClaimStrict(userId, pin.cid, pin.requestId);
  const assertAdopted = await adoptedPinCurrent(userId, pin, source).catch(error => {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return null;
  });
  if (claim && claim.payload_hash !== pin.submitHash) {
    throw new PersonalBotThreadSubmissionError(
      'E_PERSONAL_BOT_THREAD_RECEIPT_MISMATCH',
      'strict submit receipt does not match the pinned full intent',
    );
  }
  const result = receipt(pin, false, claim, assertAdopted !== null);
  // Related reads run inside the original source and account proof window.
  if (inspect) await inspect(result, source.conversation.project_id ?? null);
  try {
    proof.assertCurrent();
  } catch (error) {
    throw authorityError(error);
  }
  sourceProofCurrent(source);
  pinProofCurrent(pinProof);
  assertAdopted?.();
  account();
  return result;
}

export async function readPersonalBotThreadStatus(userId: string, requestId: string) {
  let runStatus: RunStatus | undefined;
  const receipt = await readPersonalBotThreadSubmission(userId, requestId, async (submission, projectId) => {
    const claim = submission.claim;
    if (claim?.state !== 'accepted') return;
    try {
      const { readRun } = await import('./group_chat/run_store');
      const run = await readRun(userId, submission.cid, claim.runId, projectId);
      if (run?.actors.length) {
        if (run.interruption_reason) runStatus = 'interrupted';
        else if (run.status === 'blocked') runStatus = 'waiting';
        else if (run.status !== 'running') runStatus = run.status;
        return;
      }
      // Native turns may carry a bookkeeping run with no tracked actors.
      // The durable Runtime task for the exact user message owns its outcome.
      const { readCogSeedTaskByRequestIdStrict } = await import('./cogseed_backend/task-store');
      const task = await readCogSeedTaskByRequestIdStrict(userId, `req-followup-${claim.messageId}`);
      if (task?.conversationId === submission.cid && task.agentId === submission.target.assistantId
        && task.groupChatRunId === claim.runId && task.groupChatSourceMessageId === claim.messageId) {
        switch (task.status) {
          case 'background': case 'running': runStatus = 'running'; break;
          case 'waiting_user': runStatus = 'waiting'; break;
          case 'cancelled': runStatus = 'stopped'; break;
          case 'recoverable': runStatus = 'interrupted'; break;
          case 'completed': case 'failed': runStatus = task.status; break;
        }
      } else if (run?.status === 'failed' || run?.status === 'stopped') {
        runStatus = run.status;
      }
    } catch (error) {
      // Outcome reads are optional. A durable acceptance remains valid if an
      // execution record becomes temporarily unreadable.
      log.warn('submission execution status unavailable', { error: logErrorRef(error) });
    }
  });
  return receipt && { ...receipt, ...(runStatus ? { runStatus } : {}) };
}

/** Stage 1 only: no real task/run continuation authority is accepted yet. */
export async function pinPersonalBotThreadContinuation(
  userId: string,
  input: { requestId: string; taskId: string; runId?: string; content?: string },
): Promise<{ requestId: string; taskId: string; runId?: string; action: 'unavailable'; reason: string }> {
  const requestId = assertRequestId(input?.requestId);
  const taskId = typeof input?.taskId === 'string' && safeId(input.taskId) ? input.taskId : '';
  if (!taskId) throw new PersonalBotThreadSubmissionError('E_PERSONAL_BOT_THREAD_INVALID_ID', 'invalid task id');
  captureSessionAccountGuard(userId)();
  return {
    requestId, taskId,
    ...(typeof input.runId === 'string' && input.runId ? { runId: input.runId } : {}),
    action: 'unavailable',
    reason: 'continuation_owner_not_implemented',
  };
}
