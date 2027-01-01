import type { useI18n } from '../i18n';
import { CognitionControlCenter } from './CognitionControlCenter';
import { CognitionGrowth, type GrowthTab } from './CognitionGrowth';
import { CognitionSkills } from './CognitionSkills';

type T = ReturnType<typeof useI18n>['t'];
type AccountGeneration = { current: number };
type ViewProps = { t: T; accountGeneration: AccountGeneration };

export { CognitionSkills };

/** Unified approval surface backed by CognitionGrowth. */
export function CognitionApproval({
  t,
  accountGeneration,
  initialCandidateId,
  initialView,
  viewSeq,
  onOpenOntology,
  onPendingCountChange,
}: ViewProps & {
  initialCandidateId?: string;
  initialView?: GrowthTab;
  viewSeq?: number;
  onOpenOntology?: (recordId?: string, version?: number) => void;
  onPendingCountChange?: (count: number) => void;
}) {
  return (
    <CognitionGrowth
      t={t}
      accountGeneration={accountGeneration}
      initialCandidateId={initialCandidateId}
      initialView={initialView}
      viewSeq={viewSeq}
      onOpenOntology={onOpenOntology}
      onPendingCountChange={onPendingCountChange}
    />
  );
}

/** Control center surface (overview-first health & controls + on-demand run history + KSTAR reviews). */
export function CognitionNightly(props: ViewProps & {
  openApproval: (candidateId?: string) => void;
  openSkill: (id: string) => void;
  initialSubTab?: 'nightly' | 'reviews';
  subTabSeq?: number;
  pendingCount?: number;
  onPendingCountChange?: (count: number) => void;
  onOpenReviews?: () => void;
}) {
  return <CognitionControlCenter {...props} />;
}
