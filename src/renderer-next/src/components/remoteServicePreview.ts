import type { RemoteAgentNode } from '../api/externalAgents';
import type { ServicePreview, ServiceSelection } from '../api/remoteService';

/** A preview is valid only for the exact selection that produced it. Any
 * changed account, bot, capability, workspace or expiry invalidates it. */
export function servicePreviewMatches(value: ServicePreview, selection: ServiceSelection,
  node: Pick<RemoteAgentNode, 'endpoint'>, pin: { accountId: string; botId: string } | undefined, workspace: string): boolean {
  if (!Object.entries(selection).every(([key, field]) => Reflect.get(value, key) === field)) return false;
  if ('endpoint' in value) return value.endpoint === node.endpoint;
  return value.callerAccountId === pin?.accountId && value.callerBotId === pin?.botId
    && value.workspaceRoot === workspace;
}

/** Stable failure categories for the owner-service dialog. */
export function remoteServiceErrorKey(error: unknown): 'stale' | 'account_required' | 'contact_required' | 'workspace_error' | 'target_error' | 'failed' {
  const code = error instanceof Error ? error.message : '';
  if (/preview|snapshot|changed|stale/.test(code)) return 'stale';
  if (/account|session|login|hub/.test(code)) return 'account_required';
  if (/contact/.test(code)) return 'contact_required';
  if (/workspace|root|directory/.test(code)) return 'workspace_error';
  if (/target|native|agent|bot/.test(code)) return 'target_error';
  return 'failed';
}
