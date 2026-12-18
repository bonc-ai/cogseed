import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { p3394StateFile } from './runtime-paths';
import { P3394HttpChannel } from './http-channel';
import { publicServiceAgentId, type ServicePeerPin } from './service-identity';
import { currentHubIdentity, isHubIdentityCurrent } from '../hub_account/transport';

/**
 * 第二期 Dashboard：远端 P3394 节点的配置存储与连通性校验。
 * 配置存 per-variant 状态目录（与 p3394-peers.json 相邻）；token 只落
 * 机器私有文件，返回渲染层时打码。
 */

export interface P3394RemoteNode {
  id: string;
  label: string;
  endpoint: string;
  token: string;
  expected_identity?: string;
  enabled: boolean;
  created_at: string;
}

/** 渲染层视图：token 打码，永远不回明文。 */
export interface P3394RemoteNodeView {
  id: string;
  label: string;
  endpoint: string;
  tokenPreview: string;
  expected_identity?: string;
  enabled: boolean;
  created_at: string;
}

interface RemoteNodesFile {
  schema_version: 1;
  nodes: Record<string, P3394RemoteNode>;
}

function stateFilePath(): string {
  return p3394StateFile('p3394-remote-nodes.json');
}

function readFile(): RemoteNodesFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFilePath(), 'utf8')) as Partial<RemoteNodesFile>;
    if (parsed && parsed.schema_version === 1 && parsed.nodes && typeof parsed.nodes === 'object') {
      return parsed as RemoteNodesFile;
    }
  } catch { /* missing / malformed → fresh */ }
  return { schema_version: 1, nodes: {} };
}

function writeFile(data: RemoteNodesFile): void {
  const file = stateFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function normalizeEndpoint(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let raw = input.trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  try {
    const url = new URL(raw);
    if (!url.hostname) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function toView(node: P3394RemoteNode): P3394RemoteNodeView {
  return {
    id: node.id,
    label: node.label,
    endpoint: node.endpoint,
    tokenPreview: node.token ? `${node.token.slice(0, 4)}…${node.token.slice(-2)}` : '',
    ...(node.expected_identity ? { expected_identity: node.expected_identity } : {}),
    enabled: node.enabled,
    created_at: node.created_at,
  };
}

/** Only explicit, usable configurations opt in to listening. No probe. */
export function hasEnabledRemoteNode(disabledPeers: ReadonlySet<string>): boolean {
  return Object.values(readFile().nodes).some(node => node?.enabled === true
    && (!node.expected_identity || !disabledPeers.has(node.expected_identity))
    && !!normalizeEndpoint(node.endpoint) && typeof node.token === 'string' && !!node.token.trim());
}

export function listRemoteNodes(): { ok: true; nodes: P3394RemoteNodeView[] } {
  const data = readFile();
  return { ok: true, nodes: Object.values(data.nodes).map(toView) };
}

/** Native routing proof only, not a BOT grant or identity proof. The pin must
 * already come from service admission. Never export this token-bearing result
 * through IPC; Renderer continues to receive only P3394RemoteNodeView. */
export function captureServiceRemoteConnection(userId: string, pin: ServicePeerPin, assertHostCurrent: () => void): {
  nodeId: string; bearerToken: string; assertCurrent(): void;
} {
  if (typeof assertHostCurrent !== 'function') throw new Error('service_host_guard_required');
  assertHostCurrent();
  const scope = currentHubIdentity(userId);
  if (!scope || pin.ownerAccountId !== scope.accountId) throw new Error('service_connection_account_changed');
  const matches = Object.values(readFile().nodes).filter(node => node.enabled === true && node.endpoint === pin.endpoint
    && node.expected_identity === pin.applicationId && typeof node.token === 'string' && node.token.length > 0);
  if (matches.length !== 1) throw new Error('service_connection_unavailable');
  const selected = structuredClone(matches[0]);
  const assertCurrent = () => {
    assertHostCurrent();
    if (!isHubIdentityCurrent(userId, scope)) throw new Error('service_connection_account_changed');
    if (!isDeepStrictEqual(readFile().nodes[selected.id], selected)) throw new Error('service_connection_changed');
  };
  assertCurrent();
  return { nodeId: selected.id, bearerToken: selected.token, assertCurrent };
}

export function addRemoteNode(input: {
  label?: unknown;
  endpoint?: unknown;
  token?: unknown;
  expected_identity?: unknown;
}): { ok: true; node: P3394RemoteNodeView } | { ok: false; error: { reason: string; message: string } } {
  const endpoint = normalizeEndpoint(input.endpoint);
  if (!endpoint) {
    return { ok: false, error: { reason: 'invalid_endpoint', message: '远端节点地址无效（需要 http(s)://host:port）' } };
  }
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  if (!token) {
    return { ok: false, error: { reason: 'invalid_token', message: '访问令牌不能为空' } };
  }
  const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 80) : endpoint;
  const expectedIdentity = typeof input.expected_identity === 'string' && input.expected_identity.trim()
    ? input.expected_identity.trim()
    : undefined;
  const data = readFile();
  const duplicate = Object.values(data.nodes).find((node) => node.endpoint === endpoint);
  if (duplicate) {
    return { ok: false, error: { reason: 'duplicate_endpoint', message: `该端点已配置为「${duplicate.label}」` } };
  }
  // A moved connection keeps its id for existing grants. Re-registering
  // the former address must not overwrite that connection or inherit its id.
  const baseId = `remote_${crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 12)}`;
  let id = baseId;
  for (let n = 2; Object.hasOwn(data.nodes, id); n++) id = baseId + '_' + n;
  const node: P3394RemoteNode = {
    id,
    label,
    endpoint,
    token,
    ...(expectedIdentity ? { expected_identity: expectedIdentity } : {}),
    enabled: true,
    created_at: new Date().toISOString(),
  };
  data.nodes[id] = node;
  writeFile(data);
  return { ok: true, node: toView(node) };
}

export function removeRemoteNode(id: unknown): { ok: boolean; expected_identity?: string; error?: { reason: string; message: string } } {
  if (typeof id !== 'string' || !id) return { ok: false, error: { reason: 'invalid_id', message: '节点 id 无效' } };
  const data = readFile();
  const node = data.nodes[id];
  if (!node) return { ok: false, error: { reason: 'not_found', message: '节点不存在' } };
  delete data.nodes[id];
  writeFile(data);
  // 把被删节点的期望身份带回给调用方（IPC 层据此撤销花名册注册）。
  return { ok: true, expected_identity: node.expected_identity };
}

/** 编辑远端节点：label/期望身份/endpoint/token 任意子集；
 * 未传 token 保留原值；endpoint 变更做去重校验。 */
export function updateRemoteNode(id: unknown, input: {
  label?: unknown;
  endpoint?: unknown;
  token?: unknown;
  expected_identity?: unknown;
  enabled?: unknown;
}): { ok: true; node: P3394RemoteNodeView } | { ok: false; error: { reason: string; message: string } } {
  if (typeof id !== 'string' || !id) return { ok: false, error: { reason: 'invalid_id', message: '节点 id 无效' } };
  const data = readFile();
  const node = data.nodes[id];
  if (!node) return { ok: false, error: { reason: 'not_found', message: '节点不存在' } };
  const nextEndpoint = input.endpoint === undefined ? node.endpoint : normalizeEndpoint(input.endpoint);
  if (input.endpoint !== undefined && !nextEndpoint) {
    return { ok: false, error: { reason: 'invalid_endpoint', message: '远端节点地址无效（需要 http(s)://host:port）' } };
  }
  if (nextEndpoint && nextEndpoint !== node.endpoint) {
    const duplicate = Object.values(data.nodes).find((n) => n.id !== id && n.endpoint === nextEndpoint);
    if (duplicate) {
      return { ok: false, error: { reason: 'duplicate_endpoint', message: `该端点已配置为「${duplicate.label}」` } };
    }
    // Credentials belong to the old origin. Never carry them to a new host.
    if (typeof input.token !== 'string' || !input.token.trim()) {
      return { ok: false, error: { reason: 'invalid_token', message: '更换地址时请重新填写访问令牌' } };
    }
  }
  const nextToken = typeof input.token === 'string' && input.token.trim() ? input.token.trim() : node.token;
  const nextLabel = input.label === undefined
    ? node.label
    : (typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 80) : node.label);
  const nextIdentity = input.expected_identity === undefined
    ? node.expected_identity
    : (typeof input.expected_identity === 'string' && input.expected_identity.trim() ? input.expected_identity.trim() : undefined);
  const updated: P3394RemoteNode = {
    ...node,
    label: nextLabel,
    endpoint: nextEndpoint || node.endpoint,
    token: nextToken,
    ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
    ...(nextIdentity ? { expected_identity: nextIdentity } : {}),
  };
  data.nodes[id] = updated;
  writeFile(data);
  return { ok: true, node: toView(updated) };
}

export type RemoteNodeTestResult =
  | { ok: true; peer_agent_id: string }
  | { ok: false; error: { reason: string; message: string } };

/** 按存储 id 测试（渲染层只有打码 token，明文从磁盘取）。 */
export async function testRemoteNodeById(id: unknown): Promise<RemoteNodeTestResult> {
  if (typeof id !== 'string' || !id) {
    return { ok: false, error: { reason: 'invalid_id', message: '节点 id 无效' } };
  }
  const node = readFile().nodes[id];
  if (!node) return { ok: false, error: { reason: 'not_found', message: '节点不存在' } };
  return testRemoteNode({
    endpoint: node.endpoint,
    token: node.token,
    expected_identity: node.expected_identity,
  });
}

/** 连通性校验：地址不通 / 令牌不对 / 身份不符 各有独立错误码。 */
export async function testRemoteNode(input: {
  endpoint?: unknown;
  token?: unknown;
  expected_identity?: unknown;
}): Promise<RemoteNodeTestResult> {
  const endpoint = normalizeEndpoint(input.endpoint);
  if (!endpoint) return { ok: false, error: { reason: 'invalid_endpoint', message: '远端节点地址无效' } };
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  const expectedIdentity = typeof input.expected_identity === 'string' && input.expected_identity.trim()
    ? input.expected_identity.trim()
    : undefined;
  const channel = new P3394HttpChannel('remote-probe', {
    dial: {
      endpoints: [endpoint],
      bearerToken: token,
      ...(expectedIdentity ? { expected_identity: expectedIdentity } : {}),
    },
    timeoutMs: 8_000,
  });
  try {
    const result = await channel.negotiate();
    if (result.ok === true) return { ok: true, peer_agent_id: result.peer_agent_id };
    const failure = result as Extract<typeof result, { ok: false }>;
    // negotiate 统一返回 negotiation_failed，差异在 message 前缀：
    // p3394_identity_mismatch（身份不符）/ p3394_manifest_http_401（令牌）/ 其他（连接）。
    const message = failure.error.message;
    if (message.includes('identity_mismatch') || message.includes('identity_changed')) {
      return { ok: false, error: { reason: 'identity_mismatch', message: `对端身份与期望不符（期望 ${expectedIdentity || '—'}）` } };
    }
    if (message.includes('_http_401') || message.includes('_http_403')) {
      return { ok: false, error: { reason: 'auth', message: '令牌无效或对端拒绝访问' } };
    }
    return { ok: false, error: { reason: 'unreachable', message: `无法连接对端节点：${message}` } };
  } finally {
    await channel.close().catch(() => {});
  }
}

/** Opt-in service pairing extension of the existing remote-node entry. The
 * normal connectivity probe/add/update APIs remain connection-only. The host
 * must independently confirm account + BOT + key fingerprint before calling;
 * adding a remote node or choosing expected_identity never calls this. */
export async function bindRemoteNodeServiceIdentity(userId: string, id: string, input: {
  peerAccountId: string; peerBotId: string; applicationId: string; publicKey: string;
  confirmation: 'owner-confirmed';
}, hostAssertCurrent?: () => void) {
  hostAssertCurrent?.();
  const node = readFile().nodes[id];
  if (!node?.enabled) throw new Error('service_remote_node_unavailable');
  if (node.expected_identity && node.expected_identity !== input.applicationId) throw new Error('service_application_identity_mismatch');
  const { confirmServicePeer } = await import('../contacts/service-authorizations');
  hostAssertCurrent?.();
  const pin = await confirmServicePeer(userId, { ...input, endpoint: node.endpoint }, hostAssertCurrent);
  hostAssertCurrent?.();
  return { pin, nodeId: node.id, publicAgentId: publicServiceAgentId(pin) };
}

/** Register a confirmed pin into the existing routing registry. This is a hint,
 * not proof or permission. It never copies aliases/identity from a hello. */
export async function registerServiceRemoteNode(userId: string, id: string, pinId: string, registry: import('./registry').P3394PeerRegistry, hostAssertCurrent?: () => void) {
  hostAssertCurrent?.();
  const node = readFile().nodes[id];
  const { getServicePeerPin } = await import('../contacts/service-authorizations');
  const pin = await getServicePeerPin(userId, pinId);
  hostAssertCurrent?.();
  if (!node?.enabled || !pin || pin.endpoint !== node.endpoint || node.expected_identity && node.expected_identity !== pin.applicationId) throw new Error('service_remote_pin_mismatch');
  const { buildP3394BridgeManifest } = await import('./manifest');
  hostAssertCurrent?.();
  const publicAgentId = publicServiceAgentId(pin);
  const result = buildP3394BridgeManifest({ agent_id: publicAgentId, name: node.label, description_zh: '', description_en: '', workflow: '', category: 'general' } as never);
  if (!result.ok) throw new Error('service_manifest_invalid');
  const previous = registry.list().find(peer => peer.identity.agent_id === publicAgentId);
  if (previous && previous.service_pin_id !== pin.id) throw new Error('service_registry_identity_conflict');
  if (previous?.disabled) throw new Error('service_peer_disabled');
  hostAssertCurrent?.();
  return registry.register({ identity: result.manifest.identity, manifest: result.manifest, endpoints: [pin.endpoint], locality: 'external',
    expected_identity: pin.applicationId, dial_token: node.token, service_pin_id: pin.id, trust_policy: 'owner-pinned-service' });
}

/** Live verification is explicit. It never enrolls the returned identity and
 * does not grant capabilities. Tests use injected HTTP request doubles. */
export async function testServiceRemoteNodeById(userId: string, id: string, pinId: string): Promise<RemoteNodeTestResult> {
  const node = readFile().nodes[id];
  const { getServicePeerPin } = await import('../contacts/service-authorizations');
  const pin = await getServicePeerPin(userId, pinId);
  if (!node?.enabled || !pin || pin.endpoint !== node.endpoint || node.expected_identity && node.expected_identity !== pin.applicationId) {
    return { ok: false, error: { reason: 'service_pin_mismatch', message: 'Service identity pin is unavailable.' } };
  }
  const channel = new P3394HttpChannel('remote-service-probe', { dial: {
    endpoints: [node.endpoint], bearerToken: node.token, expected_identity: pin.applicationId, expected_service_identity: pin,
  } });
  try {
    const result = await channel.negotiate();
    return result.ok ? { ok: true, peer_agent_id: publicServiceAgentId(pin) } : { ok: false, error: { reason: 'service_identity_unverified', message: 'Service identity verification failed.' } };
  } finally { await channel.close(); }
}
