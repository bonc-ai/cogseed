import type { useI18n } from '../i18n';
import { HubContributionFlow } from './HubContributionFlow';

type T = ReturnType<typeof useI18n>['t'];

/** Thin Skill entry into the shared Hub contribution flow. */
export function SkillContributionDialog({ t, skill, onClose, onSubmit, targetContentId }: {
  t: T;
  skill: { id: string; name: string };
  onClose: () => void;
  onSubmit?: () => void;
  targetContentId?: string;
}) {
  return <HubContributionFlow t={t} target={{ kind: 'skill', skill, targetContentId }}
    onClose={onClose} onSubmit={onSubmit} />;
}
