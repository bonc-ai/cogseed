import { join } from 'node:path';
import { createLogger } from '../../logger';
import { userLocalConfigDir } from '../../paths';
import { readJson, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { PRODUCTION_HUB_BASE } from '../service_origins';
import { getActiveUserGeneration, getActiveUserId } from '../users';
import { hubSessionRefreshIsTerminal } from './auth-flow';
import { isHubAccountReleaseEnabled } from './gate';
import { readHubAccountState } from './state';
import { hubSessionGeneration, loadHubSession } from './tokens';

const log = createLogger('bot-desktop-access');
const opened = new Map<string, Set<string>>();
type Visit = { accountId: string; firstOpenedAt: string; lastOpenedAt: string; opens: number };
type Access = { state: 'ready' | 'signed_out' | 'unavailable' };

function currentAccount(userId: string): { id: string; expiresAt: number } | undefined {
  const state = readHubAccountState(userId);
  if (!state.account_id || (state.account_status && state.account_status !== 'active')
    || hubSessionRefreshIsTerminal(userId)) return;
  const session = loadHubSession(userId);
  const expiresAt = Date.parse(session?.refresh_expires_at || '');
  if (expiresAt > Date.now()) return { id: state.account_id, expiresAt };
}

function identityChanged(): Error {
  return Object.assign(new Error('Desktop identity changed'), { code: 'E_BOT_IDENTITY_CHANGED' });
}

/** Keep in-flight desktop responses scoped to the identity that started them. */
export function captureBotDesktopScope(userId: string): () => void {
  if (userId !== getActiveUserId()) throw identityChanged();
  const generation = hubSessionGeneration(userId);
  const localGeneration = getActiveUserGeneration();
  const terminal = hubSessionRefreshIsTerminal(userId);
  return () => {
    if (localGeneration !== getActiveUserGeneration() || generation !== hubSessionGeneration(userId)
      || terminal !== hubSessionRefreshIsTerminal(userId)) {
      throw identityChanged();
    }
  };
}

/** Serve previews under the current local identity, including during local-only use. */
export function withBotDesktopProtocol(handler: (request: Request, userId: string) => Promise<Response>) {
  return async (request: Request): Promise<Response> => {
    const userId = getActiveUserId();
    let response: Response | undefined;
    try {
      const assertCurrent = captureBotDesktopScope(userId);
      response = await handler(request, userId);
      assertCurrent();
      response.headers.set('Cache-Control', 'no-store');
      return response;
    } catch (error) {
      if ((error as { code?: string })?.code !== 'E_BOT_IDENTITY_CHANGED') throw error;
      void response?.body?.cancel().catch(() => undefined);
      return new Response('desktop identity changed', { status: 409, headers: { 'Cache-Control': 'no-store' } });
    }
  };
}

async function recordOpened(userId: string, accountId: string, isCurrent: () => boolean): Promise<void> {
  const file = join(userLocalConfigDir(userId), 'bot-desktop-usage.json');
  await fileEditLock(file).runExclusive(async () => {
    if (!isCurrent() || opened.get(file)?.has(accountId)) return;
    const prior = await readJson<Partial<{ schemaVersion: number; accounts: Visit[] }>>(file, { strict: true });
    if (Object.keys(prior).length && (prior.schemaVersion !== 1 || !Array.isArray(prior.accounts))) {
      throw new Error('Unsupported BOT desktop usage data');
    }
    const accounts = prior.accounts ?? [];
    const now = new Date().toISOString();
    const existing = accounts.find(entry => entry.accountId === accountId);
    if (existing) {
      existing.lastOpenedAt = now;
      existing.opens += 1;
    } else {
      accounts.push({ accountId, firstOpenedAt: now, lastOpenedAt: now, opens: 1 });
    }
    await writeJson(file, { schemaVersion: 1, accounts }, isCurrent);
    const recorded = opened.get(file) ?? new Set<string>();
    recorded.add(accountId);
    opened.set(file, recorded);
  });
}

export async function botDesktopAccess(userId: string): Promise<Access> {
  const account = currentAccount(userId);
  if (account) {
    const generation = hubSessionGeneration(userId);
    const localGeneration = getActiveUserGeneration();
    const isCurrent = () => hubSessionGeneration(userId) === generation && getActiveUserGeneration() === localGeneration
      && Date.now() < account.expiresAt && !hubSessionRefreshIsTerminal(userId);
    await recordOpened(userId, account.id, isCurrent).catch(() => log.warn('BOT desktop visit could not be recorded'));
    if (isCurrent()) return { state: 'ready' };
  }
  return { state: isHubAccountReleaseEnabled() ? 'signed_out' : 'unavailable' };
}

export function botDesktopLegalUrl(document: unknown): string {
  if (document !== 'terms' && document !== 'privacy') throw new Error('invalid legal document');
  return new URL(`/${document}/`, PRODUCTION_HUB_BASE).href;
}
