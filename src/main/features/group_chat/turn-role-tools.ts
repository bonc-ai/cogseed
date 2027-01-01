/** Role-owned skills and extra tools. Dispatcher construction stays with
 * the group bus and never enters the native tool surface by default. */
import type { AgentTool } from '#core-agent';
import { createLogger } from '../../logger';
import { t } from '../../i18n';
import { logErrorRef, maskId } from '../../util/log-redact';
import { userSkillsDir, userAgentsDir, userMarketplaceSkillsDir, userMarketplaceAgentsDir } from '../../paths';
import {
  agentPackageSkillIds, listAgentOwnedSkillIds, listSkillSpecsForUser, openSkillReadRoots,
  resolveSkillAllowlistRefs, type SkillAllowlistRef,
} from '../../model/core-agent/skill-registry';
import type { Agent } from '../agents';
import { readCreatorAgentBinding } from '../creator/agent-binding-store';
import type { QueueItem } from './bus';
import type { Actor } from './state';
import { buildSkillSearchTool } from './commander-tools';

const log = createLogger('group_chat.turn-role-tools');

function _appendSkillRefs(
  base: readonly string[],
  extra: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of [...base, ...extra]) {
    const clean = String(id || "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

async function _runtimeSkillListForAgent(
  uid: string,
  agent: Agent,
): Promise<string[]> {
  const creatorBinding = agent.creator_binding;
  let creatorAllowedSkills: Set<string> | null = null;
  if (creatorBinding) {
    try {
      const binding = await readCreatorAgentBinding(uid, creatorBinding.presetId, creatorBinding.version);
      if (!binding || binding.agentId !== agent.agent_id || binding.manifestDigest !== creatorBinding.manifestDigest
          || binding.materializationRevision !== creatorBinding.materializationRevision) return [];
      creatorAllowedSkills = new Set(binding.policy.skillIds);
    } catch {
      return [];
    }
  }
  // Owner-scoped: a private (`ownerAgent`) skill of another agent never
  // resolves here, so it can't enter this agent's runtime skill list.
  const specs = await listSkillSpecsForUser(uid, { forAgentId: agent.agent_id }).catch(
    (err) => {
      log.warn(
        'skill allowlist resolution failed', { actor: maskId(agent.agent_id), error: logErrorRef(err) },
      );
      return [] as SkillAllowlistRef[];
    },
  );
  const refs = Array.isArray(agent.skill_list) ? agent.skill_list : [];
  const resolved =
    specs.length && refs.length
      ? resolveSkillAllowlistRefs(specs, refs).ids
      : refs.filter(
          (id): id is string => typeof id === "string" && !!id.trim(),
        );
  if (creatorAllowedSkills) return resolved.filter((skill) => creatorAllowedSkills!.has(skill));
  const owned = await listAgentOwnedSkillIds(uid, agent.agent_id).catch(
    (err) => {
      log.warn(
        'agent-owned skill scan failed', { actor: maskId(agent.agent_id), error: logErrorRef(err) },
      );
      return [] as string[];
    },
  );
  return _appendSkillRefs(resolved, owned);
}

export async function prepareAgentTools(uid: string, input: {
  cid: string;
  agent: Agent;
  item: Readonly<QueueItem>;
  workingDir: string;
  selectedSkillRefs: readonly string[];
}) {
  const { cid, agent, item, workingDir, selectedSkillRefs } = input;
  const forceOpenSkillRefs = [...selectedSkillRefs];
  // Runtime skills start from the agent-authored skill_list and append
  // agent-owned private/self-evolved skills. User-explicit picker choices
  // are appended at the tail even if they are outside the authored list.
  const authoredSkills = await _runtimeSkillListForAgent(uid, agent);
  // Package entries are not in the trusted catalog. Only canonical IDs saved
  // for this actor are eligible, and package visibility is rechecked each turn.
  if (!agent.creator_binding && agent.skill_list?.length) {
    const packageIds = await agentPackageSkillIds(uid, agent.agent_id, agent.skill_list).catch(err => {
      log.warn('package skill lookup failed', { actor: maskId(agent.agent_id), error: logErrorRef(err) });
      return [];
    });
    for (const id of packageIds) {
      if (!authoredSkills.includes(id)) authoredSkills.push(id);
      if (!forceOpenSkillRefs.includes(id)) forceOpenSkillRefs.push(id);
    }
  }
  let skillList = agent.creator_binding
    ? authoredSkills
    : _appendSkillRefs(authoredSkills, selectedSkillRefs);
  // EduSeed BOT（与桌面 develop 功能对齐）：宿主把教育插件包的 8 个技能注入
  // 该 agent 的技能清单与可见来源。包技能属于 open tier，不在 trusted allowlist
  // 解析范围内，因此必须同时加入 skillList（run_skill 允许集）与
  // forceOpenSkillRefs（提示/读取路径展示 open-tier SKILL.md）。仅认状态文件里
  // 已激活的教育 BOT id，不认模型自述；其他 agent 不受影响。
  let eduBotTurn = false;
  try {
    const { eduSeedPackageSkillIds, isEduSeedBotAgent } = await import('../eduseed_bot_lifecycle');
    eduBotTurn = isEduSeedBotAgent(uid, agent.agent_id);
    if (eduBotTurn) {
      const eduSkills = eduSeedPackageSkillIds(uid);
      if (eduSkills.length) {
        skillList = [...new Set([...(skillList ?? []), ...eduSkills])];
        for (const id of eduSkills) if (!forceOpenSkillRefs.includes(id)) forceOpenSkillRefs.push(id);
      }
    }
  } catch (err) {
    log.warn('edu seed skill injection failed', { error: logErrorRef(err) });
  }
  const extraTools: AgentTool[] = [buildSkillSearchTool(uid)];
  if (eduBotTurn) {
    try {
      const { buildEduSeedChatReadTool, buildEduSeedChatWriteTool } = await import('../eduseed_bot_tools');
      const runtimeSessionId = `edu-chat-${cid}`;
      const runtimeRequestId = String(item.msgId || item.turnId || 'turn');
      const actor = agent.name || agent.agent_id;
      extraTools.push(buildEduSeedChatReadTool({
        userId: uid,
        agentId: agent.agent_id,
        runtimeSessionId,
        runtimeRequestId,
        actor,
        ...(workingDir ? { workspaceRoot: workingDir } : {}),
      }));
      extraTools.push(buildEduSeedChatWriteTool({
        userId: uid,
        agentId: agent.agent_id,
        runtimeSessionId,
        runtimeRequestId,
        actor,
      }));
    } catch (err) {
      log.warn('edu tool injection failed', { error: logErrorRef(err) });
    }
  }
  return { skillList, forceOpenSkillRefs, extraTools };
}

export async function preparePersonalRootPrompt(uid: string, input: {
  cid: string;
  turnSpaceId?: string;
  actor: Actor;
  item: Readonly<QueueItem>;
  workingDir: string;
  rootCognitionFence?: () => void;
  rootTaskTracking: boolean;
  hasCandidatesTool: boolean;
  agentIndex: (ids: readonly string[]) => Promise<string>;
}) {
  const { actor, item, cid, workingDir, rootCognitionFence, rootTaskTracking } = input;
  const rootPolicy = await import('../personal_bot_collaboration');
  const native = await import('../cogseed_backend/agent-execution-context');
  const context = await native.resolveCogSeedAgentExecutionContext(uid, actor.id, cid, { getWorkspacePath: async () => workingDir });
  const rootSkillInstructionsCurrent = context.assertSkillInstructionsCurrent;
  if (!item.runId) throw new Error('personal root requires a run');
  const run = await (await import('./run_store')).readRun(uid, cid, item.runId);
  if (!run) throw new Error('personal root run unavailable');
  const { prompts } = await import('../../prompts/loader');
  rootCognitionFence?.();
  const prompt = [
    rootPolicy.personalBotRootInstructions(input.hasCandidatesTool),
    ...native.buildCogSeedAgentRuntimeContext(context).map(block => block.content),
    '## Runtime injection',
    'Tracking mode: host-managed. The host owns task lifecycle closure on this turn.',
    rootTaskTracking && item.runId ? prompts.load('chat_commander_forecast', {}) : '',
    await input.agentIndex(run.input_snapshot.member_agent_ids.filter(id => id !== actor.id)),
    `Required collaborators: ${JSON.stringify(run.input_snapshot.mention_agent_ids.filter(id => id !== actor.id))}`,
    item.temporaryResponderId && run.input_snapshot.mention_agent_ids.includes(item.temporaryResponderId)
      ? `Temporary responder for this turn: ${JSON.stringify(item.temporaryResponderId)}. Use dispatch_to for this participant before responding.` : '',
    run.input_snapshot.requires_sequential ? 'Respect dependencies in the task text; mention order alone is not execution order.' : '',
  ].filter(Boolean).join('\n\n');
  const invitedIds = new Set(run.input_snapshot.member_agent_ids);
  const candidatesTool: AgentTool = {
    name: 'list_collaboration_candidates',
    description: 'Read local assistants invited this turn, available to invite, or unavailable with reasons and actions. Display information only. This never invites or runs anyone.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      try {
        rootCognitionFence?.();
        const candidates = await rootPolicy.listPersonalCollaborationCandidates(uid, cid, actor.id, input.turnSpaceId ?? null);
        const invited = [], invitable = [], unavailable = [];
        for (const row of candidates) {
          const display = {
            name: row.displayName || t('chat.invite_unnamed'),
            kind: row.kind,
            description: row.description,
          };
          if (!row.selectable) unavailable.push({ ...display, reasons: row.reasons, action: row.action ?? 'retry' });
          else if (invitedIds.has(row.agentId)) invited.push(display);
          else invitable.push(display);
        }
        rootCognitionFence?.();
        return { content: JSON.stringify({ invited, invitable, unavailable }) };
      } catch (error) {
        log.warn('collaboration availability unavailable', { error: logErrorRef(error) });
        return { isError: true, content: 'Current collaboration availability could not be verified. Do not infer access.' };
      }
    },
  };
  return { prompt, rootSkillInstructionsCurrent, candidatesTool: input.hasCandidatesTool ? candidatesTool : undefined };
}

/** Read-only paths for inspecting installed specs. Mutations still require
 * the normal agent and skill validation flow. */
export function roleReadRoots(uid: string, actor: Actor) {
  const skillRoots = [userSkillsDir(uid), userMarketplaceSkillsDir(uid)];
  // OPEN-tier roots (external packages + global skill dirs) are rendered for
  // commander + in-process agent sessions, so their read scope follows the
  // same actor set.
  if (actor.kind === 'commander' || actor.kind === "agent") {
    try {
      skillRoots.push(...openSkillReadRoots(uid));
    } catch (err) {
      log.warn('open skill read roots unavailable', { error: logErrorRef(err) });
    }
  }
  // Creator/edit sessions own separate tool scopes outside the group bus.
  if (actor.kind === 'commander') skillRoots.push(userMarketplaceAgentsDir(uid), userAgentsDir(uid));
  return skillRoots;
}
