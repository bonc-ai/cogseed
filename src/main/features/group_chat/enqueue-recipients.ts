import { createLogger } from "../../logger";
import { safeId } from "../../storage";
import * as agentsFeat from "../agents";
import { isAgentEnabled } from "../component_enabled";
import { matchesResponder, responderInstruction } from './temporary-responder';
import { refreshMarketplaceContentStatus } from "../marketplace/content-status-refresh";
import { t } from "../../i18n";
import { addRecipientAlias, parseMentions, resolveRecipients, resolveRosterDispatchTarget } from "./router";
import { COMMANDER_ID, RESERVED_IDS, USER_ID, readState, type ActorKind, type MembersFile } from "./state";
import type { EnqueueParams } from "./bus";

const log = createLogger("group_chat.recipients");

/** Resolve candidates only. Space filtering, wake admission and all scheduling stay in enqueue. */
export async function resolveEnqueueRecipients(
  uid: string, params: Pick<EnqueueParams, "cid" | "text" | "fromActorId" | "userRoute" | "forceTo" | "structuredUserSubmission" | "suppressResponderInstruction" | "internalControl" | "origin_auto_task_id" | "externalInbound" | "model_text">,
  members: MembersFile,
) {
  const { cid, fromActorId, text } = params;
  const fromActor = members.actors.find((a) => a.id === fromActorId);
  const fromKind: ActorKind =
    fromActor?.kind ||
    (fromActorId === USER_ID
      ? "user"
      : fromActorId === COMMANDER_ID
        ? "commander"
        : "agent");

  // The conversation floor: a no-`@` USER message routes here (the agent the
  // commander handed off to), else the commander. Only read for user messages —
  // commander/agent messages default to the user and never consult it.
  let floorRecipient = "";
  if (fromKind === "user") {
    try {
      floorRecipient = (await readState(uid, cid)).active_recipient || "";
    } catch {
      floorRecipient = "";
    }
  }

  let to: string[] = [];
  let unknown: string[] = [];
  let userHasExplicitMention = false;
  const structuredUserRoute = fromKind === 'user' && params.userRoute?.agentId
    ? params.userRoute
    : null;
  if (structuredUserRoute) {
    // The facade has already checked the Agent id and origin. Resolve this
    // before parsing prose so the visible message remains exactly what the
    // user wrote and can never be replaced by a default Commander route.
    to = [structuredUserRoute.agentId];
  } else if (params.forceTo && params.forceTo.length) {
    to = params.forceTo.slice();
  } else if (fromKind === 'user' && !params.suppressResponderInstruction && !params.internalControl
    && !params.origin_auto_task_id && !params.externalInbound && !params.model_text && responderInstruction(text) === null) {
    to = [COMMANDER_ID];
  } else if (fromKind === 'user' && params.structuredUserSubmission) {
    // Identity-capable clients must never gain routing authority by typing or
    // pasting a display name. The explicit current floor remains authoritative
    // when present; otherwise this is an ordinary Commander message.
    to = [floorRecipient || COMMANDER_ID];
  } else {
    // Build a global name → id map from the enabled agent registry so the
    // router can resolve `@<human-readable-name>` mentions. Keys are normalized
    // (lowercase + whitespace stripped) to match router's normalization,
    // so display names containing spaces ("Writing Helper") or mixed case
    // resolve correctly against the user's `@WritingHelper` token.
    const agentNameToId = new Map<string, string | null>();
    // Reserved-actor aliases — let agents/commander write `@指挥官` / `@用户`
    // (Chinese display names) instead of the literal reserved ids. Both
    // English and Chinese forms resolve to the same id. Lowercase keys
    // match router's `_normalizeNameKey`.
    agentNameToId.set("commander", COMMANDER_ID);
    agentNameToId.set("cogseed", COMMANDER_ID);
    agentNameToId.set("指挥官", COMMANDER_ID);
    agentNameToId.set("user", USER_ID);
    agentNameToId.set("用户", USER_ID);
    // Original-case display names (with internal spaces) — used by
    // `parseMentions` to greedy-match multi-word names. The lookup map
    // above can't be regex-matched against raw text because its keys are
    // already normalized (whitespace stripped). See `agentDisplayNames`
    // doc on `ResolveOpts` in router.ts.
    const agentDisplayNames: string[] = [];
    try {
      // The router ignores prose mentions from Commander and recognizes
      // only reserved aliases from agents. Neither needs the global catalog.
      const all = fromKind === 'commander' || fromKind === 'agent'
        ? [] : await agentsFeat.listChatDispatchableAgentsForUser(uid);
      for (const a of all) {
        if (a.enabled === false) continue;
        if (a.name) {
          addRecipientAlias(agentNameToId, a.name, a.agent_id);
          agentDisplayNames.push(a.name);
        }
      }
    } catch {
      log.warn("build agent name map failed");
    }
    if (fromKind === 'user') {
      userHasExplicitMention = parseMentions(text, {
        fromKind,
        names: agentDisplayNames,
      }).length > 0;
    }
    const r = resolveRecipients({
      fromKind,
      fromId: fromActorId,
      text,
      members: members.actors,
      agentNameToId,
      agentDisplayNames,
      ...(floorRecipient ? { activeRecipient: floorRecipient } : {}),
    });
    if (r.ambiguous?.length) {
      throw Object.assign(new Error(t('errors.ambiguous_actor')), { code: 'E_AMBIGUOUS_RECIPIENT' });
    }
    to = r.to;
    unknown = r.unknown;
  }

  // Synchronous router can't auto-resolve unknowns to agents. Now do an async
  // pass: any unknown token that maps to a real agent → add to recipients.
  for (const token of unknown.slice()) {
    if (!safeId(token)) continue;
    try {
      const ag = await agentsFeat.getAgentForChatDispatch(uid, token);
      if (ag && isAgentEnabled(uid, ag.agent_id)) {
        to.push(ag.agent_id);
        unknown = unknown.filter((u) => u !== token);
      }
    } catch {
      log.warn("agent lookup failed");
    }
  }
  to = Array.from(new Set(to));
  return { to, unknown, fromKind, floorRecipient, structuredUserRoute, userHasExplicitMention };
}

/** Resolve explicit takeover once at submission. No model output or fallback
 * can supply a name later. An @ token needs a single host-validated identity. */
export async function resolveRequestedResponderId(uid: string, text: string, mentions: readonly string[] = []) {
  const name = responderInstruction(text);
  if (!name || mentions.length > 1) return undefined;
  if (mentions.length) {
    const agent = await agentsFeat.getAgentForChatDispatch(uid, mentions[0]);
    return agent && matchesResponder(name, agent.name || agent.agent_id, true) ? agent.agent_id : undefined;
  }
  if (name.startsWith('@')) return undefined;
  const matches = (await agentsFeat.listAgentDispatchSpecsForUser(uid))
    .filter(a => a.enabled !== false && matchesResponder(name, a.name || a.agent_id));
  return matches.length === 1 ? matches[0].agent_id : undefined;
}

/** Resolve a dispatch target token (agent name / agent_id / `commander` /
 * `user` aliases) → canonical actor id, or null if nothing enabled matches.
 * Shared by `dispatch_to` and `run_worker` so both honour the same name-map
 * rules the router uses. */
export async function resolveDispatchTarget(
  uid: string,
  cid: string,
  toRaw: string,
): Promise<string | null> {
  const key = toRaw.toLowerCase().replace(/\s+/g, "");
  if (key === "commander" || key === "cogseed" || key === "指挥官") return COMMANDER_ID;
  if (key === "user" || key === "用户") return USER_ID;
  try {
    const all = await agentsFeat.listAgentDispatchSpecsForUser(uid);
    const id = resolveRosterDispatchTarget(toRaw, all.map(agent => ({ id: agent.agent_id, agent })));
    // Missing exact IDs may still belong to a local, non-catalog agent.
    // Never turn a refused or ambiguous alias into another dispatch.
    if (id) return await agentsFeat.getAgentForChatDispatch(uid, id) ? id : null;
    if (all.some(a => a.agent_id === toRaw || a.name?.toLowerCase().replace(/\s+/g, "") === key)) return null;
  } catch (err) {
    log.warn(
      `resolveDispatchTarget listAgents failed cid=${cid}: ${(err as Error).message}`,
    );
  }
  if (safeId(toRaw)) {
    try {
      const ag = await agentsFeat.getAgentForChatDispatch(uid, toRaw);
      if (ag && (ag as any).enabled !== false) return toRaw;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export async function filterEnqueueRecipients(
  uid: string, params: Pick<EnqueueParams, 'cid' | 'fromActorId' | 'use_selections'>, candidates: string[],
) {
  const { cid, fromActorId } = params;
  let to = candidates;

  // The six-hour marketplace reconcile is for bulk freshness, not a final
  // execution gate. Refresh only the exact recipients and explicitly selected
  // Skills about to start work; the helper coalesces repeated checks and keeps
  // the last local observation when Hub is unreachable.
  await Promise.all([
    ...to.filter((id) => !RESERVED_IDS.has(id))
      .map((id) => refreshMarketplaceContentStatus(uid, 'agent', id)),
    ...(params.use_selections || [])
      .filter((selection) => selection && selection.kind === 'skill')
      .map((selection) => refreshMarketplaceContentStatus(uid, 'skill', selection.id)),
  ]);

  // 空间作用域 at dispatch time: 会话挂空间 → 丢弃未绑定空间的 recipient
  // reserved ids（user/commander）恒放行。过滤后空 `to` 落入下方 sender-default 规则。
  // 廉价：一次 space.json 读 + 空间派生集解析，resolveSpaceScope 已 memoise
  // 文件存在性。会话无 space_id（orphan）→ 跳过（不受限）。
  try {
    const { getConversation } = await import("../chats");
    const conv = await getConversation(uid, cid);
    const spaceId = (conv as any)?.space_id;
    if (typeof spaceId === "string" && spaceId) {
      const spacesFeat = await import("../spaces");
      const scope = await spacesFeat.resolveSpaceScope(uid, spaceId);
      if (scope) {
        const bound = new Set(scope.agents);
        const before = to;
        // Externally executed CLI agents are exempt from project-scope
        // filtering: direct CLIs and P3394-managed gateways both run with
        // their own credentials, and the user picks them explicitly (composer
        // chip, `@name` mention, or the no-model → CLI fallback). Dropping
        // either runtime here would route the message back to the commander.
        const kept: string[] = [];
        for (const id of to) {
          if (RESERVED_IDS.has(id) || bound.has(id)) {
            kept.push(id);
            continue;
          }
          try {
            const ag = await agentsFeat.getAgentForChatDispatch(uid, id);
            if (agentsFeat.isCliAgent(ag) || agentsFeat.isP3394GatewayAgent(ag)) {
              kept.push(id);
              continue;
            }
          } catch { /* fall through to drop */ }
        }
        to = kept;
        if (to.length !== before.length) {
          const dropped = before.filter((id) => !to.includes(id));
          log.info(
            `dispatch space-scope drop cid=${cid} sid=${spaceId} from=${fromActorId} dropped=${dropped.join(",")}`,
          );
        }
      }
    }
  } catch (err) {
    log.warn(`space-scope filter cid=${cid}: ${(err as Error).message}`);
  }
  return to;
}
