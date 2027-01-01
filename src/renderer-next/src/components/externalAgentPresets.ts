import type { ExternalAgentsSnapshot } from '../api/externalAgents';

/** Stable six-entry product contract from the retired classic selector. */
export const EXTERNAL_AGENT_CLI_TYPES = ['claude', 'codex', 'openclaw', 'opencode', 'hermes', 'workbuddy'] as const;
export type ExternalAgentCliType = typeof EXTERNAL_AGENT_CLI_TYPES[number];

export const EXTERNAL_AGENT_DEFAULT_NAMES: Record<ExternalAgentCliType, string> = {
  claude: 'ClaudeCode',
  codex: 'Codex',
  openclaw: 'OpenClaw',
  opencode: 'OpenCode',
  hermes: 'Hermes',
  workbuddy: 'WorkBuddy',
};

export interface ExternalAgentCard {
  type: ExternalAgentCliType;
  available: boolean;
  version: string | null;
  boundNames: string[];
}

export function externalAgentDefaultName(type: string): string {
  return EXTERNAL_AGENT_DEFAULT_NAMES[type as ExternalAgentCliType] ?? type;
}

export function buildExternalAgentCards(snapshot: ExternalAgentsSnapshot | null): ExternalAgentCard[] {
  const entries = new Map((snapshot?.entries ?? []).map(entry => [entry.type, entry]));
  return EXTERNAL_AGENT_CLI_TYPES.map(type => {
    const entry = entries.get(type);
    return { type, available: entry?.available === true, version: entry?.version ?? null,
      boundNames: snapshot?.bound?.[type] ?? [] };
  });
}
