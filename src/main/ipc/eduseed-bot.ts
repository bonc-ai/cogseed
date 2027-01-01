import { eduSeedBotTarget, eduSeedRead } from '../../shared/eduseed-bot-contract';
import { readEduSeedBot, runEduSeedBot } from '../features/eduseed_bot';
import { createEduSeedBot, deleteManagedEduSeedBot } from '../features/eduseed_bot_lifecycle';
import { seedBuiltinPackagesForActiveUser } from '../features/builtin_packages_startup';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';

interface Context { userId: string }

export const eduSeedBotHandlers = {
  'eduseed.bot.status': async (_payload: unknown, { userId }: Context) => ({ status: readEduSeedBot(userId) }),
  'eduseed.bot.prepare-client': async (_payload: unknown, { userId }: Context) => {
    const current = captureSessionAccountGuard(userId);
    current();
    await seedBuiltinPackagesForActiveUser({
      reason: 'eduseed-bot',
      shouldContinue: () => { try { current(); return true; } catch { return false; } },
    });
    current();
    return { status: readEduSeedBot(userId) };
  },
  'eduseed.bot.create': async (payload: unknown, { userId }: Context) => ({ status: await createEduSeedBot(userId, payload) }),
  'eduseed.bot.delete': async (payload: unknown, { userId }: Context) => {
    const { botId } = eduSeedBotTarget.parse(payload);
    return deleteManagedEduSeedBot(userId, botId, true);
  },
  'eduseed.bot.read': async (payload: unknown, { userId }: Context) => {
    const { botId, action } = eduSeedBotTarget.extend({ action: eduSeedRead }).parse(payload);
    return { result: await runEduSeedBot(userId, action, botId) };
  },
};
