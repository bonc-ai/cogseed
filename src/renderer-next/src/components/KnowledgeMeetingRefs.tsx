import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  attachMeetingAsset, confirmMeetingConclusion, confirmMeetingDraft, discardMeetingDraft,
  listMeetingAssets, listMeetingConclusions, listMeetingDrafts, listMeetingMetrics,
  listMeetingReceipts, listRelatedMeetings, saveMeetingConclusion,
  type MeetingActionDraft, type MeetingAssetRefView, type MeetingConclusion,
  type MeetingMetricsSummary, type MeetingReceipt, type RelatedMeeting,
} from '../api/kbMeeting';
import type { useI18n } from '../i18n';
import { Glyph, Icon } from './Icon';
import { SharedButton } from './SharedFormControls';
import { SharedEmptyState } from './SharedPageParts';

type T = ReturnType<typeof useI18n>['t'];
type SectionKey = 'assets' | 'conclusions' | 'drafts' | 'related' | 'receipts';

type SectionState<T> = { data: T; state: 'loading' | 'ready' | 'error'; error?: string };
const ready = <T,>(data: T): SectionState<T> => ({ data, state: 'ready' });
const failed = <T,>(error: unknown): SectionState<T> => ({ data: [] as unknown as T, state: 'error', error: error instanceof Error ? error.message : String(error) });

function SideCard({ title, count, attrs, children }: {
  title: ReactNode; count?: number; attrs?: Record<string, string>; children: ReactNode;
}) {
  return <details className="kb-side-card kb-meeting-section" open {...attrs}>
    <summary><span className="kb-side-card-title">{title}</span>
      {count != null && count > 0 && <span className="kb-side-card-count">{count}</span>}
      <Glyph name="chevron-down" className="kb-side-card-chevron" />
    </summary>
    <div className="kb-side-card-body">{children}</div>
  </details>;
}

export function KnowledgeMeetingRefs({ t, docId, title }: { t: T; docId: string; title: string }) {
  const [assets, setAssets] = useState<SectionState<MeetingAssetRefView[]>>({ data: [], state: 'loading' });
  const [conclusions, setConclusions] = useState<SectionState<MeetingConclusion[]>>({ data: [], state: 'loading' });
  const [drafts, setDrafts] = useState<SectionState<MeetingActionDraft[]>>({ data: [], state: 'loading' });
  const [related, setRelated] = useState<SectionState<RelatedMeeting[]>>({ data: [], state: 'loading' });
  const [receipts, setReceipts] = useState<SectionState<MeetingReceipt[]>>({ data: [], state: 'loading' });
  const [metrics, setMetrics] = useState<MeetingMetricsSummary | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [linking, setLinking] = useState<string | null>(null);
  const [linkNotice, setLinkNotice] = useState('');

  const load = useCallback(async () => {
    setAssets({ data: [], state: 'loading' });
    listMeetingAssets(docId).then(result => setAssets(ready(result))).catch(error => setAssets(failed(error)));
    setConclusions({ data: [], state: 'loading' });
    listMeetingConclusions(docId).then(result => setConclusions(ready(result))).catch(error => setConclusions(failed(error)));
    setDrafts({ data: [], state: 'loading' });
    listMeetingDrafts(docId).then(result => setDrafts(ready(result))).catch(error => setDrafts(failed(error)));
    listMeetingMetrics(docId).then(result => setMetrics(result)).catch(() => setMetrics(null));
    listMeetingReceipts(docId).then(result => setReceipts(ready(result))).catch(error => setReceipts(failed(error)));
    const terms = title.split(/\s+/).filter(term => term.length > 1).slice(0, 12);
    setRelated({ data: [], state: 'loading' });
    listRelatedMeetings({ docId, terms }).then(result => setRelated(ready(result))).catch(error => setRelated(failed(error)));
  }, [docId, title]);
  useEffect(() => { void load(); setLinkNotice(''); setExpanded(new Set()); }, [load]);

  const section = (key: SectionKey, titleKey: string, fallback: string, state: 'loading' | 'ready' | 'error',
    count: number, error?: string, children?: ReactNode) => <SideCard
      title={t(titleKey, fallback)} count={count} attrs={{ 'data-kb-meeting-section': key }}>
      {state === 'loading' && <p className="kb-status-line" role="status"><Icon name="loader" /> {t('rendererNext.loading', '加载中…')}</p>}
      {state === 'error' ? <SharedEmptyState icon="alert" title={t('rendererNext.kb.sectionFailed', '此分区加载失败：{error}', { error: error || '' })} />
        : children}
    </SideCard>;

  const establish = async (suggestion: RelatedMeeting) => {
    setLinking(suggestion.conclusionId); setLinkNotice('');
    try {
      for (const assetId of suggestion.assetIds) await attachMeetingAsset(docId, assetId);
      await saveMeetingConclusion(docId, {
        summary: suggestion.summary, transcriptRefs: [], assetRefs: suggestion.assetIds.map(assetId => ({ assetId })),
      });
      await confirmMeetingConclusion(docId, suggestion.conclusionId);
      setLinkNotice(t('rendererNext.kb.linkEstablished', '引用已建立。'));
      await load();
    } catch (cause) {
      setLinkNotice(cause instanceof Error ? cause.message : String(cause));
    } finally { setLinking(null); }
  };

  const draftAction = async (draftId: string, action: 'confirm' | 'discard') => {
    setLinking(draftId); setLinkNotice('');
    try {
      if (action === 'confirm') await confirmMeetingDraft(docId, draftId); else await discardMeetingDraft(docId, draftId);
      await load();
    } catch (cause) { setLinkNotice(cause instanceof Error ? cause.message : String(cause)); }
    finally { setLinking(null); }
  };

  const toggle = (id: string) => setExpanded(previous => {
    const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next;
  });
  const empty = (key: string, fallback: string) => <SharedEmptyState icon="inbox" title={t(key, fallback)} />;
  const metricLabel = useMemo(() => metrics
    ? `${t('rendererNext.kb.metricAdoption', '采纳率 {value}', { value: metrics.adoption.rate === null ? '—' : `${Math.round(metrics.adoption.rate * 100)}%` })} · ${t('rendererNext.kb.metricMisReference', '误引用率 {value}', { value: metrics.misReference.rate === null ? '—' : `${Math.round(metrics.misReference.rate * 100)}%` })}`
    : '', [metrics, t]);

  return <section className="kb-panel" data-kb-meeting-refs aria-label={t('rendererNext.kb.meetingRefs', '会议引用')}>
    <header className="kb-panel-head kb-side-card-head"><h4>{t('rendererNext.kb.meetingRefs', '会议引用')}</h4>{metricLabel && <span>{metricLabel}</span>}</header>
    {linkNotice && <p className="kb-status-line" role="status">{linkNotice}</p>}
    {section('assets', 'rendererNext.kb.assetRefs', '资产引用', assets.state, assets.data.length, assets.error, assets.data.length === 0
      ? empty('rendererNext.kb.noAssetRefs', '暂无资产引用。')
      : <div className="kb-card-list">{assets.data.map(ref => <article key={ref.assetId} className="kb-card" data-kb-asset-ref={ref.assetId}>
        <p className="kb-card-title"><strong>{ref.title}</strong><span>{ref.type}</span></p>
        <p className="kb-card-meta">{t('rendererNext.kb.frozenVersion', '冻结版 {version}', { version: ref.version })}
          {' · '}{t('rendererNext.kb.currentVersion', '当前版 {version}', { version: ref.currentVersion || '—' })}</p>
        <div className="kb-card-actions">
          {!ref.available && <span role="note">{t('rendererNext.kb.versionUnavailable', '被引用版本已不存在')}</span>}
          {ref.available && ref.stale && <span role="note">{t('rendererNext.kb.stale', '已过期')}</span>}
        </div>
      </article>)}</div>)}
    {section('conclusions', 'rendererNext.kb.minutesEntries', '纪要条目', conclusions.state, conclusions.data.length, conclusions.error, conclusions.data.length === 0
      ? empty('rendererNext.kb.noMinutes', '暂无纪要条目。')
      : <div className="kb-card-list">{conclusions.data.map(item => <>
        <article key={item.id} className="kb-card" data-kb-conclusion={item.id}>
          <p className="kb-card-title"><strong>{item.summary}</strong><span>{item.status}</span></p>
          <p className="kb-card-meta">{item.transcriptRefs.length ? `${t('rendererNext.kb.transcriptAnchors', '转写锚点')} ${item.transcriptRefs.map(ref => ref.utteranceId).join(', ')}` : t('rendererNext.kb.unlinkable', '不可关联')}
            {' · '}{t('rendererNext.kb.assetRefCount', '资产引用 {count}', { count: item.assetRefs.length })}</p>
          <SharedButton size="sm" role="ghost" label={expanded.has(item.id) ? t('rendererNext.kb.hideCompare', '收起对比') : t('rendererNext.kb.compareCurrent', '对比现状')}
            onClick={() => toggle(item.id)} />
          {expanded.has(item.id) && <ul className="kb-compact-list" data-kb-conclusion-compare={item.id}>
            {item.assetRefs.map(ref => <li key={ref.assetId}>{ref.title} · {ref.version}</li>)}
          </ul>}
        </article></>)}</div>)}
    {section('drafts', 'rendererNext.kb.todoDrafts', '待办草稿', drafts.state, drafts.data.length, drafts.error, drafts.data.length === 0
      ? empty('rendererNext.kb.noTodoDrafts', '暂无待办草稿。')
      : <div className="kb-card-list">{drafts.data.filter(item => item.status === 'draft').map(item => <article key={item.id} className="kb-card" data-kb-action-draft={item.id}>
        <p className="kb-card-title"><strong>{item.summary}</strong>{item.owner?.speaker ? <span>{item.owner.speaker}</span> : null}</p>
        <div className="kb-card-actions">
          <SharedButton size="sm" role="primary" label={t('rendererNext.kb.confirmDraft', '确认')} loading={linking === item.id} onClick={() => void draftAction(item.id, 'confirm')} />
          <SharedButton size="sm" role="danger" label={t('rendererNext.kb.discardDraft', '拒绝')} loading={linking === item.id} onClick={() => void draftAction(item.id, 'discard')} />
          <SharedButton size="sm" role="ghost" label={t('rendererNext.kb.later', '稍后处理')} disabled onClick={() => undefined} />
        </div>
      </article>)}</div>)}
    {section('related', 'rendererNext.kb.relatedMeetings', '跨会议关联', related.state, related.data.length, related.error, related.data.length === 0
      ? empty('rendererNext.kb.noRelatedMeetings', '暂无关联建议。')
      : <div className="kb-card-list">{related.data.map(item => <article key={item.conclusionId} className="kb-card" data-kb-related-meeting={item.conclusionId}>
        <p className="kb-card-title"><strong>{item.title}</strong><span>{item.matchedBy}</span></p>
        <p className="kb-card-meta">{item.summary}</p>
        <SharedButton size="sm" role="secondary" label={t('rendererNext.kb.establishRef', '建立引用')} loading={linking === item.conclusionId}
          onClick={() => void establish(item)} />
      </article>)}</div>)}
    {section('receipts', 'rendererNext.kb.receipts', '回执', receipts.state, receipts.data.length, receipts.error, receipts.data.length === 0
      ? empty('rendererNext.kb.noReceipts', '暂无回执。')
      : <ul className="kb-compact-list" data-kb-meeting-receipts>{receipts.data.map((receipt, index) => <li key={`${receipt.itemId}-${index}`}>{receipt.decision} · {receipt.itemKind}</li>)}</ul>)}
  </section>;
}
