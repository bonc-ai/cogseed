import { z } from 'zod';
import { eduSeedCreateBot, eduSeedReadResult, eduSeedStatus, type EduSeedRead } from '../../../shared/eduseed-bot-contract';
import { invokeContract } from './bridge';

const status = z.object({ status: eduSeedStatus });

export async function loadEduSeedBot() {
  return (await invokeContract({ channel: 'eduseed.bot.status', result: status }, {})).status;
}

export async function prepareEduSeedClient() {
  return (await invokeContract({ channel: 'eduseed.bot.prepare-client', result: status }, {})).status;
}

export async function createEducationBot(input: z.output<typeof eduSeedCreateBot>) {
  return (await invokeContract({ channel: 'eduseed.bot.create', result: status }, input)).status;
}

export async function deleteEducationBot(botId: string) {
  return (await invokeContract({ channel: 'eduseed.bot.delete', result: status.extend({ deleted: z.literal(true) }) }, { botId })).status;
}

export async function readEduSeedCourse(botId: string, action: EduSeedRead) {
  return (await invokeContract({
    channel: 'eduseed.bot.read', result: z.object({ result: eduSeedReadResult }),
  }, { botId, action })).result;
}
