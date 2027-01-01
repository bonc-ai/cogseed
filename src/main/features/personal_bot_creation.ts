/** Confirmed native-assistant creation is keyed by account + request id.
 * The receipt stores only the request id, a canonical input fingerprint, the
 * reserved agent id and whether the explicit shelf association completed.
 * Draft text, authorization and path literals are never stored in it. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { userPersonalBotLocalDir } from '../paths';
import { genAgentId, readJson, safeId, writeJson } from '../storage';
import { fileEditLock } from '../util/locks';
import { createLogger } from '../logger';
import { createReadInputProof } from '../util/read-input-proof';
import { isKnownColor, isKnownIcon } from './avatars';
import {
  createPersonalAssistantForUser, getAgentRuntimeSpecForUser, type Agent, type CreatePersonalAssistantOptions,
} from './agents';
import { withAssistantLifecycleAdmission } from './assistant_lifecycle/admission';
import { cogSeedRequestFingerprint } from './cogseed_backend/request-fingerprint';
import { isPersonalBotAvailable, resolvePersonalBotAgent } from './personal_bot';
import { addPersonalBotShelfId, readHiddenPersonalBotShelfIds } from './personal_bot_shelf';

const log = createLogger('personal-bot-creation');
const KIND = 'personal_assistant_creation';
const HASH = /^[a-f0-9]{64}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type PersonalAssistantCreationInput = CreatePersonalAssistantOptions & { requestId?: unknown };

interface Receipt {
  version: 1; kind: typeof KIND; requestId: string; fingerprint: string; agentId: string; listed: boolean;
  membership?: { assistantId: string; spaceId: string; revision: string };
}

function assertRequestId(value: unknown): string {
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) throw new Error('invalid personal assistant creation request id');
  return value;
}

function creationDirectory(userId: string): string {
  return path.join(userPersonalBotLocalDir(userId), 'creation-requests');
}

export function personalAssistantCreationRequestFile(userId: string, requestId: string): string {
  assertRequestId(requestId);
  return path.join(creationDirectory(userId),
    `${cogSeedRequestFingerprint('create', { kind: KIND, requestId })}.json`);
}

function fingerprintOf(input: PersonalAssistantCreationInput, requestId: string): string {
  return cogSeedRequestFingerprint('create', {
    kind: KIND, requestId,
    name: typeof input.name === 'string' ? input.name.trim() : '',
    description: typeof input.description === 'string' ? input.description : '',
    ...(typeof input.directory === 'string' && input.directory ? { directory: input.directory } : {}),
    instructions: typeof input.instructions === 'string' ? input.instructions : '',
    ...(isKnownIcon(input.icon) ? { icon: input.icon } : {}),
    ...(isKnownColor(input.color) ? { color: input.color } : {}),
  });
}

function creationError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function parseReceipt(raw: unknown): Receipt | undefined {
  const row = raw as Partial<Receipt> | null;
  if (!row || typeof row !== 'object' || Array.isArray(row) || row.version !== 1 || row.kind !== KIND
    || typeof row.requestId !== 'string' || !REQUEST_ID.test(row.requestId)
    || typeof row.fingerprint !== 'string' || !HASH.test(row.fingerprint)
    || typeof row.agentId !== 'string' || !/^[a-f0-9]{12}$/.test(row.agentId) || typeof row.listed !== 'boolean') return undefined;
  const membership = row.membership;
  if (membership !== undefined && (!membership || !safeId(membership.assistantId) || !safeId(membership.spaceId)
    || typeof membership.revision !== 'string' || !HASH.test(membership.revision))) return;
  return { version: 1, kind: KIND, requestId: row.requestId, fingerprint: row.fingerprint,
    agentId: row.agentId, listed: row.listed, membership };
}

async function readReceipt(file: string): Promise<Receipt | undefined> {
  if (!fs.existsSync(file)) return undefined;
  const receipt = parseReceipt(await readJson<unknown>(file, { strict: true }));
  if (!receipt) throw creationError('invalid personal assistant creation receipt', 'E_PERSONAL_ASSISTANT_CREATION_CORRUPT');
  return receipt;
}

/** Original create entry. A missing request id keeps legacy behavior unchanged;
 * a confirmed request reserves its stable agent id before the first write. */
export async function createPersonalAssistantWithRequest(
  userId: string, input: PersonalAssistantCreationInput,
  membership?: Receipt['membership'],
): Promise<Agent | null> {
  if (input.requestId === undefined) return createPersonalAssistantForUser(userId, input);
  if (!safeId(userId)) throw new Error('invalid user id');
  const requestId = assertRequestId(input.requestId);
  const file = personalAssistantCreationRequestFile(userId, requestId);
  const fingerprint = fingerprintOf(input, requestId);
  const guard = captureSessionAccountGuard(userId);
  return fileEditLock(file).runExclusive(async () => {
    guard();
    const existing = await readReceipt(file);
    guard();
    if (existing) {
      if (existing.requestId !== requestId || existing.fingerprint !== fingerprint
        || existing.membership?.spaceId !== membership?.spaceId || existing.membership?.assistantId !== membership?.assistantId) {
        throw creationError('personal assistant creation request conflict', 'E_PERSONAL_ASSISTANT_CREATION_CONFLICT');
      }
      const found = await getAgentRuntimeSpecForUser(userId, existing.agentId);
      guard();
      if (found?.source !== 'custom') throw creationError('personal assistant creation unavailable', 'E_PERSONAL_ASSISTANT_CREATION_UNAVAILABLE');
      return found;
    }
    const receipt: Receipt = { version: 1, kind: KIND, requestId, fingerprint,
      agentId: genAgentId(), listed: false, membership };
    await writeJson(file, receipt, () => { guard(); return true; });
    guard();
    const agent = await createPersonalAssistantForUser(userId, input, receipt.agentId).catch(async error => {
      // Only a known pre-write rejection permits another creation attempt.
      // A missing agent after an ambiguous error may have been deleted.
      guard();
      if (/^E_AGENT_NAME_|^E_ASSISTANT_INSTRUCTIONS_INVALID$/.test(error?.code ?? '')) {
        await fs.promises.rm(file, { force: true });
      }
      throw error;
    });
    guard();
    if (!agent) throw creationError('personal assistant creation unavailable', 'E_PERSONAL_ASSISTANT_CREATION_UNAVAILABLE');
    return agent;
  });
}

/** Complete only the associations confirmed with the original request. */
export async function completePersonalAssistantCreation(userId: string, requestId: string, expectedAgentId?: string): Promise<Agent | null> {
  const id = assertRequestId(requestId);
  if (!safeId(userId)) throw new Error('invalid user id');
  const file = personalAssistantCreationRequestFile(userId, id);
  const guard = captureSessionAccountGuard(userId);
  return fileEditLock(file).runExclusive(async () => {
    guard();
    const receipt = await readReceipt(file);
    if (!receipt) throw creationError('personal assistant creation request not found', 'E_PERSONAL_ASSISTANT_CREATION_NOT_FOUND');
    if (receipt.requestId !== id || (expectedAgentId !== undefined && receipt.agentId !== expectedAgentId)) {
      throw creationError('personal assistant creation request conflict', 'E_PERSONAL_ASSISTANT_CREATION_CONFLICT');
    }
    // Space mutation owns its lifecycle admission. Do not nest the same
    // assistant lock around it. A later shelf failure can retry independently.
    if (receipt.membership) {
      const { ensureCreatedMember } = await import('./personal_bot_workspace');
      if ((await readHiddenPersonalBotShelfIds(userId)).includes(receipt.agentId)) return null;
      guard();
      await ensureCreatedMember(userId, receipt.agentId, receipt.membership, receipt.listed);
    }
    return withAssistantLifecycleAdmission(userId, receipt.agentId, async () => {
      guard();
      const proof = createReadInputProof();
      const agent = await resolvePersonalBotAgent(userId, receipt.agentId, { proof }).catch(() => null);
      if (agent?.source !== 'custom' || !await isPersonalBotAvailable(userId, agent, proof)) return null;
      const current = () => { guard(); proof.assertCurrent(); };
      const visible = await addPersonalBotShelfId(userId, receipt.agentId, {
        assertCurrent: current, alreadyListed: receipt.listed,
      });
      guard();
      if (!visible) return null;
      if (!receipt.listed) {
        await writeJson(file, { ...receipt, listed: true } satisfies Receipt, () => { guard(); return true; });
      }
      return agent;
    });
  });
}

/** Startup compensation: only confirm a pending receipt whose reserved object
 * still exists. It never recreates a missing/deleted object or touches another account. */
export async function recoverPendingPersonalAssistantCreations(userId: string, signal?: AbortSignal): Promise<void> {
  if (!safeId(userId)) throw new Error('invalid user id');
  const guard = captureSessionAccountGuard(userId);
  const directory = creationDirectory(userId);
  if (!fs.existsSync(directory)) return;
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    if (signal?.aborted) return;
    guard();
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    try {
      const receipt = parseReceipt(await readJson<unknown>(path.join(directory, entry.name), { strict: true }));
      if (!receipt || receipt.listed
        || path.join(directory, entry.name) !== personalAssistantCreationRequestFile(userId, receipt.requestId)) continue;
      guard();
      if (signal?.aborted) return;
      await completePersonalAssistantCreation(userId, receipt.requestId);
    } catch {
      log.warn('personal assistant creation recovery deferred');
    }
    guard();
  }
}
