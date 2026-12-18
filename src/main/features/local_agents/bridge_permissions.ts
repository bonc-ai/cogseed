/**
 * Permission gate for bridge connector calls (plan §D4 — LAUNCH BLOCKER:
 * the bridge must never forward side-effectful connector calls on
 * auto-allow).
 *
 * Every `connectors.call` arriving over the bridge socket is gated here:
 *   1. The per-agent "always allow" store grants silently when the user
 *      previously chose remember-for-this-connector.
 *   2. Otherwise a `bridge:permission` push event asks the renderer to
 *      show the allow-once / always-allow / deny dialog; the renderer
 *      answers through the `bridge.permission_response` IPC.
 *   3. No answer within the timeout (user away / window closed) → DENY.
 *      The CLI agent gets a structured error it can relay.
 *
 * Why all calls and not just "writes": classifying an arbitrary MCP tool
 * as read vs write from its name is a heuristic that fails open. One
 * confirmation per (agent, connector) with a remember option keeps the
 * friction to a single click without the misclassification risk.
 *
 * Store: `<uid>/local/config/bridge-permissions.json` — machine-private
 * (an "always allow" granted on this machine must not silently apply on
 * another device).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { permissionQueue } from './permission_queue';

import { userLocalConfigDir } from '../../paths';
import { createLogger } from '../../logger';
import { maskId } from '../../util/log-redact';

const log = createLogger('bridge-permissions');


interface StoreFile {
  version: 1;
  /** agents[agent_id].connectors[connector_id] === 'allow' — the only
   *  persisted verdict; denies are never remembered (a deny should not
   *  permanently brick the connector without a UI to undo it). */
  agents: Record<string, { connectors: Record<string, 'allow'> }>;
}

function storeFile(uid: string): string {
  return path.join(userLocalConfigDir(uid), 'bridge-permissions.json');
}

function readStore(uid: string): StoreFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(storeFile(uid), 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.agents && typeof parsed.agents === 'object') {
      return { version: 1, agents: parsed.agents };
    }
  } catch { /* missing / corrupt → empty */ }
  return { version: 1, agents: {} };
}

function writeStore(uid: string, store: StoreFile): void {
  const p = storeFile(uid);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

export function hasAlwaysAllow(uid: string, agentId: string, connectorId: string): boolean {
  return readStore(uid).agents[agentId]?.connectors?.[connectorId] === 'allow';
}

export function recordAlwaysAllow(uid: string, agentId: string, connectorId: string): void {
  const store = readStore(uid);
  const agent = store.agents[agentId] || { connectors: {} };
  agent.connectors[connectorId] = 'allow';
  store.agents[agentId] = agent;
  writeStore(uid, store);
  log.info('always-allow recorded', { agent_id: maskId(agentId), connector_id: maskId(connectorId) });
}

// ── Pending requests ─────────────────────────────────────────────────────

export interface PermissionRequestInfo {
  request_id: string;
  expires_at: string;
  agent_id: string;
  agent_name: string;
  connector_id: string;
  connector_name: string;
  tool_name: string;
  cid: string;
}

const queue = permissionQueue<PermissionRequestInfo>('bridge:permission', (uid, info, always) => {
  if (always) recordAlwaysAllow(uid, info.agent_id, info.connector_id);
});
export const { respond, cancelForCid, _setBroadcastForTest } = queue;

export async function requestPermission(opts: {
  uid: string; cid: string; agentId: string; agentName: string;
  connectorId: string; connectorName: string; toolName: string;
}): Promise<boolean> {
  return queue.ask(opts.uid, {
    agent_id: opts.agentId, agent_name: opts.agentName, cid: opts.cid,
    connector_id: opts.connectorId, connector_name: opts.connectorName, tool_name: opts.toolName,
  }, () => hasAlwaysAllow(opts.uid, opts.agentId, opts.connectorId));
}
