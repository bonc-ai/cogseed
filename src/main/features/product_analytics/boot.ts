/**
 * 启动装配：把 S6 采集接到既有生命周期订阅口上。
 *
 * 目前只装配终态订阅（只读、幂等、失败不影响用户任务）。开始事件的挂点
 * 在 `group_chat/bus.ts::enqueue` 里打开运行的那一处，由调用方一行接入
 * `noteRunStarted(...)`，避免在 bus 内复制运行状态机。
 *
 * 采集面在人工 Gate 通过前是关闭的：同意读取恒为 unavailable，事件不会生成。
 */
import { createLogger } from '../../logger';
import { registerDeferred } from '../../util/boot_init';
import { subscribeTaskTerminals } from '../group_chat/bus';
import { getActiveUserId, hasActiveUser } from '../users';
import { flushPending } from './transport';
import { noteRunTerminal } from './tracker';

const log = createLogger('product_analytics/boot');

let wired = false;

export function wireProductAnalyticsTerminals(): void {
  if (wired) return;
  wired = true;
  try {
    subscribeTaskTerminals((event) => {
      void noteRunTerminal(event);
    });
    log.info('product analytics terminal subscription wired');
  } catch (error) {
    wired = false;
    log.warn('product analytics wiring failed', { error: (error as Error)?.message });
  }
}

/**
 * 启动装配入口。由 `index.ts` 在 ready 流程里调用一次：
 * 订阅运行终态 + 注册有界补发（走 boot_init，不用裸定时器）。
 */
export function initProductAnalytics(): void {
  wireProductAnalyticsTerminals();
  registerDeferred(
    'product-analytics:flush',
    async () => {
      if (!hasActiveUser()) return;
      const result = await flushPending(getActiveUserId());
      if (result.sent > 0 || result.quarantined > 0) {
        log.info('product analytics flush finished', { sent: result.sent, quarantined: result.quarantined });
      }
    },
    'serial',
    20_000,
    { resourceClass: 'network', preferIdle: true, maxSliceMs: 10_000 },
  );
}
