import type { useI18n } from '../i18n';
import { HubContributionFlow } from './HubContributionFlow';

type T = ReturnType<typeof useI18n>['t'];

/** Thin Agent entry into the shared Hub contribution flow. */
export function AgentContributionDialog({ t, agent, onClose, targetContentId, onSubmit }: {
  t: T;
  agent: { agent_id: string; name: string };
  onClose: () => void;
  targetContentId?: string;
  onSubmit?: () => void;
}) {
  return <HubContributionFlow t={t} target={{ kind: 'agent', agent, targetContentId }}
    onClose={onClose} onSubmit={onSubmit} />;
}
