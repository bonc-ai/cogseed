/**
 * Read-only collaboration availability for the composer @ picker.
 *
 * Design: `2026-12-02-personal-bot-next-stage-design.md` §4.1 (P1-A).
 * Task book: `DS-01-collaboration-availability.md`; revision-02 closes the
 * Codex review S01–S08.
 *
 * Every fact comes from an owning, side-effect-free inspection seam:
 * - Agent catalog: `listAgentAvailabilitySpecsForUser` (no migration, no
 *   catalog persist, stable CLI identity selection, strict enable read).
 * - Space: `spaces.inspectSpaceScope` (same pure resolver, both dimensions).
 * - Creator admission: `agent-dispatch-policy.readAgentCreatorAdmission`
 *   (typed; the creator store inspection never replays its journal).
 * - External connection: cached CLI detection (never a cold-cache probe) plus
 *   the published bridge / outbound hub / peer registry / conversation
 *   binding capability. No service is started and no probe is run.
 *
 * `selectable` is an explanation, never an authorization: send/queue/resume
 * still run the original Main owners. A read gap is `unknown`, never ready.
 */
import { safeId } from '../storage';
import { descriptionLang, getCurrentLang } from '../i18n';
import { getConversation } from './chats';
import { agentPrioritySource, listAgentAvailabilitySpecsForUser } from './agents';
import { readAgentCreatorAdmission } from './agent-dispatch-policy';
import { isPersonalBotAgentDefinition } from './personal_bot';
import { supportsPersonalBotScopedCollaboration } from './personal_bot_collaboration';
import { canAssociateWorkspaceAgent } from './personal_bot_workspace';
import { inspectSpaceScope } from './spaces';

export type AssistantUnavailableReason =
  | 'disabled'
  | 'connection_unready'
  | 'permission_denied'
  | 'outside_space'
  | 'deleted'
  | 'unknown';

export type AssistantAvailabilityAction =
  | 'manage_agent'
  | 'manage_connection'
  | 'review_permission'
  | 'manage_space'
  | 'open_recycle'
  | 'retry';

export type AssistantConnectionState = 'not_required' | 'ready' | 'unready' | 'unknown';
export type AssistantPermissionState = 'not_required' | 'granted' | 'denied' | 'unknown';

export interface AssistantAvailabilityCapability {
  connection: AssistantConnectionState;
  permission: AssistantPermissionState;
}

export interface AssistantAvailability {
  agentId: string;
  name: string;
  /** The legacy picker uses the stable id when the spec lacks a name. */
  nameIsIdFallback?: true;
  description?: string;
  source?: ReturnType<typeof agentPrioritySource>;
  kind: 'native' | 'external';
  /** Explanation only. The original send/queue/resume owners re-admit. */
  selectable: boolean;
  workspaceAssociable?: boolean;
  reasons: AssistantUnavailableReason[];
  primaryReason?: AssistantUnavailableReason;
  /** Controlled navigation intent; the owning page re-validates the target. */
  action?: AssistantAvailabilityAction;
  capability: AssistantAvailabilityCapability;
}

export interface AssistantCollaborationAvailability {
  /** Fixed main assistant of the bound conversation, when it has one. */
  ownerAgentId?: string;
  /** Host-resolved space used for the scope check (null = no restriction). */
  spaceId?: string | null;
  candidates: AssistantAvailability[];
}

export interface AssistantAvailabilityContext {
  conversationId?: string;
  /** Only honored for a new draft without a conversation; a bound
   *  conversation's space always comes from host facts. */
  spaceId?: string;
  /** Validated personal-assistant identity of a prepared draft. A bound
   *  conversation ignores it (its owner is the persisted binding). */
  ownerAgentId?: string;
}

/** Reason precedence from the design: deleted -> disabled -> connection ->
 *  permission -> space. A read gap stays `unknown` and is never treated as
 *  available. */
const REASON_ORDER: readonly AssistantUnavailableReason[] = [
  'deleted', 'disabled', 'connection_unready', 'permission_denied', 'outside_space', 'unknown',
];

const ACTION_BY_REASON: Record<AssistantUnavailableReason, AssistantAvailabilityAction> = {
  deleted: 'open_recycle',
  disabled: 'manage_agent',
  connection_unready: 'manage_connection',
  permission_denied: 'review_permission',
  outside_space: 'manage_space',
  unknown: 'retry',
};

interface AgentRuntimeShape {
  kind?: unknown;
  cli?: unknown;
}

function runtimeOf(agent: { runtime?: unknown }): AgentRuntimeShape {
  const runtime = agent.runtime;
  return runtime && typeof runtime === 'object' ? runtime as AgentRuntimeShape : {};
}

function isExternalSpec(agent: { runtime?: unknown }): boolean {
  const kind = runtimeOf(agent).kind;
  return kind === 'cli' || kind === 'p3394-gateway';
}

function isGatewaySpec(agent: { runtime?: unknown }): boolean {
  return runtimeOf(agent).kind === 'p3394-gateway';
}

/** Mirrors the picker universe (commander/management-only excluded, native or
 *  any configured external runtime) but keeps disabled entries so a stopped
 *  Codex is explained. Configured self-built gateway node ids stay visible:
 *  the identity is the agent id, never the display name or a preset list. */
function isCollaborationCandidate(agent: { agent_id: string; interaction_mode?: unknown; runtime?: unknown }): boolean {
  if (!agent || !safeId(agent.agent_id) || agent.agent_id === 'commander') return false;
  if (agent.interaction_mode === 'management_only') return false;
  const runtime = runtimeOf(agent);
  if (!runtime.kind || runtime.kind === 'in_process') return true;
  return isExternalSpec(agent) && (typeof runtime.cli === 'string' && runtime.cli.trim().length > 0);
}

// ── External connection facts ────────────────────────────────────────────────

export interface AvailabilityConnectionFacts {
  /** A native assistant needs no connection; the fact is `not_required`. */
  external: boolean;
  /** `local-cli` needs a cached install fact; `gateway` routes through the
   *  published P3394 bridge and never requires a local CLI cache entry. */
  route: 'local-cli' | 'gateway';
  /** Cached CLI detection: installed, missing, or a cold/unreadable cache. */
  cli: 'installed' | 'missing' | 'unknown';
  /** Local P3394 bridge publication: absent, owned by this account, or another. */
  bridge: 'absent' | 'same_account' | 'other_account';
  /** `assertCurrentAccount` proof for the published bridge. */
  accountValid: boolean;
  /** Outbound hub the real gateway turn sends through. */
  hub: boolean;
  /** `conversation` when the bridge binds outbound sessions to this cid;
   *  `host-outbox` is the original owner's legal alternative route. */
  branch: 'conversation' | 'host-outbox';
  /** `bindSessionCid`: the conversation branch binds the outbound session. */
  conversationBinding: boolean;
  /** Host-outbox branch capability: `hub.findHostExecution` + `authorize`. */
  hostOutbox: boolean;
  /** Registered peer for the agent's node id. */
  peer: 'online' | 'offline' | 'absent';
}

/** Pure mapping from host connection facts to the composer capability. */
export function availabilityConnectionState(facts: AvailabilityConnectionFacts): AssistantConnectionState {
  if (!facts.external) return 'not_required';
  if (facts.route === 'local-cli' && facts.cli === 'missing') return 'unready';
  if (facts.route === 'local-cli' && facts.cli === 'unknown') return 'unknown';
  // The gateway turn needs a published bridge for this account, its outbound
  // hub and the conversation binding capability, regardless of route.
  if (facts.bridge === 'absent' || facts.peer === 'absent') return 'unknown';
  if (facts.bridge === 'other_account') return 'unready';
  if (!facts.accountValid) return 'unready';
  if (!facts.hub) return 'unready';
  // Original owner: the conversation branch binds the outbound session; the
  // host-outbox branch instead needs findHostExecution/authorize. Missing
  // bindSessionCid alone must not disable a complete host-outbox route.
  if (facts.branch === 'conversation' && !facts.conversationBinding) return 'unready';
  if (facts.branch === 'host-outbox' && !facts.hostOutbox) return 'unready';
  if (facts.peer === 'offline') return 'unknown';
  return 'ready';
}

/** Transport boundary used by the connection adapter. Production callers omit
 *  it and the adapter imports the P3394 owner; tests provide synthetic raw
 *  handle/peer/hub values here so the real owner/account/capability checks run
 *  without starting a service. */
export interface AvailabilityTransportFacts {
  getBridgeHandle: () => {
    ownerUserId?: string;
    assertCurrentAccount?: () => void;
    bindSessionCid?: unknown;
  } | null;
  getOutboundHub: () => unknown;
  listPeers: () => ReadonlyArray<{ agent_id: string; online: boolean; endpoints: readonly string[]; disabled: boolean }>;
}

export interface AssistantAvailabilityDeps {
  transport?: AvailabilityTransportFacts;
  /** Internal exact-target admission, never supplied by the renderer. */
  agentIds?: ReadonlySet<string>;
}

interface BridgeFacts {
  bridge: AvailabilityConnectionFacts['bridge'];
  accountValid: boolean;
  hub: boolean;
  conversationBinding: boolean;
  hostOutbox: boolean;
  peers: ReadonlyArray<{ agent_id: string; online: boolean; endpoints: readonly string[]; disabled: boolean }>;
}

async function readBridgeFacts(userId: string, deps?: AssistantAvailabilityDeps): Promise<BridgeFacts> {
  try {
    const transport = deps?.transport ?? await (async () => {
      const wiring = await import('./p3394_bridge/app-wiring');
      return {
        getBridgeHandle: () => wiring.getP3394BridgeHandle(),
        getOutboundHub: () => wiring.getP3394OutboundHub(),
        listPeers: () => wiring.listP3394Peers(),
      };
    })();
    const handle = transport.getBridgeHandle();
    if (!handle) return { bridge: 'absent', accountValid: false, hub: false, conversationBinding: false, hostOutbox: false, peers: [] };
    const bridge: BridgeFacts['bridge'] = handle.ownerUserId === userId ? 'same_account' : 'other_account';
    let accountValid = false;
    if (bridge === 'same_account' && typeof handle.assertCurrentAccount === 'function') {
      try { handle.assertCurrentAccount(); accountValid = true; } catch { accountValid = false; }
    }
    const hub = transport.getOutboundHub();
    const outbound = hub && typeof hub === 'object' ? hub as Record<string, unknown> : null;
    return {
      bridge,
      accountValid,
      hub: !!hub,
      conversationBinding: typeof handle.bindSessionCid === 'function',
      hostOutbox: !!outbound && typeof outbound.findHostExecution === 'function' && typeof outbound.authorize === 'function',
      peers: transport.listPeers(),
    };
  } catch {
    return { bridge: 'absent', accountValid: false, hub: false, conversationBinding: false, hostOutbox: false, peers: [] };
  }
}

/** Cached install facts only: never spawns a probe for an availability read. */
async function readCachedCliStates(): Promise<Map<string, 'installed' | 'missing'> | null> {
  try {
    const { readCachedDetection } = await import('./local_agents/registry');
    const entries = readCachedDetection();
    if (!entries) return null;
    const states = new Map<string, 'installed' | 'missing'>();
    for (const entry of entries) {
      if (!entry || typeof entry.type !== 'string') continue;
      states.set(entry.type, entry.available === true ? 'installed' : 'missing');
    }
    return states;
  } catch {
    return null;
  }
}

function cliFactFor(agent: { runtime?: unknown }, states: Map<string, 'installed' | 'missing'> | null): AvailabilityConnectionFacts['cli'] {
  if (!states) return 'unknown';
  const cli = runtimeOf(agent).cli;
  if (typeof cli !== 'string' || !cli.trim()) return 'unknown';
  return states.get(cli) === 'installed' ? 'installed' : states.get(cli) === 'missing' ? 'missing' : 'unknown';
}

async function nodeIdFor(agent: { runtime?: unknown }): Promise<string> {
  const cli = String(runtimeOf(agent).cli || '').trim();
  if (!cli) return '';
  try {
    const { p3394ExternalGatewayIdFor } = await import('./p3394_bridge/external-gateways');
    return p3394ExternalGatewayIdFor(cli) || cli;
  } catch {
    return cli;
  }
}

// ── Context ─────────────────────────────────────────────────────────────────

interface ResolvedAvailabilityContext {
  conversationId?: string;
  ownerAgentId?: string;
  spaceId: string | null;
  space: { state: 'none' } | { state: 'unverifiable' } | { state: 'global' }
    | { state: 'restricted'; agents: ReadonlySet<string>; skills: ReadonlySet<string> };
  /** Personal-bot conversations apply the space to every member, including
   *  external CLI instances (personal_bot_collaboration.assertMembers). */
  personalBot: boolean;
  scopedPersonalBot: boolean;
}

function readOptionalString(context: Record<string, unknown>, key: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(context, key)) return undefined;
  const value = context[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`invalid availability ${key}`);
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

async function resolveContext(
  userId: string,
  rawContext: AssistantAvailabilityContext | undefined,
  agents: Awaited<ReturnType<typeof listAgentAvailabilitySpecsForUser>>,
): Promise<ResolvedAvailabilityContext> {
  const context = (rawContext === undefined ? {} : rawContext) as Record<string, unknown>;
  if (!context || typeof context !== 'object' || Array.isArray(context)) throw new Error('invalid availability context');
  const conversationId = readOptionalString(context, 'conversationId');
  const requestedSpaceId = readOptionalString(context, 'spaceId');
  const requestedOwner = readOptionalString(context, 'ownerAgentId');

  if (conversationId) {
    if (!safeId(conversationId)) throw new Error('invalid conversation id');
    const conversation = await getConversation(userId, conversationId);
    if (!conversation || conversation.deleted_at) throw new Error('conversation unavailable');
    const ownerAgentId = typeof conversation.personal_bot_agent_id === 'string' && safeId(conversation.personal_bot_agent_id)
      ? conversation.personal_bot_agent_id : undefined;
    // A bound conversation's space is a host fact; a renderer-provided value
    // never replaces it (and never widens or narrows the real scope).
    const spaceId = typeof conversation.space_id === 'string' && safeId(conversation.space_id) ? conversation.space_id : null;
    const space = spaceId ? await inspectSpaceScope(userId, spaceId) : { state: 'none' as const };
    return { conversationId, ...(ownerAgentId ? { ownerAgentId } : {}), spaceId, space, personalBot: !!ownerAgentId,
      scopedPersonalBot: Boolean(ownerAgentId && (spaceId || conversation.project_id)) };
  }

  // Draft: an explicitly provided space must be verifiable. A missing/broken
  // record is an input error surfaced to the caller (the picker then shows a
  // read failure), never a silent widening to global.
  let spaceId: string | null = null;
  let space: ResolvedAvailabilityContext['space'] = { state: 'none' };
  if (requestedSpaceId) {
    if (!safeId(requestedSpaceId)) throw new Error('invalid space id');
    spaceId = requestedSpaceId;
    const inspected = await inspectSpaceScope(userId, requestedSpaceId);
    if (inspected.state === 'unverifiable') throw new Error('space unavailable');
    space = inspected;
  }
  // A prepared draft may name its personal assistant. The hint is advisory:
  // it only enables the personal-bot space rule for a configured personal
  // assistant of this account. A hint that is not such an agent leaves the
  // draft ordinary — the renderer cannot grant scope, and the real send still
  // re-resolves the owner and its space in the owning policy.
  let ownerAgentId: string | undefined;
  if (requestedOwner) {
    if (!safeId(requestedOwner)) throw new Error('invalid owner agent id');
    const record = agents.find((row) => row.agent.agent_id === requestedOwner);
    if (record && isPersonalBotAgentDefinition(record.agent)) ownerAgentId = requestedOwner;
  }
  return { ...(ownerAgentId ? { ownerAgentId } : {}), spaceId, space, personalBot: !!ownerAgentId,
    scopedPersonalBot: Boolean(ownerAgentId && spaceId) };
}

// ── Projection ──────────────────────────────────────────────────────────────

async function candidateFor(
  userId: string,
  record: Awaited<ReturnType<typeof listAgentAvailabilitySpecsForUser>>[number],
  context: ResolvedAvailabilityContext,
  cliStates: Map<string, 'installed' | 'missing'> | null,
  bridgeFacts: BridgeFacts | null,
): Promise<AssistantAvailability> {
  const { agent } = record;
  const external = isExternalSpec(agent);
  const gateway = isGatewaySpec(agent);
  const reasons = new Set<AssistantUnavailableReason>();
  const capability: AssistantAvailabilityCapability = {
    connection: external ? 'unknown' : 'not_required',
    permission: 'not_required',
  };

  if (record.enable_state === 'unverifiable') {
    // A present-but-unreadable enable file: the send path cannot verify it.
    reasons.add('unknown');
  } else if (agent.enabled === false || agent.hub_disabled === true) {
    reasons.add('disabled');
  }

  if (external) {
    const cli = gateway ? 'installed' : cliFactFor(agent, cliStates);
    let peer: AvailabilityConnectionFacts['peer'] = 'absent';
    if (bridgeFacts) {
      const nodeId = await nodeIdFor(agent);
      const match = bridgeFacts.peers.find(item => item.agent_id === nodeId);
      peer = !match || match.disabled ? 'absent' : match.online && match.endpoints.length > 0 ? 'online' : 'offline';
    }
    // Original owner condition: conversation binding is the route when the
    // conversation mode is on (default) OR the bridge exposes bindSessionCid.
    // Only an explicit env0 without the capability falls back to host-outbox.
    const conversationMode = String(process.env.COGSEED_P3394_CONVERSATION ?? '1') !== '0';
    const bindable = !!bridgeFacts && bridgeFacts.conversationBinding;
    const state = availabilityConnectionState({
      external,
      route: gateway ? 'gateway' : 'local-cli',
      cli,
      bridge: bridgeFacts ? bridgeFacts.bridge : 'absent',
      accountValid: bridgeFacts ? bridgeFacts.accountValid : false,
      hub: bridgeFacts ? bridgeFacts.hub : false,
      branch: conversationMode || bindable ? 'conversation' : 'host-outbox',
      conversationBinding: bindable,
      hostOutbox: bridgeFacts ? bridgeFacts.hostOutbox : false,
      peer,
    });
    capability.connection = state;
    if (state === 'unready') reasons.add('connection_unready');
    else if (state === 'unknown') reasons.add('unknown');
  }

  // Creator admission is decided by the dispatch owner from the RAW binding.
  // A malformed binding the display normalizer dropped is still a denial; an
  // IO/journal read failure is `unknown`, not a denial.
  if (record.raw_creator_binding) {
    const admission = await readAgentCreatorAdmission(userId, agent.agent_id);
    if (admission === 'denied') {
      capability.permission = 'denied';
      reasons.add('permission_denied');
    } else if (admission === 'unknown') {
      capability.permission = 'unknown';
      reasons.add('unknown');
    } else if (admission === 'granted') {
      capability.permission = 'granted';
    }
  }

  // Space: a personal-bot conversation constrains every member; an ordinary
  // chat/group keeps its existing external exemption.
  if (context.space.state === 'unverifiable') reasons.add('unknown');
  else if (context.space.state === 'restricted' && (context.personalBot || !external)
    && !context.space.agents.has(agent.agent_id)) reasons.add('outside_space');
  else if (context.scopedPersonalBot && !(await supportsPersonalBotScopedCollaboration(agent, context.spaceId))) {
    capability.permission = 'denied';
    reasons.add('permission_denied');
  }

  const ordered = REASON_ORDER.filter(reason => reasons.has(reason));
  const primaryReason = ordered[0];
  // Workspace membership is managed independently of transport readiness.
  // Adding a registered identity never changes its execution privileges.
  const workspaceAssociable = context.ownerAgentId && context.space.state === 'restricted'
    && context.space.agents.has(context.ownerAgentId) && reasons.has('outside_space')
    && canAssociateWorkspaceAgent(record) && (external || capability.permission === 'not_required' || capability.permission === 'granted');
  const description = descriptionLang(getCurrentLang()) === 'zh'
    ? agent.description_zh || agent.description_en : agent.description_en || agent.description_zh;
  return {
    agentId: agent.agent_id,
    name: String(agent.name || agent.agent_id),
    ...(!agent.name?.trim() ? { nameIsIdFallback: true as const } : {}),
    source: agentPrioritySource(agent),
    description: description || '',
    kind: external ? 'external' : 'native',
    selectable: ordered.length === 0,
    ...(workspaceAssociable ? { workspaceAssociable: true } : {}),
    reasons: ordered,
    ...(primaryReason ? { primaryReason, action: ACTION_BY_REASON[primaryReason] } : {}),
    capability,
  };
}

/** Read-only collaboration candidates for the current user's composer. */
export async function listAssistantCollaborationAvailability(
  userId: string,
  context: AssistantAvailabilityContext = {},
  deps?: AssistantAvailabilityDeps,
): Promise<AssistantCollaborationAvailability> {
  if (!safeId(userId)) throw new Error('invalid user');
  const records = await listAgentAvailabilitySpecsForUser(userId, deps?.agentIds ? { agentIds: deps.agentIds } : undefined);
  const resolved = await resolveContext(userId, context, records);
  const candidates = records
    .filter(record => isCollaborationCandidate(record.agent))
    .sort((a, b) => a.agent.agent_id.localeCompare(b.agent.agent_id));
  const needsConnection = candidates.some(record => isExternalSpec(record.agent));
  const cliStates = needsConnection ? await readCachedCliStates() : null;
  const bridgeFacts = needsConnection ? await readBridgeFacts(userId, deps) : null;
  const rows: AssistantAvailability[] = [];
  for (const record of candidates) rows.push(await candidateFor(userId, record, resolved, cliStates, bridgeFacts));
  return {
    ...(resolved.ownerAgentId ? { ownerAgentId: resolved.ownerAgentId } : {}),
    spaceId: resolved.spaceId,
    candidates: rows,
  };
}
