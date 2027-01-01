import { IpcBridgeError } from './bridge';

type ReadSource = 'runtime' | 'diagnostics' | 'agents' | 'bots' | 'external' | 'nodes' | 'spaces'
  | 'collaboration' | 'evidence' | 'artifacts' | 'replies';
type Source = ReadSource | 'watch' | 'steer' | 'steer-poll' | 'notification' | 'permission'
  | 'preferences-read' | 'preferences-write' | 'archive-request' | 'purge-request'
  | 'archive-receipt' | 'purge-receipt';

/** Main's log.record handler scopes these via createLogger. Never forward
 * arbitrary IPC errors, task titles, receipt contents or local paths. */
export function reportRunCenterIssue(source: Source, cause: unknown, count?: number) {
  try {
    if (typeof window === 'undefined' || !window.cogseed?.invoke) return;
    const invariant = source.endsWith('-receipt');
    const reason = invariant ? 'inconsistent' : cause instanceof IpcBridgeError ? 'ipc'
      : cause instanceof TypeError ? 'type' : cause instanceof Error ? 'error' : 'unavailable';
    void window.cogseed.invoke('log.record', {
      module: 'run-center', level: invariant ? 'error' : 'warn', message: 'Run Center operation failed',
      data: [{ source, reason, ...(count !== undefined ? { count } : {}) }],
    }).catch(() => { /* A failed log transport cannot report through itself. */ });
  } catch {
    // A detached preload can throw before returning a promise. Reporting
    // must never replace the original failure or cancel the next retry.
  }
}

export async function optionalRunCenterRead<T>(source: ReadSource, request: Promise<T>): Promise<T | null> {
  try { return await request; }
  catch (cause) {
    reportRunCenterIssue(source, cause);
    return null;
  }
}
