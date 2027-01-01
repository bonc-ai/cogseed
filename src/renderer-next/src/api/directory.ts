import { personalBotListBotsContract, type PersonalBotPosition, type PersonalBotListBotsResult } from '../../../shared/personal-bot-directory-contract';
import { z } from 'zod';
import {
  personalBotThreadPageContract,
  personalBotThreadSearchContract,
  personalBotThreadTasksContract,
  type PersonalBotThreadPageInput,
  type PersonalBotThreadPageResult,
  type PersonalBotThreadSearchResult,
  type PersonalBotThreadTasksResult,
} from '../../../shared/personal-bot-thread-contract';
import { invokeContract } from './bridge';

export type Bot = PersonalBotListBotsResult['bots'][number];
export type ThreadPage = PersonalBotThreadPageResult;
export type ThreadItem = ThreadPage['items'][number];
export type ThreadFilter = PersonalBotThreadPageInput['filter'];
export type SearchResult = PersonalBotThreadSearchResult['results'][number];
export type ThreadTask = PersonalBotThreadTasksResult['items'][number];

export async function listBots() {
  const result = await invokeContract(personalBotListBotsContract, {});
  return {
    bots: result.bots,
    hidden: new Set(result.hidden_agent_ids),
    lastAssistantId: result.last_assistant_id,
  };
}

export function rememberAssistant(assistantId: string, position?: PersonalBotPosition) {
  return invokeContract({
    channel: 'personal_bot.remember_assistant', result: z.object({ saved: z.boolean() }),
  }, { assistantId, ...position });
}

const addToShelfContract = {
  channel: 'personal_bot.add_to_shelf',
  result: z.object({ bot: personalBotListBotsContract.result.shape.bots.element }),
} as const;

export async function addBotToShelf(agentId: string, requestId?: string) {
  return (await invokeContract(addToShelfContract, { agentId, requestId })).bot;
}

export async function readThreadPage(assistantId: string, filter: ThreadFilter, cursor?: string, conversationId?: string) {
  return invokeContract(personalBotThreadPageContract, {
    assistantId,
    filter,
    limit: 50,
    ...(conversationId ? { conversationId } : {}),
    ...(cursor ? { cursor } : {}),
  });
}


export async function readThreadSearch(assistantId: string, query: string, spaceId?: string | null) {
  return invokeContract(personalBotThreadSearchContract, {
    assistantId,
    query,
    ...(spaceId !== undefined ? { spaceId } : {}),
  });
}

export async function readThreadTasks(assistantId: string, filter: ThreadFilter) {
  return invokeContract(personalBotThreadTasksContract, {
    assistantId,
    filter,
    limit: 50,
    includeConversationRuns: true,
  });
}
