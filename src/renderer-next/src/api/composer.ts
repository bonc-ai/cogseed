import { z } from 'zod';
import {
  personalBotDraftCreateContract,
  personalBotDraftPickContract,
  personalBotThreadPinContract,
  personalBotThreadStatusContract,
  type ComposerReference as SubmissionReference,
  type PersonalBotThreadPinResult,
  type PersonalBotThreadStatusResult,
} from '../../../shared/personal-bot-thread-contract';
import { invokeContract, streamChannel } from './bridge';
import { listWorkspaceArtifacts, listWorkspaceAssets } from './spaces';
import { personalBotShellOutputContract, type PersonalBotShellOutputInput } from '../../../shared/personal-bot-shell-output-contract';
import type { BotExecutionConfig } from '../components/BotComposerTools';

export interface ComposerTarget {
  assistantId: string;
  spaceId: string | null;
  branchCid?: string;
}

export interface ComposerIntent {
  members: string[];
  externalMember: boolean;
  mentions: string[];
  references?: SubmissionReference[];
  skill?: { id: string; name: string };
  executionConfig?: BotExecutionConfig;
}

export interface DraftEntry {
  name: string;
  attachmentId: string;
  revision: string;
}

export interface DraftSelection {
  draftCid: string;
  bindingToken: string;
  selected: DraftEntry[];
}

export async function createComposerDraft(assistantId: string, spaceId: string | null) {
  const result = await invokeContract(personalBotDraftCreateContract, { assistantId, spaceId });
  return { ...result, assistantId, spaceId };
}

export async function pickComposerDraft(
  handle: { draftCid: string; bindingToken: string; assistantId: string; spaceId: string | null },
  kind: 'file' | 'directory',
) {
  return invokeContract(personalBotDraftPickContract, { ...handle, kind });
}

export async function attachLibraryFile(
  handle: Awaited<ReturnType<typeof createComposerDraft>>,
  source: { path: string; spaceId?: string },
) {
  if (source.spaceId && source.spaceId !== handle.spaceId) throw new Error('invalid draft space');
  const binding = { personalDraft: handle, cid: handle.draftCid };
  const { info } = await invokeContract({
    channel: source.spaceId ? 'spaces.files.attachToDraft' : 'contexts.attachToDraft',
    result: z.object({ info: z.object({
      name: z.string().min(1), attachmentId: z.string().min(1), revision: z.string().regex(/^[a-f0-9]{64}$/),
    }) }),
  }, source.spaceId
    ? { ...binding, spaceId: source.spaceId, name: source.path }
    : { ...binding, relPath: source.path });
  return { items: [info], errors: [] };
}

export async function pinComposerSubmission(requestId: string, content: string, target: ComposerTarget, draftAttachments?: DraftSelection, intent?: ComposerIntent) {
  return invokeContract(personalBotThreadPinContract, {
    requestId,
    target: {
      assistantId: target.assistantId, spaceId: target.spaceId,
      ...(target.branchCid ? { kind: 'checkpoint-branch', cid: target.branchCid } : { kind: 'new-work' }),
    },
    content,
    ...(draftAttachments?.selected.length ? { draftAttachments } : {}),
    ...(intent?.members.length ? { memberAgentIds: intent.members } : {}),
    ...(intent?.mentions.length ? { mentionAgentIds: intent.mentions } : {}),
    ...(intent?.references?.length ? { composerReferences: intent.references } : {}),
    ...(intent?.skill ? { useSelections: [{ kind: 'skill', ...intent.skill }] } : {}),
    ...(!intent?.executionConfig ? {} : intent.externalMember
      ? { executionConfigs: { internal: intent.executionConfig } } : { executionConfig: intent.executionConfig }),
  }) as Promise<PersonalBotThreadPinResult>;
}

export async function readComposerStatus(requestId: string) {
  return invokeContract(personalBotThreadStatusContract, { requestId }) as Promise<PersonalBotThreadStatusResult>;
}

export function readComposerShellOutput(input: PersonalBotShellOutputInput) {
  return invokeContract(personalBotShellOutputContract, input);
}

export function sendComposerStream(
  cid: string,
  content: string,
  requestId: string,
  attachments: string[],
  onEvent: (event: Record<string, unknown>) => void,
  intent?: ComposerIntent,
) {
  return streamChannel('conversations.sendStream', {
    cid,
    content,
    submit_request_id: requestId,
    personal_bot_thread_request_id: requestId,
    ...(attachments.length ? { attachments } : {}),
    ...(intent?.members.length ? { member_agent_ids: intent.members } : {}),
    ...(intent?.mentions.length ? { mention_agent_ids: intent.mentions } : {}),
    ...(intent?.references?.length ? { composer_references: intent.references } : {}),
    ...(intent?.skill ? { use_selections: [{ kind: 'skill', ...intent.skill }] } : {}),
    ...(!intent?.executionConfig ? {} : intent.externalMember
      ? { execution_configs: { internal: intent.executionConfig } } : { execution_config: intent.executionConfig }),
  }, onEvent);
}

export type ComposerReference = {
  kind: 'asset' | 'artifact'; key: string; name: string; source: string; blocked?: boolean; ownerOnly?: boolean;
};

export async function listComposerReferences(kind: ComposerReference['kind'], spaceId: string | null): Promise<ComposerReference[]> {
  if (kind === 'artifact') {
    if (!spaceId) return [];
    return (await listWorkspaceArtifacts(spaceId)).map(item => ({
      kind, key: JSON.stringify([kind, item.sourceSessionId, item.name]), name: item.name, source: item.sourceSessionId,
      blocked: !item.sourceSessionId,
    }));
  }
  return (await listWorkspaceAssets(spaceId))
    .filter(item => !item.spaceId || item.spaceId === spaceId)
    .filter(item => !['archived', 'deleted', 'purged'].includes(item.status ?? ''))
    .map(item => ({
      kind, key: JSON.stringify([kind, item.id]), source: item.id, name: item.title,
      ownerOnly: item.access === 'owner_only',
      blocked: item.access === 'owner_only' || ['paused', 'revoked'].includes(item.status ?? ''),
    }));
}
