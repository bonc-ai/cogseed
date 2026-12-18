/** Explicit machine-local service pins/grants, separate from account contacts
 * and reception workspace grants. Every decision rechecks the normal session,
 * deletion generation and current pin. Corrupt state fails closed, never resets.
 * Only trusted owner flows may call confirm/approve/import; no model tool/IPC
 * is registered here. Pinning requires independent account/key confirmation. */
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { userLocalRoot, userContactDeletionFencesFile, userContactsFile } from '../../paths';
import { readJson, safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { encryptLocalSecret, decryptLocalSecret } from '../../util/local-secret-store';
import { currentHubIdentity, isHubIdentityCurrent } from '../hub_account/transport';
import { getCachedContact } from './store';
import { isValidP3394AgentId } from '../p3394_bridge/identity';
import { serviceDigest, serviceKeyFingerprint, signServiceValue, verifyServiceValue, type ServicePeerPin, type ServiceGrantReceipt, type ServiceGrant } from '../p3394_bridge/service-identity';

interface LocalKey { accountId: string; botId: string; publicKey: string; privateKeyEnc: string }
export const SERVICE_EXECUTION_CAPABILITY = 'workspace.summary.read.v1' as const;
export const SERVICE_EXECUTION_TOOL_POLICY = Object.freeze({ fileRead: 'explicit_roots', fileWrite: 'none', shell: 'none', skillRun: 'none', network: 'none', connectors: 'none' } as const);
export interface ServiceExecutionBinding {
  version: 1; targetBotId: string; capability: typeof SERVICE_EXECUTION_CAPABILITY;
  workspaceRoot: string; workspaceIdentity: { dev: string; ino: string };
  toolPolicy: typeof SERVICE_EXECUTION_TOOL_POLICY;
  pinSnapshot: string; targetSnapshot: string; scopeDigest: string;
}
export interface ServiceExecutionGrantReceipt extends ServiceGrantReceipt { grant: ServiceGrant & { scopeDigest: string } }
export interface ServiceExecutionGrantReference { pinId: string; grantId: string; scopeDigest: string }
export interface ServiceExecutionGrantView { pin: ServicePeerPin; receipt: ServiceExecutionGrantReceipt; execution: ServiceExecutionBinding }
interface StoredGrant { pinId: string; receipt: ServiceGrantReceipt; revoked: boolean; execution?: ServiceExecutionBinding }
export function serviceExecutionScopeDigest(ownerAccountId: string, expiresAt: string, execution: Omit<ServiceExecutionBinding, 'scopeDigest'>): string {
  const { scopeDigest: _ignored, ...scope } = execution as ServiceExecutionBinding;
  return serviceDigest([ownerAccountId, expiresAt, scope]);
}
function validExecution(value: ServiceExecutionBinding): boolean {
  return !!value && value.version === 1 && isValidP3394AgentId(value.targetBotId) && value.capability === SERVICE_EXECUTION_CAPABILITY
    && typeof value.workspaceRoot === 'string' && path.isAbsolute(value.workspaceRoot)
    && !!value.workspaceIdentity && /^[0-9]+$/.test(value.workspaceIdentity.dev) && /^[0-9]+$/.test(value.workspaceIdentity.ino)
    && typeof value.workspaceIdentity.dev === 'string' && typeof value.workspaceIdentity.ino === 'string'
    && serviceDigest(value.toolPolicy) === serviceDigest(SERVICE_EXECUTION_TOOL_POLICY)
    && [value.pinSnapshot, value.targetSnapshot, value.scopeDigest].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v));
}
interface ServiceFile { version: 1; pins: ServicePeerPin[]; keys: LocalKey[]; inbound: StoredGrant[]; outbound: StoredGrant[] }
function bounded(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim();
}
/** One schema at both ingress and strict read: a valid signature never makes
 * an otherwise malformed grant safe to persist. */
function validServiceReceipt(value: unknown): value is ServiceGrantReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const receipt = value as Partial<ServiceGrantReceipt>;
  const g = receipt.grant;
  return !!g && typeof g === 'object' && !Array.isArray(g) && bounded(receipt.signature)
    && bounded(g.id) && safeId(g.issuerAccountId) && safeId(g.callerAccountId)
    && isValidP3394AgentId(g.targetBotId) && isValidP3394AgentId(g.callerBotId)
    && typeof g.callerKeyFingerprint === 'string' && /^[a-f0-9]{64}$/.test(g.callerKeyFingerprint)
    && typeof g.capability === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(g.capability)
    && bounded(g.expiresAt) && Number.isFinite(Date.parse(g.expiresAt))
    && ((g as ServiceExecutionGrantReceipt['grant']).scopeDigest === undefined || typeof (g as ServiceExecutionGrantReceipt['grant']).scopeDigest === 'string' && /^[a-f0-9]{64}$/.test((g as ServiceExecutionGrantReceipt['grant']).scopeDigest));
}
export function serviceAuthorizationFile(userId: string): string {
  if (!safeId(userId)) throw new Error('service_invalid_user');
  return path.join(userLocalRoot(userId), 'p3394-service-authorizations.json');
}
function capture(userId: string) {
  const scope = currentHubIdentity(userId);
  if (!scope) throw new Error('service_account_required');
  return { accountId: scope.accountId, current: () => isHubIdentityCurrent(userId, scope), assert() { if (!isHubIdentityCurrent(userId, scope)) throw new Error('service_account_changed'); } };
}
async function read(userId: string): Promise<ServiceFile> {
  const file = serviceAuthorizationFile(userId);
  // readJson's missing-file fallback is {}, which is NOT an empty valid store.
  // Inspect absence separately; an existing {} / null / unknown schema is bad.
  try { await fs.access(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, pins: [], keys: [], inbound: [], outbound: [] };
    throw error;
  }
  const value = await readJson<Partial<ServiceFile>>(file, { strict: true });
  const invalid = () => { throw new Error('service_state_invalid'); };
  if (!value || typeof value !== 'object' || value.version !== 1 || !Array.isArray(value.pins) || !Array.isArray(value.keys) || !Array.isArray(value.inbound) || !Array.isArray(value.outbound)) return invalid();
  const unique = (rows: string[]) => new Set(rows).size === rows.length;
  const validGrant = (e: StoredGrant) => validServiceReceipt(e?.receipt) && bounded(e.pinId) && typeof e.revoked === 'boolean'
    && (e.execution === undefined || validExecution(e.execution) && e.execution.targetBotId === e.receipt.grant.targetBotId
      && e.execution.capability === e.receipt.grant.capability && (e.receipt as ServiceExecutionGrantReceipt).grant.scopeDigest === e.execution.scopeDigest
      && serviceExecutionScopeDigest(e.receipt.grant.issuerAccountId, e.receipt.grant.expiresAt, e.execution) === e.execution.scopeDigest);
  try {
    for (const p of value.pins) {
      if (!p || !/^[a-f0-9]{64}$/.test(p.id) || !safeId(p.ownerAccountId) || !safeId(p.accountId)
        || !isValidP3394AgentId(p.botId) || !isValidP3394AgentId(p.applicationId) || normalizeServiceEndpoint(p.endpoint) !== p.endpoint
        || !Number.isSafeInteger(p.contactGeneration) || p.contactGeneration < 1 || !Number.isFinite(Date.parse(p.confirmedAt))
        || p.id !== serviceDigest([p.ownerAccountId, p.accountId, p.botId, p.endpoint])) return invalid();
      serviceKeyFingerprint(p.publicKey);
    }
    for (const k of value.keys) {
      if (!k || !safeId(k.accountId) || !isValidP3394AgentId(k.botId) || !bounded(k.privateKeyEnc, 32_000)) return invalid();
      serviceKeyFingerprint(k.publicKey);
    }
    if (!unique(value.pins.map(p => p.id)) || !unique(value.keys.map(k => serviceDigest([k.accountId, k.botId])))) return invalid();
    for (const entries of [value.inbound, value.outbound]) {
      if (!entries.every(validGrant) || !unique(entries.map(e => e.receipt.grant.id))) return invalid();
      for (const entry of entries) if (!value.pins.some(p => p.id === entry.pinId)) return invalid();
    }
  } catch { return invalid(); }
  return value as ServiceFile;
}
async function mutate<T>(userId: string, fn: (data: ServiceFile, owner: ReturnType<typeof capture>) => Promise<T>, hostAssertCurrent?: () => void): Promise<T> {
  // Separate native function argument: never read this authority from input/JSON.
  if (hostAssertCurrent !== undefined && typeof hostAssertCurrent !== 'function') throw new Error('service_host_guard_required');
  hostAssertCurrent?.();
  const owner = capture(userId);
  const assertCurrent = () => { hostAssertCurrent?.(); owner.assert(); };
  return fileEditLock(serviceAuthorizationFile(userId)).runExclusive(async () => {
    assertCurrent();
    const data = await read(userId);
    assertCurrent();
    const result = await fn(data, owner);
    assertCurrent();
    await writeJson(serviceAuthorizationFile(userId), data, () => { assertCurrent(); return true; });
    return result;
  });
}
/** Service-only strict read of the ORIGINAL relation fence. The ordinary
 * contact reader intentionally normalizes legacy/corrupt rows; that fallback
 * cannot establish a generation for service authorization. Never repair here. */
export async function serviceContactGeneration(userId: string, peerAccountId: string): Promise<number> {
  let raw: unknown;
  try { raw = JSON.parse(await fs.readFile(userContactDeletionFencesFile(userId), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('service_contact_fence_invalid');
  }
  let value = 1; // Only true absence, or a valid ledger with no peer, is initial.
  if (raw !== undefined) {
    const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
    if (!record(raw) || raw.version !== 1 || !record(raw.entries)) throw new Error('service_contact_fence_invalid');
    for (const [peer, row] of Object.entries(raw.entries)) {
      if (!safeId(peer) || !record(row) || row.peerUserId !== peer || !Number.isSafeInteger(row.generation) || (row.generation as number) < 1
        || typeof row.fenced !== 'boolean' || !['pending', 'complete'].includes(row.cleanup as string)
        || !['active', 'deleting', 'deleted', 'readding'].includes(row.state as string)
        || (row.state === 'active') !== (row.fenced === false)
        || (['active', 'deleted'].includes(row.state as string) && row.cleanup !== 'complete')
        || typeof row.updatedAt !== 'string' || !Number.isFinite(Date.parse(row.updatedAt))
        || (row.readdAuthority !== undefined && !['local', 'hub'].includes(row.readdAuthority as string))) throw new Error('service_contact_fence_invalid');
      if (row.pendingContact !== undefined) {
        const pending = row.pendingContact;
        if (!record(pending) || pending.userId !== peer || typeof pending.name !== 'string' || typeof pending.addedAt !== 'string'
          || !Number.isFinite(Date.parse(pending.addedAt)) || (pending.phoneMasked !== undefined && typeof pending.phoneMasked !== 'string')) throw new Error('service_contact_fence_invalid');
      }
      if (peer === peerAccountId) {
        if (row.fenced) throw new Error('service_contact_deleted');
        value = row.generation as number;
      }
    }
  }
  if (!(await getCachedContact(userId, peerAccountId))) throw new Error('service_contact_required');
  return value;
}
export function normalizeServiceEndpoint(raw: string): string {
  const url = new URL(raw);
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost';
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('service_https_endpoint_required');
  return url.origin;
}
/** Explicit owner-confirmed account→BOT→key→endpoint pin; not a grant. */
export async function confirmServicePeer(userId: string, input: {
  peerAccountId: string; peerBotId: string; endpoint: string; applicationId: string; publicKey: string; confirmation: 'owner-confirmed';
}, hostAssertCurrent?: () => void): Promise<ServicePeerPin> {
  if (input.confirmation !== 'owner-confirmed') throw new Error('service_owner_confirmation_required');
  if (!safeId(input.peerAccountId) || !isValidP3394AgentId(input.peerBotId) || !isValidP3394AgentId(input.applicationId)) throw new Error('service_invalid_identity');
  const endpoint = normalizeServiceEndpoint(input.endpoint);
  serviceKeyFingerprint(input.publicKey);
  return mutate(userId, async (data, owner) => {
    if (input.peerAccountId === owner.accountId) throw new Error('service_cross_account_required');
    const contactGeneration = await serviceContactGeneration(userId, input.peerAccountId);
    const id = serviceDigest([owner.accountId, input.peerAccountId, input.peerBotId, endpoint]);
    const pin: ServicePeerPin = { id, ownerAccountId: owner.accountId, accountId: input.peerAccountId, botId: input.peerBotId,
      endpoint, applicationId: input.applicationId, publicKey: input.publicKey, contactGeneration, confirmedAt: new Date().toISOString() };
    const old = data.pins.find(p => p.id === id);
    // Rotation invalidates grants, including when a previous key is later restored.
    if (old && (old.publicKey !== pin.publicKey || old.applicationId !== pin.applicationId || old.contactGeneration !== pin.contactGeneration)) {
      for (const grant of [...data.inbound, ...data.outbound]) if (grant.pinId === id) grant.revoked = true;
    }
    data.pins = data.pins.filter(p => p.id !== id).concat(pin);
    return pin;
  }, hostAssertCurrent);
}
export async function getServicePeerPin(userId: string, pinId: string): Promise<ServicePeerPin | null> {
  try {
    const owner = capture(userId);
    const pin = (await read(userId)).pins.find(p => p.id === pinId && p.ownerAccountId === owner.accountId);
    if (!pin || await serviceContactGeneration(userId, pin.accountId) !== pin.contactGeneration) return null;
    owner.assert(); return pin;
  } catch { return null; }
}
export async function listServicePeerPins(userId: string): Promise<ServicePeerPin[]> {
  const data = await read(userId);
  const pins = await Promise.all(data.pins.map(p => getServicePeerPin(userId, p.id)));
  return pins.filter((p): p is ServicePeerPin => !!p);
}
function secretContext(userId: string, accountId: string, botId: string) {
  return { namespace: 'p3394-service-bot', ownerId: userId, recordId: serviceDigest([accountId, botId]) };
}
async function keyIn(userId: string, data: ServiceFile, accountId: string, botId: string): Promise<LocalKey> {
  if (!isValidP3394AgentId(botId)) throw new Error('service_invalid_bot');
  const { getAgentForUser } = await import('../agents');
  if (!(await getAgentForUser(userId, botId))) throw new Error('service_bot_unavailable');
  let key = data.keys.find(k => k.accountId === accountId && k.botId === botId);
  if (!key) {
    const pair = crypto.generateKeyPairSync('ed25519');
    key = { accountId, botId, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      privateKeyEnc: encryptLocalSecret(secretContext(userId, accountId, botId), pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()) };
    data.keys.push(key);
  }
  return key;
}
/** Only explicit owner flows provision keys. Challenge handlers read existing keys. */
export async function provisionServiceBot(userId: string, botId: string): Promise<{ accountId: string; botId: string; publicKey: string }> {
  return mutate(userId, async (data, owner) => {
    const key = await keyIn(userId, data, owner.accountId, botId);
    return { accountId: key.accountId, botId, publicKey: key.publicKey };
  });
}
export async function localServiceSigningKey(userId: string, botId: string): Promise<{ accountId: string; botId: string; privateKey: string; publicKey: string } | null> {
  const owner = capture(userId);
  const key = (await read(userId)).keys.find(k => k.accountId === owner.accountId && k.botId === botId);
  if (!key) return null;
  const { getAgentForUser } = await import('../agents');
  if (!(await getAgentForUser(userId, botId))) return null;
  owner.assert();
  return { accountId: key.accountId, botId, publicKey: key.publicKey, privateKey: decryptLocalSecret(secretContext(userId, key.accountId, botId), key.privateKeyEnc) };
}
export async function approveServiceGrant(userId: string, input: {
  pinId: string; targetBotId: string; capability: string; expiresAt: string; confirmation: 'owner-confirmed';
}, hostAssertCurrent?: () => void, execution?: ServiceExecutionBinding): Promise<ServiceGrantReceipt> {
  if (input.confirmation !== 'owner-confirmed') throw new Error('service_owner_confirmation_required');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(input.capability) || !Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= Date.now()) throw new Error('service_invalid_grant');
  return mutate(userId, async (data, owner) => {
    const pin = await getServicePeerPin(userId, input.pinId);
    if (!pin) throw new Error('service_pin_unavailable');
    if (execution && execution.pinSnapshot !== serviceDigest(pin)) throw new Error('service_execution_preview_changed');
    const key = await keyIn(userId, data, owner.accountId, input.targetBotId);
    const grant: ServiceGrant & { scopeDigest?: string } = { id: crypto.randomUUID(), issuerAccountId: owner.accountId, targetBotId: input.targetBotId,
      callerAccountId: pin.accountId, callerBotId: pin.botId, callerKeyFingerprint: serviceKeyFingerprint(pin.publicKey), capability: input.capability, expiresAt: input.expiresAt, ...(execution ? { scopeDigest: execution.scopeDigest } : {}) };
    if (execution && (!hostAssertCurrent || !validExecution(execution) || execution.targetBotId !== grant.targetBotId || execution.capability !== grant.capability
      || serviceExecutionScopeDigest(owner.accountId, grant.expiresAt, execution) !== execution.scopeDigest)) throw new Error('service_execution_grant_invalid');
    const privateKey = decryptLocalSecret(secretContext(userId, key.accountId, key.botId), key.privateKeyEnc);
    const receipt = { grant, signature: signServiceValue('p3394-service-grant-v1', grant, privateKey) };
    if (!validServiceReceipt(receipt)) throw new Error('service_invalid_grant');
    data.inbound.push({ pinId: pin.id, receipt, revoked: false, ...(execution ? { execution: JSON.parse(JSON.stringify(execution)) as ServiceExecutionBinding } : {}) });
    return receipt;
  }, hostAssertCurrent);
}
export async function revokeServiceGrant(userId: string, grantId: string): Promise<void> {
  await mutate(userId, async (data, owner) => {
    for (const entry of data.inbound) if (entry.receipt.grant.id === grantId && entry.receipt.grant.issuerAccountId === owner.accountId) entry.revoked = true;
  });
}
export async function isServiceGranted(userId: string, pinId: string, targetBotId: string, capability: string): Promise<boolean> {
  try {
    const owner = capture(userId);
    const pin = await getServicePeerPin(userId, pinId);
    if (!pin) return false;
    const result = (await read(userId)).inbound.some(entry => {
      const g = entry.receipt.grant;
      return !entry.revoked && entry.pinId === pinId && g.issuerAccountId === owner.accountId && g.targetBotId === targetBotId
        && g.callerAccountId === pin.accountId && g.callerBotId === pin.botId && g.callerKeyFingerprint === serviceKeyFingerprint(pin.publicKey)
        && g.capability === capability && Date.parse(g.expiresAt) > Date.now();
    });
    owner.assert(); return result;
  } catch { return false; }
}
/** Caller imports the receiving owner's signed receipt. Never creates an inbound grant. */
export async function importServiceGrantReceipt(userId: string, pinId: string, receipt: ServiceGrantReceipt, hostAssertCurrent?: () => void): Promise<void> {
  await mutate(userId, async (data, owner) => {
    if (!validServiceReceipt(receipt)) throw new Error('service_grant_receipt_invalid');
    const g = receipt.grant;
    const existing = data.outbound.find(entry => entry.receipt.grant.id === g?.id);
    // Retain original records as monotonic local tombstones. Re-import cannot
    // clear invalidation, rebind the id to another pin, or replace its contents.
    if (existing?.revoked) throw new Error('service_grant_revoked');
    const pin = await getServicePeerPin(userId, pinId);
    if (!pin || !g || g.issuerAccountId !== pin.accountId || g.targetBotId !== pin.botId || g.callerAccountId !== owner.accountId
      || Date.parse(g.expiresAt) <= Date.now()
      || !verifyServiceValue('p3394-service-grant-v1', g, receipt.signature, pin.publicKey)) throw new Error('service_grant_receipt_invalid');
    const key = data.keys.find(k => k.accountId === owner.accountId && k.botId === g.callerBotId);
    if (!key || serviceKeyFingerprint(key.publicKey) !== g.callerKeyFingerprint) throw new Error('service_caller_key_mismatch');
    if (existing && (existing.pinId !== pinId || serviceDigest(existing.receipt) !== serviceDigest(receipt))) throw new Error('service_grant_receipt_conflict');
    if (!existing) data.outbound.push({ pinId, receipt, revoked: false });
  }, hostAssertCurrent);
}
export async function hasOutboundServiceGrant(userId: string, pinId: string, callerBotId: string, capability: string): Promise<boolean> {
  try {
    const owner = capture(userId);
    const pin = await getServicePeerPin(userId, pinId);
    const key = await localServiceSigningKey(userId, callerBotId);
    if (!pin || !key) return false;
    const yes = (await read(userId)).outbound.some(e => {
      const g = e.receipt.grant;
      return !e.revoked && e.pinId === pinId && g.callerAccountId === owner.accountId && g.callerBotId === callerBotId
        && g.callerKeyFingerprint === serviceKeyFingerprint(key.publicKey) && g.issuerAccountId === pin.accountId && g.targetBotId === pin.botId
        && g.capability === capability && Date.parse(g.expiresAt) > Date.now()
        && verifyServiceValue('p3394-service-grant-v1', g, e.receipt.signature, pin.publicKey);
    });
    owner.assert(); return yes;
  } catch { return false; }
}

/** Native consumers still revalidate BOT/root; this only resolves the exact
 * live receiver-owned record. Missing local execution authority never upgrades. */
export async function readServiceExecutionGrantRecord(userId: string, ref: ServiceExecutionGrantReference, hostAssertCurrent: () => void): Promise<ServiceExecutionGrantView | null> {
  hostAssertCurrent(); const owner = capture(userId);
  const data = await read(userId); hostAssertCurrent(); owner.assert();
  const entry = data.inbound.find(e => e.pinId === ref.pinId && e.receipt.grant.id === ref.grantId);
  if (!entry || entry.revoked || !entry.execution || entry.execution.scopeDigest !== ref.scopeDigest || Date.parse(entry.receipt.grant.expiresAt) <= Date.now()) return null;
  const pin = await getServicePeerPin(userId, ref.pinId); hostAssertCurrent(); owner.assert();
  const g = entry.receipt.grant;
  const key = data.keys.find(k => k.accountId === owner.accountId && k.botId === g.targetBotId);
  if (!pin || !key || g.issuerAccountId !== owner.accountId || g.callerAccountId !== pin.accountId || g.callerBotId !== pin.botId
    || g.callerKeyFingerprint !== serviceKeyFingerprint(pin.publicKey) || !verifyServiceValue('p3394-service-grant-v1', g, entry.receipt.signature, key.publicKey)) return null;
  return { pin, receipt: entry.receipt as ServiceExecutionGrantReceipt, execution: entry.execution };
}
export async function listServiceOwnerContacts(userId: string): Promise<Array<{ accountId: string; name: string }>> {
  const owner = capture(userId); const file = await readJson<{ contacts?: Array<{ userId?: string; name?: string }> }>(userContactsFile(userId), { strict: true });
  const rows: Array<{ accountId: string; name: string }> = [];
  for (const contact of file.contacts ?? []) {
    if (!safeId(contact.userId)) continue;
    try { await serviceContactGeneration(userId, contact.userId!); rows.push({ accountId: contact.userId!, name: contact.name || contact.userId! }); }
    catch (error) { if ((error as Error).message === 'service_contact_deleted' || (error as Error).message === 'service_contact_required') continue; throw error; }
  }
  owner.assert(); return rows;
}

/** Exact sender selection. A capability boolean is never a workspace selector. */
export async function readOutboundServiceExecutionGrant(userId: string, ref: ServiceExecutionGrantReference, callerBotId: string, capability: string, hostAssertCurrent: () => void): Promise<ServiceExecutionGrantReceipt | null> {
  if (typeof hostAssertCurrent !== 'function') throw new Error('service_host_guard_required');
  hostAssertCurrent(); const owner = capture(userId);
  return fileEditLock(serviceAuthorizationFile(userId)).runExclusive(async () => {
    hostAssertCurrent(); owner.assert(); const data = await read(userId);
    const entry = data.outbound.find(e => e.pinId === ref.pinId && e.receipt.grant.id === ref.grantId);
    const g = entry?.receipt.grant as ServiceExecutionGrantReceipt['grant'] | undefined;
    if (!entry || entry.revoked || !g || !/^[a-f0-9]{64}$/.test(ref.scopeDigest) || g.scopeDigest !== ref.scopeDigest
      || g.callerBotId !== callerBotId || g.callerAccountId !== owner.accountId || g.capability !== capability || Date.parse(g.expiresAt) <= Date.now()) return null;
    const pin = await getServicePeerPin(userId, ref.pinId); hostAssertCurrent(); owner.assert();
    const key = data.keys.find(k => k.accountId === owner.accountId && k.botId === callerBotId);
    if (!pin || !key || g.issuerAccountId !== pin.accountId || g.targetBotId !== pin.botId || serviceKeyFingerprint(key.publicKey) !== g.callerKeyFingerprint
      || !verifyServiceValue('p3394-service-grant-v1', g, entry.receipt.signature, pin.publicKey)) return null;
    hostAssertCurrent(); owner.assert(); return JSON.parse(JSON.stringify(entry.receipt)) as ServiceExecutionGrantReceipt;
  });
}
export async function listOutboundServiceExecutionGrantReferences(userId: string, callerBotId: string, capability: string, hostAssertCurrent: () => void): Promise<ServiceExecutionGrantReference[]> {
  hostAssertCurrent(); const data = await read(userId); const refs: ServiceExecutionGrantReference[] = [];
  for (const entry of data.outbound) {
    const g = entry.receipt.grant as ServiceExecutionGrantReceipt['grant'];
    if (!g.scopeDigest) continue;
    const ref = { pinId: entry.pinId, grantId: g.id, scopeDigest: g.scopeDigest };
    if (await readOutboundServiceExecutionGrant(userId, ref, callerBotId, capability, hostAssertCurrent)) refs.push(ref);
  }
  hostAssertCurrent(); return refs;
}
