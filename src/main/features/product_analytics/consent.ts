/**
 * `product_analytics` 同意读取——采集闸门的唯一入口。
 *
 * 现状：该 scope 在账号服务侧尚不存在，因此正常路径下恒返回 `unavailable`，
 * 客户端据此**不生成事件、不入队、不补采**。Gate 落地后只需换掉 reader，
 * 采集侧 0 行改动（与 marketplace/usage-event.ts 的接缝同构）。
 */
import { createLogger } from '../../logger';
import { isAnonymousLocalId } from '../users';
import { listConsents } from '../hub_account/auth-flow';

const log = createLogger('product_analytics/consent');

export type ConsentState = 'granted' | 'denied' | 'unavailable';

export const ANALYTICS_SCOPE = 'product_analytics';

export type ConsentReader = (userId: string) => Promise<ConsentState>;

let reader: ConsentReader | null = null;

/** 替换同意读取实现（Gate 落地或测试替身）。传 null 恢复默认。 */
export function setAnalyticsConsentReader(next: ConsentReader | null): void {
  reader = next;
}

async function defaultReader(userId: string): Promise<ConsentState> {
  if (!userId || isAnonymousLocalId(userId)) return 'unavailable';
  const consents = await listConsents(userId);
  const scope = consents.find((consent) => consent.scope === ANALYTICS_SCOPE);
  if (!scope) return 'unavailable';
  return scope.granted ? 'granted' : 'denied';
}

export async function readConsent(userId: string): Promise<ConsentState> {
  try {
    return await (reader ?? defaultReader)(userId);
  } catch (error) {
    // 读不到同意就当作没有：宁可少采，不可无同意采集。
    log.warn('consent read failed; treating as unavailable', { error: (error as Error)?.message });
    return 'unavailable';
  }
}
