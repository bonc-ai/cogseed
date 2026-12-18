/** Owner-confirmed native service execution authority. Public DTOs contain no
 * callbacks; the optional host lease stays in main. Preview is read-only and
 * retains its ORIGINAL account-generation fence across owner interactions. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { agentDefinitionFile, userMarketplaceAgentDir, userComponentEnabledFile, userAgentRuntimeConfigFile, userContactDeletionFencesFile, userContactsFile } from '../../paths';
import { safeId } from '../../storage';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { currentHubIdentity, isHubIdentityCurrent } from '../hub_account/transport';
import { getAgentRuntimeSpecForUser } from '../agents';
import { isAgentEnabled } from '../component_enabled';
import { approveServiceGrant, getServicePeerPin, readServiceExecutionGrantRecord, serviceAuthorizationFile,
  serviceExecutionScopeDigest, SERVICE_EXECUTION_CAPABILITY, SERVICE_EXECUTION_TOOL_POLICY,
  type ServiceExecutionBinding, type ServiceExecutionGrantReference, type ServiceExecutionGrantView } from '../contacts/service-authorizations';
import { serviceDigest } from './service-identity';
export { SERVICE_EXECUTION_CAPABILITY, SERVICE_EXECUTION_TOOL_POLICY };
export type { ServiceExecutionBinding, ServiceExecutionGrantReceipt, ServiceExecutionGrantReference, ServiceExecutionGrantView } from '../contacts/service-authorizations';
export interface ServiceExecutionSelection { pinId: string; targetBotId: string; capability: typeof SERVICE_EXECUTION_CAPABILITY; workspace: string; expiresAt: string }
export interface ServiceExecutionPreview extends ServiceExecutionSelection { workspaceRoot: string; scopeDigest: string; snapshot: string; targetName: string; callerAccountId: string; callerBotId: string }
export function captureServiceOwnerGuard(userId: string, hostGuard: () => void): () => void {
  if (typeof hostGuard !== 'function') throw new Error('service_host_guard_required');
  hostGuard(); const native = captureSessionAccountGuard(userId); const scope = currentHubIdentity(userId);
  if (!scope) throw new Error('service_account_required');
  return () => { hostGuard(); native(); if (!isHubIdentityCurrent(userId, scope)) throw new Error('service_account_changed'); };
}
function fileValue(file: string): string | null { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; } }
function coreStamp(uid: string) { return serviceDigest([fileValue(serviceAuthorizationFile(uid)), fileValue(userContactDeletionFencesFile(uid)), fileValue(userContactsFile(uid))]); }
function fenceStamp(uid: string) { return serviceDigest(fileValue(userContactDeletionFencesFile(uid))); }
function targetStamp(uid: string, bot: string) { return serviceDigest([agentDefinitionFile(uid, bot), userMarketplaceAgentDir(uid, bot)].map((file, index) => fileValue(index ? path.join(file, 'agent.json') : file)).concat([
  fileValue(path.join(userMarketplaceAgentDir(uid, bot), '_install.json')), fileValue(userComponentEnabledFile(uid)), fileValue(userAgentRuntimeConfigFile(uid)),
])); }
async function target(uid: string, bot: string, assert: () => void) {
  if (!safeId(bot)) throw new Error('service_target_unavailable');
  const before = targetStamp(uid, bot); const agent = await getAgentRuntimeSpecForUser(uid, bot); assert();
  if (!agent || agent.agent_id !== bot || agent.enabled === false || !isAgentEnabled(uid, bot, agent.enabled)
    || agent.runtime && agent.runtime.kind !== 'in_process') throw new Error('service_target_unavailable');
  if (before !== targetStamp(uid, bot)) throw new Error('service_execution_preview_changed');
  return { name: agent.name || bot, snapshot: before };
}
async function workspace(raw: string) {
  const { validateReceptionWorkspaceGrant } = await import('../a2a/reception-service');
  const root = validateReceptionWorkspaceGrant(raw);
  if (!root) throw new Error('service_workspace_invalid');
  const stat = fs.statSync(root, { bigint: true });
  return { root, identity: { dev: String(stat.dev), ino: String(stat.ino) } };
}
async function resolve(uid: string, input: ServiceExecutionSelection, assert: () => void) {
  assert();
  if (input.capability !== SERVICE_EXECUTION_CAPABILITY) throw new Error('service_execution_capability_unsupported');
  if (typeof input.expiresAt !== 'string' || !input.expiresAt || input.expiresAt.length > 256 || input.expiresAt !== input.expiresAt.trim() || !Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= Date.now()) throw new Error('service_execution_grant_invalid');
  const pin = await getServicePeerPin(uid, input.pinId); assert();
  if (!pin) throw new Error('service_pin_unavailable');
  const native = await target(uid, input.targetBotId, assert); const root = await workspace(input.workspace); assert();
  const scope = { version: 1 as const, targetBotId: input.targetBotId, capability: SERVICE_EXECUTION_CAPABILITY,
    workspaceRoot: root.root, workspaceIdentity: root.identity, toolPolicy: SERVICE_EXECUTION_TOOL_POLICY,
    pinSnapshot: serviceDigest(pin), targetSnapshot: native.snapshot };
  const account = currentHubIdentity(uid)!;
  const execution: ServiceExecutionBinding = { ...scope, scopeDigest: serviceExecutionScopeDigest(account.accountId, input.expiresAt, scope) };
  const stamp = fenceStamp(uid);
  const assertFacts = () => {
    assert();
    if (Date.parse(input.expiresAt) <= Date.now()) throw new Error('service_execution_grant_invalid');
    if (stamp !== fenceStamp(uid) || native.snapshot !== targetStamp(uid, input.targetBotId)) throw new Error('service_execution_preview_changed');
    const stat = fs.statSync(root.root, { bigint: true });
    if (fs.realpathSync(root.root) !== root.root || !stat.isDirectory() || String(stat.dev) !== root.identity.dev || String(stat.ino) !== root.identity.ino) throw new Error('service_workspace_invalid');
  };
  assertFacts(); return { pin, execution, assertFacts, name: native.name };
}
const previews = new Map<string, { uid: string; input: string; digest: string; expires: number; assert: () => void }>();
export async function previewServiceExecutionGrant(uid: string, input: ServiceExecutionSelection, hostGuard: () => void): Promise<ServiceExecutionPreview> {
  const assert = captureServiceOwnerGuard(uid, hostGuard); const resolved = await resolve(uid, input, assert);
  for (const [key, entry] of previews) if (entry.expires <= Date.now()) previews.delete(key);
  if (previews.size >= 128) throw new Error('service_execution_preview_busy');
  const snapshot = crypto.randomBytes(24).toString('hex');
  previews.set(snapshot, { uid, input: serviceDigest(input), digest: resolved.execution.scopeDigest, expires: Math.min(Date.now() + 300_000, Date.parse(input.expiresAt)), assert });
  return { ...input, workspaceRoot: resolved.execution.workspaceRoot, scopeDigest: resolved.execution.scopeDigest, snapshot, targetName: resolved.name, callerAccountId: resolved.pin.accountId, callerBotId: resolved.pin.botId };
}
export async function confirmServiceExecutionGrant(uid: string, input: ServiceExecutionSelection & { expectedPreviewSnapshot: string; confirmation: 'owner-confirmed' }, hostGuard: () => void): Promise<ServiceExecutionGrantView> {
  const assert = captureServiceOwnerGuard(uid, hostGuard);
  if (input.confirmation !== 'owner-confirmed') throw new Error('service_owner_confirmation_required');
  const preview = previews.get(input.expectedPreviewSnapshot); previews.delete(input.expectedPreviewSnapshot);
  const { expectedPreviewSnapshot: _snapshot, confirmation: _confirmation, ...selection } = input;
  if (!preview || preview.uid !== uid || preview.expires <= Date.now() || preview.input !== serviceDigest(selection)) throw new Error('service_execution_preview_changed');
  preview.assert(); const resolved = await resolve(uid, selection, assert); preview.assert();
  if (resolved.execution.scopeDigest !== preview.digest) throw new Error('service_execution_preview_changed');
  const commit = () => { assert(); preview.assert(); resolved.assertFacts(); };
  const receipt = await approveServiceGrant(uid, { ...selection, confirmation: 'owner-confirmed' }, commit, resolved.execution); commit();
  return { pin: resolved.pin, receipt: receipt as ServiceExecutionGrantView['receipt'], execution: resolved.execution };
}
export async function captureServiceExecutionGrant(uid: string, ref: ServiceExecutionGrantReference, hostGuard: () => void): Promise<{ grant: ServiceExecutionGrantView; assertCurrent: () => void } | null> {
  const assert = captureServiceOwnerGuard(uid, hostGuard); const before = coreStamp(uid);
  const view = await readServiceExecutionGrantRecord(uid, ref, assert); assert();
  if (!view) return null;
  const resolved = await resolve(uid, { pinId: ref.pinId, targetBotId: view.execution.targetBotId, capability: view.execution.capability, workspace: view.execution.workspaceRoot, expiresAt: view.receipt.grant.expiresAt }, assert);
  if (before !== coreStamp(uid) || serviceDigest(view.execution) !== serviceDigest(resolved.execution)) return null;
  const viewDigest = serviceDigest(view);
  const assertCurrent = () => { assert(); resolved.assertFacts(); if (serviceDigest(view) !== viewDigest || coreStamp(uid) !== before || Date.parse(view.receipt.grant.expiresAt) <= Date.now()) throw new Error('service_execution_grant_changed'); };
  assertCurrent(); return { grant: view, assertCurrent };
}
export async function readServiceExecutionGrant(uid: string, ref: ServiceExecutionGrantReference, hostGuard: () => void): Promise<ServiceExecutionGrantView | null> {
  return (await captureServiceExecutionGrant(uid, ref, hostGuard))?.grant ?? null;
}
