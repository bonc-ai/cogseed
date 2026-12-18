/**
 * Launch-confirmation gate for external CLI agents.
 *
 * User story: on first install CogSeed has no API-key model configured, so a
 * first message auto-routes to a local CLI agent (claude / codex / opencode /
 * …) via the CLI fallback path — or the user @-mentions an external agent.
 * Either way the FIRST time a conversation hands a message to an EXTERNAL CLI
 * agent, the user must explicitly confirm that handoff; a silent spawn would
 * send the user's message (and, from then on, filesystem / tool access) to a
 * third-party program without consent.
 *
 * The confirmation is per-CONVERSATION first use: each conversation (cid)
 * asks once per (agent, cli) the first time that external agent would be
 * launched in it. Product decision (2026-08-19): a NEW conversation must
 * always re-confirm — consent is scoped to the conversation the user is
 * actively working in, not remembered globally across conversations. Within
 * one conversation, an "allow" verdict covers later turns so the user is
 * not re-prompted every message.
 *
 * Flow:
 *   1. If this conversation already allowed this (agent, cli), grant
 *      silently (store survives restarts mid-conversation).
 *   2. Otherwise a `local-agents:launch-confirm` push event asks the
 *      renderer to show the allow / deny dialog; the renderer answers
 *      through the `local-agents.launch_confirm_response` IPC.
 *   3. No answer within the timeout (user away / window closed) → DENY.
 *      The turn is refused and the message is not sent to the CLI.
 *
 * Store: `<uid>/local/config/launch-permissions.json` — machine-private.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { permissionQueue } from './permission_queue';

import { userLocalConfigDir } from '../../paths';
import { createLogger } from '../../logger';
import { maskId } from '../../util/log-redact';

const log = createLogger('local-agents:launch-confirm');


interface StoreFile {
  version: 1;
  /** sessions[cid][agentKey] === 'allow' — per-conversation allow verdicts.
   *  agentKey = `${agentId}:${cli}`. Scoped to a single conversation so a
   *  new conversation always re-confirms; persists restarts mid-conversation.
   *  Denies are never remembered (a deny should not permanently brick an
   *  agent without a UI to undo it). */
  sessions: Record<string, Record<string, 'allow'>>;
}

function storeFile(uid: string): string {
  return path.join(userLocalConfigDir(uid), 'launch-permissions.json');
}

function readStore(uid: string): StoreFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(storeFile(uid), 'utf8'));
    const sessions = parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object'
      ? parsed.sessions
      : {};
    return { version: 1, sessions };
  } catch { /* missing / corrupt → empty */ }
  return { version: 1, sessions: {} };
}

function writeStore(uid: string, store: StoreFile): void {
  const p = storeFile(uid);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

function agentKey(agentId: string, cli: string): string {
  return `${agentId}:${cli}`;
}

/** Allow verdicts are scoped to a conversation (cid): a NEW conversation
 *  always re-confirms the first launch of an external agent. */
export function hasSessionAllow(uid: string, cid: string, agentId: string, cli: string): boolean {
  return readStore(uid).sessions[cid]?.[agentKey(agentId, cli)] === 'allow';
}

export function recordSessionAllow(uid: string, cid: string, agentId: string, cli: string): void {
  const store = readStore(uid);
  const session = store.sessions[cid] || {};
  session[agentKey(agentId, cli)] = 'allow';
  store.sessions[cid] = session;
  writeStore(uid, store);
  log.info('launch allow recorded', { cid: maskId(cid), agent_id: maskId(agentId), cli });
}

// ── Pending requests ─────────────────────────────────────────────────────

export interface LaunchConfirmRequestInfo {
  request_id: string;
  expires_at: string;
  agent_id: string;
  agent_name: string;
  cli: string;
  cid: string;
}

// The legacy wire flag 'always' cannot widen launch consent beyond this conversation.
const queue = permissionQueue<LaunchConfirmRequestInfo>('local-agents:launch-confirm', (uid, info) => {
  recordSessionAllow(uid, info.cid, info.agent_id, info.cli);
});
export const { respond, cancelForCid, _setBroadcastForTest } = queue;

export async function requestLaunchConfirm(opts: {
  uid: string; cid: string; agentId: string; agentName: string; cli: string; signal?: AbortSignal;
}): Promise<boolean> {
  return queue.ask(opts.uid, {
    agent_id: opts.agentId, agent_name: opts.agentName, cli: opts.cli, cid: opts.cid,
  }, () => hasSessionAllow(opts.uid, opts.cid, opts.agentId, opts.cli), opts.signal);
}
