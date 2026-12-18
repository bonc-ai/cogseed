import { safeId } from '../storage';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { createPersonalAssistantForUser, listAgentAvailabilitySpecsForUser } from './agents';
import type { PersonalBotPosition } from '../../shared/personal-bot-directory-contract';
import { readConversationSourceSync } from './chats';
import { personalBotPosition } from './personal_bot_shelf';
import { addPersonalBotToShelf, isPersonalBotAgentDefinition, isPersonalBotAvailable, sessionSummary,
  PersonalBotError, resolvePersonalBotAgent, validatePersonalBotSpace } from './personal_bot';
import { addSpaceResource, createSpace, getSpace, inspectSpaceScope, listSpaces } from './spaces';
import type { WorkspaceCreation } from '../../shared/workspace-creation-contract';
import type { WorkspaceResourceUpdate } from '../../shared/workspace-creation-contract';

function workspaceId(value: string): string {
  if (!safeId(value)) throw new Error('invalid workspace id');
  return value;
}

export function canAssociateWorkspaceAgent(record: Awaited<ReturnType<typeof listAgentAvailabilitySpecsForUser>>[number]): boolean {
  const { agent, enable_state } = record;
  if (enable_state !== 'known' || agent.hub_disabled || agent.enabled === false
    || agent.interaction_mode === 'management_only') return false;
  const runtime = agent.runtime;
  if (runtime?.kind === 'cli' || runtime?.kind === 'p3394-gateway') return Boolean(runtime.cli?.trim());
  return !runtime?.kind || runtime.kind === 'in_process';
}

export async function listPersonalBotWorkspaces(userId: string, assistantId: string) {
  const assertCurrent = captureSessionAccountGuard(userId);
  const owner = await resolvePersonalBotAgent(userId, assistantId);
  assertCurrent();
  const spaces = await listSpaces(userId);
  const visible = await Promise.all(spaces.map(async space => {
    assertCurrent();
    const scope = await inspectSpaceScope(userId, space.space_id, { strict: true, operation: 'read' });
    return scope.state === 'restricted' && scope.agents.has(owner.agent_id) ? space : null;
  }));
  assertCurrent();
  return visible.filter(space => space !== null);
}

async function checkedPosition(userId: string, assistantId: string, position: PersonalBotPosition) {
  const owner = await resolvePersonalBotAgent(userId, assistantId);
  if (!await isPersonalBotAvailable(userId, owner)) return;
  try {
    await validatePersonalBotSpace(userId, position.spaceId, owner.agent_id);
  } catch (error) {
    if (error instanceof PersonalBotError) return;
    throw error;
  }
  const { spaceId, conversationId, previewSpaceId, allHistory } = position;
  if (!conversationId) return { spaceId };
  const preview = previewSpaceId !== undefined;
  const sourceSpaceId = preview ? previewSpaceId : spaceId;
  const missing = { spaceId, taskUnavailable: true as const };
  if (sourceSpaceId !== spaceId) {
    try {
      await validatePersonalBotSpace(userId, sourceSpaceId, owner.agent_id, undefined, 'read');
    } catch (error) {
      if (error instanceof PersonalBotError) return missing;
      throw error;
    }
  }
  const source = readConversationSourceSync(userId, conversationId);
  if (!source || source.personal_bot_agent_id !== assistantId || (source.space_id || null) !== sourceSpaceId
    || (source.kind !== 'normal' && source.kind !== 'checkpoint-branch')) return missing;
  if (preview || source.kind === 'checkpoint-branch') {
    return { spaceId, history: sessionSummary(source), allHistory, preview };
  }
  if (spaceId === null && (source.project_id || !source.personal_bot_default_scope)) return missing;
  return { spaceId, anchorId: conversationId };
}

export async function rememberPersonalBotPosition(userId: string, assistantId: string, position: PersonalBotPosition) {
  const assertCurrent = captureSessionAccountGuard(userId);
  const saved = await personalBotPosition(userId, assistantId, {
    position, assertCurrent, validate: async () => {
      const checked = await checkedPosition(userId, assistantId, position);
      return Boolean(checked && !('taskUnavailable' in checked));
    },
  });
  assertCurrent();
  return { saved: Boolean(saved) };
}

export async function restorePersonalBotWorkspace(userId: string, assistantId: string) {
  const assertCurrent = captureSessionAccountGuard(userId);
  const position = await personalBotPosition(userId, assistantId);
  assertCurrent();
  const spaces = await listPersonalBotWorkspaces(userId, assistantId);
  assertCurrent();
  if (!position) return { spaces };
  const checked = position.spaceId === null || spaces.some(row => row.space_id === position.spaceId)
    ? await checkedPosition(userId, assistantId, position) : undefined;
  assertCurrent();
  // No stale identifiers or session titles leave Main after revocation.
  return checked ? { spaces, position: checked } : { spaces, unavailable: true };
}

export async function listPersonalBotWorkspaceSkills(userId: string, assistantId: string, spaceId: string) {
  const account = captureSessionAccountGuard(userId);
  const allowed = await validatePersonalBotSpace(userId, workspaceId(spaceId), assistantId);
  if (!allowed?.size) return [];
  const { listSkillCatalogForUser } = await import('./skills');
  const skills = await listSkillCatalogForUser(userId);
  account();
  return skills.filter(row => allowed.has(row.id) && row.enabled !== false)
    .map(row => ({ id: row.id, name: row.name }));
}

export async function listWorkspaceAssistants(userId: string, spaceId: string) {
  const account = captureSessionAccountGuard(userId);
  const scope = await inspectSpaceScope(userId, workspaceId(spaceId), { strict: true, operation: 'execute' });
  account();
  if (scope.state !== 'restricted') throw new Error('workspace scope unavailable');
  if (!scope.agents.size) return [];
  const agents = await listAgentAvailabilitySpecsForUser(userId, { agentIds: scope.agents });
  account();
  return agents.filter(row => scope.agents.has(row.agent.agent_id) && canAssociateWorkspaceAgent(row) && isPersonalBotAgentDefinition(row.agent))
    .map(row => ({ id: row.agent.agent_id, name: row.agent.name }));
}

export async function assertWorkspaceRoleResources(userId: string, templateId: string) {
  const { getRoleTemplateSummary } = await import('./personal_ontology_contract');
  const template = await getRoleTemplateSummary(userId, templateId);
  if (!template) throw new Error('invalid workspace template');
  const required = template.bundle?.skillIds ?? [];
  const requiredAgents = template.bundle?.agentIds ?? [];
  if (!required.length && !requiredAgents.length) return;
  const { listSkillSpecsForAgentMetadata } = await import('../model/core-agent/skill-registry');
  const { readDisabledSets } = await import('./component_enabled');
  const [skills, agents] = await Promise.all([
    required.length ? listSkillSpecsForAgentMetadata(userId) : [],
    requiredAgents.length ? listAgentAvailabilitySpecsForUser(userId) : [],
  ]);
  const disabled = readDisabledSets(userId).skills;
  if (required.some(id => disabled.has(id) || !skills.some(skill => skill.id === id && !skill.ownerAgent))
    || requiredAgents.some(id => !agents.some(row => row.agent.agent_id === id && canAssociateWorkspaceAgent(row)))) {
    throw new Error('workspace_template_resources_unavailable');
  }
}

export async function createConfiguredWorkspace(userId: string, input: WorkspaceCreation) {
  const assertCurrent = captureSessionAccountGuard(userId);
  const { assistantId, extra_agents = [], extra_skills = [], ...configuration } = input;
  const [owner, agents, skills] = await Promise.all([
    assistantId && resolvePersonalBotAgent(userId, assistantId),
    extra_agents.length ? listAgentAvailabilitySpecsForUser(userId) : [],
    extra_skills.length ? import('./skills').then(owner => owner.listSkillCatalogForUser(userId)) : [],
    Promise.all([configuration.primary_template_id, ...(configuration.secondary_template_ids ?? [])]
      .filter((id): id is string => Boolean(id)).map(id => assertWorkspaceRoleResources(userId, id))),
  ]);
  if (extra_agents.some(id => id === 'commander' || !agents.some(row => row.agent.agent_id === id && canAssociateWorkspaceAgent(row)))) {
    throw new Error('collaborator unavailable');
  }
  if (extra_skills.some(id => !skills.some(skill => skill.id === id && skill.enabled !== false))) {
    throw new Error('workspace skill unavailable');
  }
  assertCurrent();
  const agentIds = new Set(extra_agents);
  if (owner) agentIds.add(owner.agent_id);
  const created = await createSpace(userId, { ...configuration, name: input.name, extra_agents: [...agentIds], extra_skills }, assertCurrent);
  if (created.ok === false) throw new Error(created.error);
  assertCurrent();
  return created.space;
}

export async function assertWorkspaceResourceChanges(userId: string, input: WorkspaceResourceUpdate) {
  const agentIds = input.agentChanges?.add ?? [];
  const skillIds = input.skillChanges?.add ?? [];
  const [agents, skills] = await Promise.all([
    agentIds.length ? listAgentAvailabilitySpecsForUser(userId) : [],
    skillIds.length ? import('./skills').then(owner => owner.listSkillCatalogForUser(userId)) : [],
  ]);
  if (agentIds.some(id => id === 'commander' || !agents.some(row => row.agent.agent_id === id && canAssociateWorkspaceAgent(row)))) {
    throw new Error('collaborator unavailable');
  }
  if (skillIds.some(id => !skills.some(skill => skill.id === id && skill.enabled !== false))) {
    throw new Error('workspace skill unavailable');
  }
}

export async function linkPersonalBotWorkspace(userId: string, assistantId: string, spaceId: string) {
  workspaceId(spaceId);
  const assertCurrent = captureSessionAccountGuard(userId);
  const owner = await resolvePersonalBotAgent(userId, assistantId);
  assertCurrent();
  const linked = await addSpaceResource(userId, spaceId, 'agent', owner.agent_id, { assertCurrent });
  if (linked.ok === false) throw new Error(linked.error);
  const space = await getSpace(userId, spaceId);
  assertCurrent();
  if (!space?.extra_agents.includes(owner.agent_id)) throw new Error('workspace membership was not saved');
  return space;
}

export async function addPersonalBotWorkspaceMember(userId: string, assistantId: string, spaceId: string, agentId: string) {
  workspaceId(spaceId);
  if (!safeId(agentId) || agentId === 'commander' || agentId === assistantId) throw new Error('invalid collaborator');
  const assertCurrent = captureSessionAccountGuard(userId);
  const owner = await resolvePersonalBotAgent(userId, assistantId);
  await validatePersonalBotSpace(userId, spaceId, owner.agent_id, undefined, 'read');
  assertCurrent();
  const record = (await listAgentAvailabilitySpecsForUser(userId))
    .find(row => row.agent.agent_id === agentId);
  if (!record || !canAssociateWorkspaceAgent(record)) throw new Error('collaborator unavailable');
  assertCurrent();
  const result = await addSpaceResource(userId, spaceId, 'agent', record.agent.agent_id, {
    assertCurrent, requiredAgentId: owner.agent_id,
  });
  if (result.ok === false) throw new Error(result.error);
  const space = await getSpace(userId, spaceId);
  assertCurrent();
  if (!space?.extra_agents.includes(agentId)) throw new Error('workspace membership was not saved');
  return { space, agentId };
}

export async function createPersonalBotWorkspaceMember(
  userId: string, assistantId: string, spaceId: string, name: string, existingAgentId?: string,
) {
  workspaceId(spaceId);
  const assertCurrent = captureSessionAccountGuard(userId);
  const owner = await resolvePersonalBotAgent(userId, assistantId);
  await validatePersonalBotSpace(userId, spaceId, owner.agent_id, undefined, 'read');
  assertCurrent();
  const created = existingAgentId
    ? await resolvePersonalBotAgent(userId, existingAgentId)
    : await createPersonalAssistantForUser(userId, { name });
  if (!created) throw new Error('assistant creation failed');
  assertCurrent();
  try {
    // Preserve the created identity if a later write fails. The same dialog
    // retries the membership operation with this id instead of creating again.
    const added = await addPersonalBotWorkspaceMember(userId, owner.agent_id, spaceId, created.agent_id);
    assertCurrent();
    await addPersonalBotToShelf(userId, created.agent_id);
    assertCurrent();
    return added;
  } catch {
    assertCurrent();
    return { agentId: created.agent_id, incomplete: true as const };
  }
}
