/** Synchronous guards shared by the native backend and session storage.
 * Activation is owned by users. Explicit cache eviction has a separate epoch
 * because it also invalidates pending reads even without an account change.
 * Neither epoch is durable and this module never loads or evicts sessions. */
import { getActiveUserGeneration, getActiveUserId } from './users';

let cacheGeneration = 0;

/** Called by the session cache owner only when the entire cache is flushed. */
export function invalidateSessionAccountGuards(): void {
  cacheGeneration++;
}

export function assertSessionActiveAccount(userId: string): void {
  if (getActiveUserId() !== userId) throw new Error('session account changed or mismatched');
}

/** Capture before the first await, recheck in the writer's existing lock.
 * A → B → A and reactivation of A must both invalidate the old work. */
export function captureSessionAccountGuard(userId: string): () => void {
  assertSessionActiveAccount(userId);
  const activation = getActiveUserGeneration();
  const cache = cacheGeneration;
  return () => {
    assertSessionActiveAccount(userId);
    if (activation !== getActiveUserGeneration() || cache !== cacheGeneration) {
      throw new Error('session account generation changed');
    }
  };
}
