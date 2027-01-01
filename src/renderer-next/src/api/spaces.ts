import { z } from 'zod';
import { invokeContract } from './bridge';
import type { WorkspaceCreation, WorkspaceResourceUpdate } from '../../../shared/workspace-creation-contract';

const spaceSchema = z.object({
  space_id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  space_type: z.string().optional(),
  sustained_outcome: z.string().optional(),
  instructions: z.string().optional(),
  project_dir: z.string().optional(),
  assistant_access: z.enum(['workspace', 'account']).optional(),
  shared: z.boolean().optional(),
  primary_template_id: z.string().optional(),
  secondary_template_ids: z.array(z.string()).optional(),
  template_id: z.string().optional(),
  extra_agents: z.array(z.string()).optional(),
  extra_skills: z.array(z.string()).optional(),
  agent_count: z.number().optional(),
  skill_count: z.number().optional(),
  usable_agents: z.array(z.string()).optional(),
  updated_at: z.string().optional(),
  created_at: z.string().optional(),
  cover: z.string().optional(),
}).passthrough();

const spacesListContract = {
  channel: 'spaces.list',
  result: z.object({ spaces: z.array(spaceSchema) }).passthrough(),
} as const;

const spaceGetContract = {
  channel: 'spaces.get',
  result: z.object({
    space: spaceSchema,
    origin: z.object({
      template_id: z.string().optional(),
      template_name: z.string().optional(),
      version: z.string().optional(),
    }).passthrough().optional(),
  }).passthrough(),
} as const;

const conversationSchema = z.object({
  conversation_id: z.string(),
  title: z.string().optional(),
  agent_id: z.string().optional(),
  personal_bot_agent_id: z.string().optional(),
  updated_at: z.string().optional(),
  last_active_at: z.string().optional(),
  created_at: z.string().optional(),
  processing: z.boolean().optional(),
  agent_ids: z.array(z.string()).optional(),
  project_id: z.string().nullable().optional(),
  space_id: z.string().nullable().optional(),
}).passthrough();

const spaceConversationsContract = {
  channel: 'spaces.conversations.list',
  result: z.object({ conversations: z.array(conversationSchema) }).passthrough(),
} as const;

export type SpaceItem = z.output<typeof spaceSchema>;
export type SpaceOrigin = z.output<typeof spaceGetContract.result>['origin'];
export type SpaceConversation = z.output<typeof conversationSchema>;

export async function listSpaces(): Promise<SpaceItem[]> {
  return (await invokeContract(spacesListContract, {})).spaces;
}

export async function getSpace(spaceId: string) {
  return invokeContract(spaceGetContract, { spaceId });
}

export async function listSpaceConversations(spaceId: string) {
  return invokeContract(spaceConversationsContract, { spaceId });
}

export async function createWorkspace(input: WorkspaceCreation) {
  return (await invokeContract({
    channel: 'personal_bot.workspace_create', result: z.object({ space: spaceSchema }),
  }, input)).space;
}

export async function createSharedKnowledgeBase(input: { name: string; description?: string; cover?: string }) {
  return (await invokeContract({
    channel: 'spaces.create', result: z.object({ space: spaceSchema }),
  }, { ...input, shared: true })).space;
}

export async function deleteSharedKnowledgeBase(spaceId: string) {
  return invokeContract({ channel: 'spaces.delete', result: z.object({ ok: z.literal(true) }).passthrough() }, { spaceId });
}

export async function updateWorkspace(spaceId: string, input: Omit<Partial<WorkspaceCreation>, 'projectDir'> & WorkspaceResourceUpdate & { assistant_access?: 'workspace' | 'account' }) {
  return (await invokeContract({
    channel: 'spaces.update', result: z.object({ space: spaceSchema }),
  }, { spaceId, ...input })).space;
}

export async function listWorkspaceTemplates() {
  const template = z.object({
    templateId: z.string(), name: z.string(), nameKey: z.string().optional(),
    description: z.string().optional(), descriptionKey: z.string().optional(),
  });
  return (await invokeContract({
    channel: 'personalOntology.templates.catalog', result: z.object({ templates: z.array(template) }),
  }, {})).templates;
}

export async function listWorkspaceResources() {
  return invokeContract({
    channel: 'spaces.resources.catalog',
    result: z.object({
      agents: z.array(z.object({
        agent_id: z.string(), name: z.string(), enabled: z.boolean().optional(), hub_disabled: z.boolean().optional(),
        interaction_mode: z.string().optional(), runtime: z.object({ kind: z.string().optional() }).optional(),
      })),
      skills: z.array(z.object({ id: z.string(), name: z.string(), enabled: z.boolean().optional() })),
    }),
  }, {});
}

export async function pickWorkspaceDirectory(title: string) {
  const result = await invokeContract({
    channel: 'common.pickDirectory',
    result: z.discriminatedUnion('cancelled', [
      z.object({ cancelled: z.literal(true) }),
      z.object({ cancelled: z.literal(false), path: z.string().min(1) }),
    ]),
  }, { title });
  return result.cancelled ? undefined : result.path;
}

const artifactSchema = z.object({
  name: z.string(), type: z.enum(['attachment', 'artifact']), path: z.string().optional(),
  sourceSessionId: z.string(), artifactId: z.string().optional(), time: z.number(),
});
const assetSchema = z.object({
  id: z.string(), title: z.string(), type: z.string(), statement: z.string(),
  status: z.string().optional(), version: z.string().optional(),
  access: z.string().optional(), spaceId: z.string().optional(),
});
const messageSchema = z.object({
  id: z.string(), from: z.string(), ts: z.string(), text: z.string(),
});
export type WorkspaceArtifact = z.infer<typeof artifactSchema>;
export type WorkspaceAsset = z.infer<typeof assetSchema>;
export type WorkspaceMessage = z.infer<typeof messageSchema>;

export async function listWorkspaceArtifacts(spaceId: string) {
  return (await invokeContract({
    channel: 'spaces.artifacts.list', result: z.object({ artifacts: z.array(artifactSchema) }),
  }, { spaceId })).artifacts;
}

export async function listWorkspaceAssets(spaceId: string | null) {
  return (await invokeContract({
    channel: 'cognition.assets.list', result: z.object({ assets: z.array(assetSchema) }),
  }, spaceId ? { spaceId } : {})).assets;
}

export async function readWorkspaceTask(spaceId: string, task: SpaceConversation, before?: number) {
  const result = await invokeContract({
    channel: 'conversations.history', result: z.object({
      conversation: conversationSchema, history: z.array(messageSchema), next_cursor: z.number().nullable(),
    }),
  }, { cid: task.conversation_id, ...(task.project_id !== undefined ? { project_id: task.project_id } : {}), before, limit: 30 });
  if (result.conversation.conversation_id !== task.conversation_id || result.conversation.space_id !== spaceId) {
    throw new Error('workspace history scope changed');
  }
  return result;
}

export async function openWorkspaceArtifact(spaceId: string, artifact: WorkspaceArtifact) {
  const cid = artifact.sourceSessionId;
  if (artifact.type === 'artifact' && artifact.artifactId && cid) {
    await invokeContract({
      channel: 'conversations.artifacts.openExternal', result: z.object({}).passthrough(),
    }, { cid, artifactId: artifact.artifactId });
    return;
  }
  if (!artifact.path) throw new Error('workspace artifact unavailable');
  await invokeContract({ channel: 'workspace.openFile', result: z.object({ path: z.string() }) },
    { path: artifact.path, ...(cid ? { cid } : {}), spaceId });
}

export async function openWorkspaceDirectory(spaceId: string) {
  await invokeContract({ channel: 'spaces.openInFinder', result: z.object({ path: z.string() }) }, { spaceId });
}

export async function listWorkspaceAssistants(spaceId: string) {
  return (await invokeContract({
    channel: 'spaces.assistants.list', result: z.object({ assistants: z.array(z.object({ id: z.string(), name: z.string() })) }),
  }, { spaceId })).assistants;
}
