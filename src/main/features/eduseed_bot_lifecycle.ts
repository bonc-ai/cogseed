import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { EDUSEED_PACKAGE, eduSeedCreateBot, eduSeedRole, type EduSeedStatus } from '../../shared/eduseed-bot-contract';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { agentDefinitionFile, userLocalConfigDir } from '../paths';
import { genAgentId, readJsonSync, writeJsonSync } from '../storage';
import { fileEditLock } from '../util/locks';
import { listPackageSkills, readPackagesRegistry } from './packages';
import { disconnectPluginAuthorization, getPluginAuthStatus } from './plugin_oauth_flow';
import { readPluginOAuth } from './plugin_oauth_store';
import { readPluginRuntimeConfig } from './plugin_ui';

const entrySchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]+$/), name: z.string(), identity: z.string(), revision: z.string().uuid(),
  phase: z.enum(['creating', 'active', 'disconnecting', 'archived', 'deleting', 'recycled']),
  draftProfile: z.object({ description: z.string().optional(), instructions: z.string().optional() }).optional(),
  revokeBeforeDelete: z.boolean().optional(),
  recycleBatchId: z.string().optional(),
});
const stateSchema = z.object({
  version: z.literal(1), entries: z.array(entrySchema), serverRevoked: z.boolean().optional(),
});
type Entry = z.infer<typeof entrySchema>;
type State = z.infer<typeof stateSchema>;

const statePath = (userId: string) => join(userLocalConfigDir(userId), 'eduseed-bot.json');
const lockFor = (userId: string) => fileEditLock(statePath(userId));
const exists = (userId: string, id: string) => existsSync(agentDefinitionFile(userId, id));
function readState(userId: string): State {
  const value = readJsonSync<unknown>(statePath(userId), { strict: true });
  if (value && typeof value === 'object' && Object.keys(value).length === 0) return { version: 1, entries: [] };
  return stateSchema.parse(value);
}
function save(userId: string, state: State) {
  writeJsonSync(statePath(userId), state);
  // Runtime changes use the existing package push namespace and are read back
  // through user-scoped IPC. No credentials or identity are pushed.
  try {
    const ipc = require('../ipc') as { broadcastToRenderer?: (name: string, payload: unknown) => void };
    ipc.broadcastToRenderer?.('packages:eduseed-bot-changed', {});
  } catch { /* Isolated lifecycle calls still read back from disk. */ }
}

export function eduSeedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code: `E_EDUSEED_${code}` });
}

function activeEntry(userId: string, state: State) {
  return state.entries.find(row => row.phase === 'creating' || row.phase === 'disconnecting'
      || row.phase === 'deleting' && row.revokeBeforeDelete
      || row.phase === 'active' && exists(userId, row.id))
    ?? state.entries.find(row => row.phase === 'recycled' && exists(userId, row.id))
    ?? state.entries.find(row => row.phase === 'deleting');
}

/** 当前教育 BOT 的 agent id（非 recycled）。供宿主识别“教育助手”会话：技能注入、
 * 工具能力授予都只认这个 id，不依赖模型自述。 */
export function eduSeedActiveBotId(userId: string): string | undefined {
  const { status } = readEduSeedContext(userId);
  return status.bot && status.bot.state !== 'recycled' ? status.bot.id : undefined;
}

/** 仅当教育 BOT 已就绪（绑定/插件/身份一致）时返回其 agent id。 */
export function eduSeedReadyBotId(userId: string): string | undefined {
  const { status } = readEduSeedContext(userId);
  return status.bot?.state === 'ready' ? status.bot.id : undefined;
}

/** 当前启用中的教育插件包提供的技能 id（8 个）。 */
export function eduSeedPackageSkillIds(userId: string): string[] {
  const pkg = readPackagesRegistry(userId).packages.find(item => item.name === EDUSEED_PACKAGE);
  if (!pkg || pkg.enabled === false) return [];
  return listPackageSkills(userId, pkg);
}

export function isEduSeedBotAgent(userId: string, agentId: string): boolean {
  return Boolean(agentId) && eduSeedActiveBotId(userId) === agentId;
}

export function readEduSeedContext(userId: string) {
  const state = readState(userId);
  const entry = activeEntry(userId, state);
  const pkg = readPackagesRegistry(userId).packages.find(item => item.name === EDUSEED_PACKAGE);
  const { course_id: courseId } = readPluginRuntimeConfig(userId, EDUSEED_PACKAGE);
  const auth = getPluginAuthStatus(userId, EDUSEED_PACKAGE);
  const role = eduSeedRole.safeParse(auth.role);
  const connectionId = auth.hubSignedIn && auth.authorized && auth.method === 'oauth' && role.success && auth.personId
    ? createHash('sha256').update(JSON.stringify([auth.serverUrl, auth.personId])).digest('hex') : undefined;
  const enabled = Boolean(pkg && pkg.enabled !== false);
  const status: EduSeedStatus = {
    installed: Boolean(pkg), enabled, hubSignedIn: auth.hubSignedIn, state: auth.state,
    role: connectionId && role.success ? role.data : null,
    ...(connectionId ? { identity: auth.personId, connectionId } : {}),
    ...(courseId ? { courseId } : {}), platformUrl: auth.serverUrl,
    ...(state.serverRevoked !== undefined ? { serverRevoked: state.serverRevoked } : {}),
  };
  const assistantIds = state.entries.filter(row => row.phase !== 'creating' && exists(userId, row.id)).map(row => row.id);
  if (assistantIds.length) status.assistantIds = assistantIds;
  if (entry) {
    const mode = entry.phase === 'deleting' || entry.phase === 'creating' || entry.phase === 'disconnecting' ? entry.phase
      : connectionId && connectionId !== entry.identity ? 'identity_changed'
        : entry.phase === 'active' && enabled && connectionId ? 'ready' : 'unbound';
    status.bot = { id: entry.id, name: entry.name, state: mode };
  } else {
    const recycled = state.entries.find(row => row.phase === 'recycled');
    if (recycled) status.bot = { id: recycled.id, name: recycled.name, state: 'recycled' };
  }
  return { state, entry, status, personId: auth.personId };
}

export async function createEduSeedBot(userId: string, payload: unknown) {
  const input = eduSeedCreateBot.parse(payload);
  const account = captureSessionAccountGuard(userId);
  return lockFor(userId).runExclusive(async () => {
    account();
    const { status, state, entry } = readEduSeedContext(userId);
    if (!status.enabled || !status.connectionId || input.connectionId !== status.connectionId) {
      throw eduSeedError('AUTH_CHANGED', 'Connect the current EduSeed account before creating a BOT.');
    }
    if (entry?.phase === 'deleting' || entry?.phase === 'disconnecting') {
      throw eduSeedError('LIFECYCLE_BUSY', 'Finish the pending EduSeed operation first.');
    }
    if (entry?.phase === 'active' && entry.identity === status.connectionId) return status;
    if (entry && entry.identity !== status.connectionId && !input.replace) {
      throw eduSeedError('IDENTITY_CHANGED', 'Confirm switching to the new course identity.');
    }
    let draft = entry && entry.identity === status.connectionId ? entry : undefined;
    if (!draft) {
      if (entry) entry.phase = 'archived';
      draft = { id: genAgentId(), name: input.name, identity: status.connectionId,
        revision: randomUUID(), phase: 'creating',
        draftProfile: { description: input.description, instructions: input.instructions } };
      state.entries.unshift(draft);
      save(userId, state);
    }
    const { createPersonalAssistantForUser, getAgentForUser } = await import('./agents');
    let agent = await getAgentForUser(userId, draft.id);
    account();
    if (!agent) {
      try {
        agent = await createPersonalAssistantForUser(userId, { name: draft.name,
          description: draft.draftProfile?.description || 'EduSeed',
          instructions: draft.draftProfile?.instructions }, draft.id);
      } catch (error) {
        // A rejected name created no assistant. Keep the reserved ID but let
        // the next explicit attempt carry the corrected name.
        if (!exists(userId, draft.id)) {
          state.entries = state.entries.filter(row => row.id !== draft.id);
          if (entry && entry.id !== draft.id && exists(userId, entry.id)) entry.phase = 'active';
          save(userId, state);
        }
        throw error;
      }
    }
    account();
    if (!agent || readEduSeedContext(userId).status.connectionId !== draft.identity) {
      throw eduSeedError('AUTH_CHANGED', 'The course identity changed during setup.');
    }
    const { addPersonalBotToShelf } = await import('./personal_bot');
    await addPersonalBotToShelf(userId, draft.id);
    account();
    if (readEduSeedContext(userId).status.connectionId !== draft.identity) {
      throw eduSeedError('AUTH_CHANGED', 'The course identity changed during setup.');
    }
    draft.name = agent.name;
    draft.phase = 'active';
    delete draft.draftProfile;
    draft.revision = randomUUID();
    delete state.serverRevoked;
    save(userId, state);
    return readEduSeedContext(userId).status;
  });
}

export async function withEduSeedAuthorizationStart<T>(userId: string, start: () => Promise<T>): Promise<T> {
  return lockFor(userId).runExclusive(() => {
    const entry = activeEntry(userId, readState(userId));
    if (entry?.phase === 'deleting' || entry?.phase === 'disconnecting') {
      throw eduSeedError('LIFECYCLE_BUSY', 'Finish disconnecting or deleting this BOT first.');
    }
    return start();
  });
}

async function revoke(userId: string) {
  const receipt = await disconnectPluginAuthorization(userId, EDUSEED_PACKAGE, { revokeAll: false });
  if (receipt.ok === false) throw eduSeedError(receipt.error, receipt.message);
  return receipt;
}

export async function disconnectEduSeedBot(userId: string) {
  const account = captureSessionAccountGuard(userId);
  return lockFor(userId).runExclusive(async () => {
    account();
    const state = readState(userId);
    const entry = activeEntry(userId, state);
    if (entry?.phase === 'deleting') throw eduSeedError('LIFECYCLE_BUSY', 'Finish deleting this BOT first.');
    if (entry?.phase === 'active' || entry?.phase === 'disconnecting') {
      entry.phase = 'disconnecting';
      entry.revision = randomUUID();
      save(userId, state);
    }
    const hadGrant = Boolean(readPluginOAuth(userId, EDUSEED_PACKAGE).record.tokens);
    const receipt = await revoke(userId);
    if (entry?.phase === 'disconnecting') entry.phase = 'active';
    if (hadGrant) state.serverRevoked = receipt.serverRevoked;
    save(userId, state);
    account();
    return receipt;
  });
}

export async function deleteManagedEduSeedBot(userId: string, id: string, confirmed = false) {
  const account = captureSessionAccountGuard(userId);
  return lockFor(userId).runExclusive(async () => {
    account();
    const { state, status, entry: active } = readEduSeedContext(userId);
    const entry = state.entries.find(row => row.id === id);
    if (!entry) {
      if (confirmed) throw eduSeedError('BOT_REQUIRED', 'Select an existing education BOT.');
      return undefined;
    }
    if (!confirmed && entry.phase === 'archived') return undefined;
    if (!confirmed) throw eduSeedError('DELETE_CONFIRM_REQUIRED', 'Delete this BOT in its education settings.');
    if (entry.phase === 'recycled' && !exists(userId, id)) return { status, deleted: true };
    if (entry.phase !== 'deleting') {
      entry.revokeBeforeDelete = active?.id === id && entry.phase !== 'recycled'
        && (entry.phase === 'disconnecting' || !status.connectionId || status.connectionId === entry.identity);
      entry.phase = 'deleting';
      entry.revision = randomUUID();
      save(userId, state);
    }
    if (entry.revokeBeforeDelete) {
      const hadGrant = Boolean(readPluginOAuth(userId, EDUSEED_PACKAGE).record.tokens);
      const receipt = await revoke(userId);
      if (hadGrant) state.serverRevoked = receipt.serverRevoked;
      entry.revokeBeforeDelete = false;
      save(userId, state);
    }
    account();
    if (exists(userId, id)) {
      if (!entry.recycleBatchId) {
        const { createAppRecycleBatchForAgent } = await import('./recycle_bin');
        const batch = await createAppRecycleBatchForAgent(userId, id, { strict: true });
        if (!batch) throw eduSeedError('RECYCLE_FAILED', 'Could not prepare the recycle-bin copy.');
        entry.recycleBatchId = batch.id;
        save(userId, state);
      }
      account();
      const { deleteCustomAgentForUser } = await import('./agents');
      if (!await deleteCustomAgentForUser(userId, id)) throw eduSeedError('DELETE_FAILED', 'Could not delete the education BOT.');
    }
    entry.phase = 'recycled';
    delete entry.recycleBatchId;
    delete entry.revokeBeforeDelete;
    save(userId, state);
    account();
    return { status: readEduSeedContext(userId).status, deleted: true };
  });
}
