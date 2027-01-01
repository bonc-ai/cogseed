import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CognitionDestination } from '../api/cognitionOntology';
import {
  isSkillEvolutionPending, readCognitionInbox, readSkillEvolutionProposals,
} from '../api/cognitionWorkspace';
import { listBotKstarEnvelopes, listPendingBotKstarEnvelopes } from '../api/kstar';
import type { useI18n } from '../i18n';
import type { GrowthTab } from './CognitionGrowth';
import { CognitionOntology } from './CognitionOntology';
import { CognitionTree } from './CognitionTree';
import { CognitionApproval, CognitionNightly, CognitionSkills } from './CognitionWorkspaceViews';
import { RecallDisplaySettings } from './RecallDisplayPreference';
import { SharedModuleHeader, SharedTabs } from './SharedPageParts';
import './cognition-workspace.css';

type T = ReturnType<typeof useI18n>['t'];
type ViewProps = { t: T; accountGeneration: { current: number } };

const cognitionTabs = [
  { id: 'tree', key: 'cognition.tab_tree', fallback: '认知树' },
  { id: 'activity', key: 'cognition.tab_approval', fallback: '审批' },
  { id: 'ontology', key: 'cognition.tab_ontology', fallback: '本体' },
  { id: 'skill', key: 'cognition.tab_skill', fallback: '认知技能' },
  { id: 'settings', key: 'cognition.tab_control', fallback: '运行总控台' },
] as const;
type CognitionTab = typeof cognitionTabs[number]['id'];

export function RecallKstar({ t, accountGeneration, destination }: ViewProps & { destination?: CognitionDestination }) {
  const [tab, setTab] = useState<CognitionTab>(destination?.home ?? 'tree');
  const [ontologyRecord, setOntologyRecord] = useState(destination?.home === 'ontology' ? destination.id : undefined);
  const [ontologyVersion, setOntologyVersion] = useState(destination?.home === 'ontology' ? destination.version : undefined);
  const [skillRecord, setSkillRecord] = useState(destination?.home === 'skill' ? destination.id : undefined);
  const [approvalRecord, setApprovalRecord] = useState<string>();
  const [approvalView, setApprovalView] = useState<GrowthTab>('attention');
  const [approvalSeq, setApprovalSeq] = useState(0);
  const [controlSubTab, setControlSubTab] = useState<'nightly' | 'reviews'>('nightly');
  const [controlSeq, setControlSeq] = useState(0);
  const [pendingCount, setPendingCount] = useState(0);
  const mounted = useRef(true);
  const countToken = useRef(0);

  useEffect(() => {
    if (!destination) return;
    if (destination.home === 'ontology') {
      setSkillRecord(undefined);
      setOntologyRecord(destination.id);
      setOntologyVersion(destination.id?.startsWith('md') ? destination.version : undefined);
      setTab('ontology');
    } else if (destination.home === 'skill') {
      setOntologyVersion(undefined);
      setOntologyRecord(undefined);
      setSkillRecord(destination.id);
      setTab('skill');
    }
  }, [destination]);

  const refreshPendingCount = useCallback(async () => {
    const req = ++countToken.current;
    const generation = accountGeneration.current;
    try {
      const [inbox, evolution, envelopes] = await Promise.all([
        readCognitionInbox().catch(() => []),
        readSkillEvolutionProposals().catch(() => []),
        listBotKstarEnvelopes({ limit: 80 }).catch(() => []),
      ]);
      if (!mounted.current || req !== countToken.current || generation !== accountGeneration.current) return;
      const pendingEvo = evolution.filter(isSkillEvolutionPending).length;
      const pendingReviews = listPendingBotKstarEnvelopes(envelopes).length;
      setPendingCount(inbox.length + pendingEvo + pendingReviews);
    } catch {
      // Keep the last readable badge count on transient read failure.
    }
  }, [accountGeneration]);

  useEffect(() => {
    mounted.current = true;
    void refreshPendingCount();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = window.cogseed?.onPushEvent?.('cognition:changed', () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void refreshPendingCount(), 260);
    });
    return () => {
      mounted.current = false;
      countToken.current += 1;
      if (timer) clearTimeout(timer);
      stop?.();
    };
  }, [refreshPendingCount]);

  const openTab = useCallback((next: CognitionTab) => {
    setOntologyVersion(undefined);
    setOntologyRecord(undefined);
    setSkillRecord(undefined);
    setApprovalRecord(undefined);
    if (next === 'activity') {
      setApprovalView('attention');
      setApprovalSeq(seq => seq + 1);
    }
    if (next === 'settings') {
      setControlSubTab('nightly');
      setControlSeq(seq => seq + 1);
    }
    setTab(next);
  }, []);

  const openOntology = useCallback((recordId?: string, version?: number) => {
    setSkillRecord(undefined);
    setOntologyVersion(recordId?.startsWith('md') ? version : undefined);
    setOntologyRecord(recordId);
    setTab('ontology');
  }, []);

  const openSkill = useCallback((skillId: string) => {
    setOntologyVersion(undefined);
    setOntologyRecord(undefined);
    setSkillRecord(skillId);
    setTab('skill');
  }, []);

  const openApproval = useCallback((candidateId?: string) => {
    setApprovalRecord(candidateId);
    setApprovalView('attention');
    setApprovalSeq(seq => seq + 1);
    setTab('activity');
  }, []);

  const openControlReviews = useCallback(() => {
    setControlSubTab('reviews');
    setControlSeq(seq => seq + 1);
    setTab('settings');
  }, []);

  const items = useMemo(() => cognitionTabs.map(({ id, key, fallback }) => ({
    value: id,
    label: t(key, fallback),
    ...(id === 'activity' && pendingCount > 0 ? { count: pendingCount } : {}),
    attrs: { id: `cognition-tab-${id}`, 'aria-controls': `cognition-panel-${id}`, 'data-cognition-tab': id },
  })), [pendingCount, t]);

  const title = t('sidebar.recall', '认知资产');
  return (
    <section className="module-layout cognition-workspace" data-cognition-workspace>
      <SharedModuleHeader
        title={title}
        tabs={<SharedTabs label={title} value={tab} items={items} onChange={openTab} className="cognition-tabs" />}
      />
      <RecallDisplaySettings t={t} />
      {cognitionTabs.map(({ id }) => (
        <div
          key={id}
          className="module-content cognition-workspace-panel"
          id={`cognition-panel-${id}`}
          role="tabpanel"
          aria-labelledby={`cognition-tab-${id}`}
          hidden={tab !== id}
        >
          {tab === id && (
            <>
              {id === 'tree' && (
                <CognitionTree
                  t={t}
                  accountGeneration={accountGeneration}
                  onNavigate={dest => openTab(dest)}
                  pendingCount={pendingCount}
                  onPendingCountChange={setPendingCount}
                />
              )}
              {id === 'activity' && (
                <CognitionApproval
                  t={t}
                  accountGeneration={accountGeneration}
                  initialCandidateId={approvalRecord}
                  initialView={approvalView}
                  viewSeq={approvalSeq}
                  onOpenOntology={openOntology}
                  onPendingCountChange={setPendingCount}
                />
              )}
              {id === 'ontology' && (
                <CognitionOntology
                  t={t}
                  accountGeneration={accountGeneration}
                  initialRecordId={ontologyRecord}
                  initialVersion={ontologyVersion}
                  onBack={openControlReviews}
                  onOpenSkill={openSkill}
                  onOpenApproval={openApproval}
                />
              )}
              {id === 'skill' && (
                <CognitionSkills
                  t={t}
                  accountGeneration={accountGeneration}
                  openOntology={(idVal, ver) => openOntology(idVal, ver)}
                  initialSkillId={skillRecord}
                />
              )}
              {id === 'settings' && (
                <CognitionNightly
                  t={t}
                  accountGeneration={accountGeneration}
                  openApproval={openApproval}
                  openSkill={openSkill}
                  initialSubTab={controlSubTab}
                  subTabSeq={controlSeq}
                  pendingCount={pendingCount}
                  onPendingCountChange={setPendingCount}
                  onOpenReviews={openControlReviews}
                />
              )}
            </>
          )}
        </div>
      ))}
    </section>
  );
}
