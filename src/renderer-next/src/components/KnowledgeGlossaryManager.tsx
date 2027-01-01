import { useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteGlossary, listGlossary, setGlossaryStatus, setQueryRewrite,
  updateGlossary, upsertGlossary, type GlossaryEntry,
} from '../api/kbTranscript';
import {
  exportGlossary, exportGlossaryPack, glossaryMetrics, importGlossary,
  importGlossaryPack, reviewGlossaryPack, writeText, type MeetingMetricsSummary,
} from '../api/kbGlossary';
import type { KbLibraryScope } from '../api/kbCommon';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import { Button, Checkbox, SharedButton, SharedField } from './SharedFormControls';
import { SharedEmptyState } from './SharedPageParts';
import { moveMenuFocus } from './KnowledgeContentToolbar';

type T = ReturnType<typeof useI18n>['t'];
type PackCounts = { created: number; updated: number; skipped: number; invalid: number; noEffect: number };
type GlossaryPanel = 'none' | 'health' | 'pack';

export function matchesGlossary(entry: Pick<GlossaryEntry, 'wrong' | 'correct' | 'kind' | 'riskLevel' | 'status'>,
  filters: { search?: string; kind?: string; riskLevel?: string; status?: string }) {
  const search = filters.search?.trim().toLowerCase();
  return (!search || [entry.wrong, entry.correct, entry.kind].join(' ').toLowerCase().includes(search))
    && (!filters.kind || entry.kind === filters.kind)
    && (!filters.riskLevel || entry.riskLevel === filters.riskLevel)
    && (!filters.status || entry.status === filters.status);
}

export function packCounts(review: unknown): PackCounts {
  const item = review as Partial<Record<keyof PackCounts, unknown>> | null;
  const pick = (key: keyof PackCounts) => Math.max(0, Math.floor(Number(item?.[key] ?? 0)) || 0);
  return { created: pick('created'), updated: pick('updated'), skipped: pick('skipped'), invalid: pick('invalid'), noEffect: pick('noEffect') };
}

export function formatRate(rate: { rate: number | null; numerator: number; denominator: number; samples: number }) {
  if (rate.rate === null) return '—';
  return `${Math.round(rate.rate * 100)}% (${rate.numerator}/${rate.denominator})`;
}

function formatUpdatedAt(value: number | undefined) {
  if (!value) return '—';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export function KnowledgeGlossaryManager({ t, scope, open, onClose, onChanged }: {
  t: T; scope: KbLibraryScope; open: boolean; onClose: () => void; onChanged?: () => void;
}) {
  const [activePanel, setActivePanel] = useState<GlossaryPanel>('none');
  const [entries, setEntries] = useState<GlossaryEntry[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [filters, setFilters] = useState({ search: '', kind: '', riskLevel: '', status: '' });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [editor, setEditor] = useState<Partial<GlossaryEntry> & { wrong: string } | null>(null);
  const [detailEntry, setDetailEntry] = useState<GlossaryEntry | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [rowMenuId, setRowMenuId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [importText, setImportText] = useState('');
  const [importReview, setImportReview] = useState<PackCounts | null>(null);
  const [queryRewrite, setQueryRewriteState] = useState(false);
  const [metrics, setMetrics] = useState<MeetingMetricsSummary | null>(null);
  const [includePeople, setIncludePeople] = useState(false);
  const importFile = useRef<HTMLInputElement>(null);
  const moreTrigger = useRef<HTMLButtonElement>(null);

  const load = async () => {
    setState('loading'); setError('');
    try {
      const result = await listGlossary({ ...filters, scope });
      setEntries(result.entries); setState('ready'); setSelected(new Set()); setRowMenuId(null);
    } catch (cause) { setState('error'); setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  useEffect(() => { if (open) void load(); }, [open, filters.search, filters.kind, filters.riskLevel, filters.status, scope]);
  useEffect(() => {
    if (!open) return;
    void glossaryMetrics().then(setMetrics).catch(() => setMetrics(null));
    void listGlossary({ scope }).then(result => setQueryRewriteState(result.meta?.queryRewrite === true)).catch(() => undefined);
  }, [open, scope]);
  useEffect(() => {
    if (!open || (!moreOpen && !rowMenuId)) return;
    const activeOwner = moreOpen ? 'top' : rowMenuId;
    const close = (restoreFocus: boolean) => {
      setMoreOpen(false); setRowMenuId(null);
      if (!restoreFocus) return;
      requestAnimationFrame(() => {
        const trigger = activeOwner === 'top'
          ? moreTrigger.current
          : document.querySelector<HTMLButtonElement>(`[data-kb-glossary-row-menu="${activeOwner}"]`);
        trigger?.focus();
      });
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      const owner = target instanceof Element ? target.closest<HTMLElement>('[data-kb-glossary-menu-root]') : null;
      if (owner?.dataset.kbGlossaryMenuRoot !== activeOwner) close(false);
    };
    const onKeyDown = (event: Event) => {
      const keyboard = event as KeyboardEvent;
      if (keyboard.isComposing || keyboard.keyCode === 229) return;
      if (keyboard.key === 'Escape') { event.stopPropagation(); close(true); }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [moreOpen, open, rowMenuId]);
  const filtered = useMemo(() => entries.filter(entry => matchesGlossary(entry, filters)), [entries, filters]);
  useEffect(() => {
    if (!open) return;
    const selector = moreOpen ? '[data-kb-glossary-more-menu]' : rowMenuId ? `[data-kb-glossary-row-menu-popup="${rowMenuId}"]` : null;
    if (!selector) return;
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(
      `${selector} [data-kb-glossary-menu-item]:not(:disabled)`)?.focus());
  }, [moreOpen, open, rowMenuId]);

  const act = async (action: () => Promise<unknown>, message: string) => {
    setBusy(true); setError(''); setNotice('');
    try { await action(); setNotice(message); await load(); onChanged?.(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const saveEditor = () => {
    const input = editor; if (!input?.wrong) return;
    const created = !input.id;
    setEditor(null);
    void act(() => input.id ? updateGlossary(input.id, input, scope) : upsertGlossary({ ...input, scope }),
      created
        ? t('rendererNext.kb.entryAdded', '已添加：{wrong} → {correct}', { wrong: input.wrong, correct: input.correct || '—' })
        : t('rendererNext.kb.entryUpdated', '已更新词条。'));
  };
  const previewImport = async (pack: unknown, direct = false) => {
    setBusy(true); setError('');
    try {
      const counts = packCounts(await reviewGlossaryPack(pack));
      setImportReview(counts);
      if (direct) {
        const receipt = packCounts(await importGlossaryPack(pack));
        setNotice(t('rendererNext.kb.glossaryImported', '导入完成：新增 {created}，更新 {updated}，跳过 {skipped}，无效 {invalid}，无效果 {noEffect}。', receipt));
        await load(); onChanged?.();
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const doExport = async (pack = false) => {
    setBusy(true); setError('');
    try {
      const content = pack ? JSON.stringify((await exportGlossaryPack({ includePeople })).pack, null, 2)
        : JSON.stringify(await exportGlossary({ includePeople, scope }), null, 2);
      const result = await writeText(`transcript-glossary-${pack ? 'pack' : 'export'}.json`, content);
      if (result.ok === false) throw new Error(result.error || t('rendererNext.kb.exportFailed', '导出失败。'));
      setNotice(t('rendererNext.kb.glossaryExported', '已导出 JSON。'));
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  if (!open) return null;
  const toggle = (id: string, checked: boolean) => setSelected(previous => {
    const next = new Set(previous); if (checked) next.add(id); else next.delete(id); return next;
  });
  const closeMenus = () => { setMoreOpen(false); setRowMenuId(null); };
  const kindLabel = (value: string) => t(`kb.transcriptCorrect.kind_${value}`, value);
  const riskLabel = (value: string) => t(`kb.transcriptCorrect.risk_${value}`, value);
  const metaText = (entry: GlossaryEntry) => {
    const risk = riskLabel(entry.riskLevel);
    const stateText = entry.status === 'paused'
      ? t('kb.glossary.status_paused', '已暂停')
      : entry.riskLevel === 'low'
        ? t('rendererNext.kb.lowRiskBadge', '{risk}，命中直接改', { risk })
        : t('kb.glossary.risk_badge', '{risk}，需确认', { risk });
    return `${kindLabel(entry.kind)} · ${stateText}`;
  };
  const openEditor = (entry?: GlossaryEntry) => {
    closeMenus();
    setEditor(entry ? { ...entry } : {
      wrong: '', correct: '', action: 'replace', kind: 'term', riskLevel: 'medium', status: 'active',
    });
  };
  const editorTitle = editor?.id
    ? t('rendererNext.kb.editEntry', '编辑词条')
    : t('kb.glossary.add_title', '添加词条');
  return <ContactsDialog title={t('kb.glossary.title', '转写词表')} closeLabel={t('common.close', '关闭')} initialFocus="#kb-glossary-search" onClose={onClose}
    footer={<SharedButton role="ghost" label={t('common.close', '关闭')} onClick={onClose} />}>
    <input hidden ref={importFile} type="file" accept=".json,application/json" onChange={event => {
      const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (!file) return;
      const reader = new FileReader(); reader.onload = () => {
        setImportText(String(reader.result ?? '')); void previewImport(String(reader.result ?? ''), true);
      }; reader.readAsText(file);
    }} />
    <div className="kb-glo" data-kb-glossary-body>
      <div className="kb-glo__header">
        <p className="kb-glo__meta" data-kb-glossary-count>
          {t('kb.glossary.count', '共 {count} 条', { count: entries.length })}
        </p>
        <div className="kb-glo__toolbar">
          <SharedButton size="sm" role="primary" icon="plus" label={t('kb.glossary.add', '添加词条')} onClick={() => openEditor()} />
          <SharedButton size="sm" role="ghost" icon="upload" label={t('kb.glossary.import_action', '导入')} loading={busy} onClick={() => importFile.current?.click()} />
          <div className="kb-glo__menu-host" data-kb-glossary-menu-root="top">
            <Button buttonRef={moreTrigger} role="ghost" iconOnly icon="more-horizontal" size="sm"
              label={t('kb.glossary.more', '更多操作')} attrs={{ 'aria-haspopup': 'menu', 'aria-expanded': String(moreOpen) }}
              onClick={() => setMoreOpen(value => !value)} />
            {moreOpen && <div className="kb-glo__menu" role="menu" aria-label={t('kb.glossary.more', '更多操作')} data-kb-glossary-more-menu
              onKeyDown={event => moveMenuFocus(event, '[data-kb-glossary-menu-item]:not(:disabled):not([hidden])')}>
              <Button role="ghost" size="sm" label={t('rendererNext.kb.healthCheck', '健康检查')} attrs={{ 'data-kb-glossary-menu-item': 'health', role: 'menuitem' }}
                onClick={() => { closeMenus(); setActivePanel('health'); }} />
              <Button role="ghost" size="sm" label={t('rendererNext.kb.contributionPack', '贡献包')} attrs={{ 'data-kb-glossary-menu-item': 'pack', role: 'menuitem' }}
                onClick={() => { closeMenus(); setActivePanel('pack'); }} />
              <Button role="ghost" size="sm" label={t('rendererNext.kb.importJson', '导入 JSON')} disabled={busy} attrs={{ 'data-kb-glossary-menu-item': 'import-json', role: 'menuitem' }}
                onClick={() => { closeMenus(); importFile.current?.click(); }} />
              <Button role="ghost" size="sm" label={t('rendererNext.kb.exportJson', '导出 JSON')} disabled={busy} attrs={{ 'data-kb-glossary-menu-item': 'export-json', role: 'menuitem' }}
                onClick={() => { closeMenus(); void doExport(false); }} />
            </div>}
          </div>
        </div>
      </div>

      <div className="kb-glo__filters">
        <label className="kb-glo__filter" htmlFor="kb-glossary-search">
          <span>{t('kb.glossary.search', '搜索')}</span>
          <SharedField id="kb-glossary-search" type="search" value={filters.search} onChange={value => setFilters({ ...filters, search: value })}
            ariaLabel={t('kb.glossary.search', '搜索')} placeholder={t('kb.glossary.search_placeholder', '错词或正确写法')} />
        </label>
        <label className="kb-glo__filter" htmlFor="kb-glossary-kind">
          <span>{t('kb.glossary.kind', '类别')}</span>
          <SharedField id="kb-glossary-kind" kind="select" ariaLabel={t('kb.glossary.kind', '类别')} value={filters.kind}
            onChange={value => setFilters({ ...filters, kind: value })}
            options={[{ value: '', label: t('kb.glossary.all_kinds', '全部类别') },
              ...['product', 'term', 'people', 'org', 'course', 'filler'].map(value => ({ value, label: kindLabel(value) }))]} />
        </label>
        <label className="kb-glo__filter" htmlFor="kb-glossary-risk">
          <span>{t('kb.glossary.risk', '风险')}</span>
          <SharedField id="kb-glossary-risk" kind="select" ariaLabel={t('kb.glossary.risk', '风险')} value={filters.riskLevel}
            onChange={value => setFilters({ ...filters, riskLevel: value })}
            options={[{ value: '', label: t('kb.glossary.all_risks', '全部风险') },
              ...['low', 'medium', 'high'].map(value => ({ value, label: riskLabel(value) }))]} />
        </label>
        <label className="kb-glo__filter" htmlFor="kb-glossary-status">
          <span>{t('kb.glossary.status', '状态')}</span>
          <SharedField id="kb-glossary-status" kind="select" ariaLabel={t('kb.glossary.status', '状态')} value={filters.status}
            onChange={value => setFilters({ ...filters, status: value })}
            options={[{ value: '', label: t('kb.glossary.all_status', '全部状态') },
              { value: 'active', label: t('kb.glossary.status_active', '启用中') },
              { value: 'paused', label: t('kb.glossary.status_paused', '已暂停') }]} />
        </label>
      </div>

      <p className="kb-glo__risk-legend">{t('kb.glossary.risk_legend', '风险：低 = 命中直接改 · 中 = 先给候选 · 高 = 每次确认。可以点「编辑」按自己的判断调整。')}</p>
      {notice && <p className="kb-glo__status" role="status" data-kb-glossary-notice>{notice}</p>}
      {error && <p className="kb-glo__status" role="alert" data-tone="warning">{error}</p>}

      {selected.size > 0 && <div className="kb-glo__bulk" data-kb-glossary-batch>
        <span>{t('kb.glossary.bulk_selected', '已选 {count} 条', { count: selected.size })}</span>
        <SharedButton size="sm" role="secondary" label={t('kb.glossary.pause_selected_short', '暂停')} loading={busy}
          onClick={() => void act(() => setGlossaryStatus([...selected], 'paused', scope), t('rendererNext.kb.updated', '已更新。'))} />
        <SharedButton size="sm" role="secondary" label={t('kb.glossary.resume_selected_short', '启用')} loading={busy}
          onClick={() => void act(() => setGlossaryStatus([...selected], 'active', scope), t('rendererNext.kb.updated', '已更新。'))} />
        <SharedButton size="sm" role="danger" label={t('kb.glossary.delete_selected_short', '删除')} loading={busy}
          onClick={() => void act(() => deleteGlossary([...selected], scope), t('rendererNext.kb.entriesDeleted', '已删除词条。'))} />
      </div>}

      {activePanel !== 'none' && <section className="kb-glo__panel" data-kb-glossary-panel={activePanel}>
        <div className="kb-glo__panel-head">
          <strong>{activePanel === 'health'
            ? t('rendererNext.kb.healthCheck', '健康检查')
            : t('rendererNext.kb.contributionPack', '贡献包')}</strong>
          <Button role="ghost" iconOnly icon="x" size="sm" label={t('common.close', '关闭')}
            attrs={{ 'data-kb-glossary-panel-close': activePanel }} onClick={() => setActivePanel('none')} />
        </div>
        {activePanel === 'health' && <div className="kb-health-grid" data-kb-glossary-health>
          <p>{t('rendererNext.kb.entryCount', '词条 {count}', { count: entries.length })}</p>
          <p>{t('rendererNext.kb.highRiskCount', '高风险 {count}', { count: entries.filter(entry => entry.riskLevel === 'high').length })}</p>
          <p>{t('rendererNext.kb.pausedCount', '暂停 {count}', { count: entries.filter(entry => entry.status === 'paused').length })}</p>
          <label><Checkbox id="kb-query-rewrite" label={t('rendererNext.kb.queryRewrite', '查询改写')} value={queryRewrite} onChange={checked => {
            setQueryRewriteState(checked); void setQueryRewrite(checked);
          }} /></label>
          {metrics && <>
            <p>{t('rendererNext.kb.metricAdoption', '采纳率 {value}', { value: formatRate(metrics.adoption) })}</p>
            <p>{t('rendererNext.kb.metricMisReference', '误引用率 {value}', { value: formatRate(metrics.misReference) })}</p>
            <p>{t('rendererNext.kb.metricTermFixed', '术语改对率 {value}', { value: formatRate(metrics.entity.termFixedRate) })}</p>
            {metrics.notMeasurable.length > 0 && <p>{t('rendererNext.kb.notMeasurable', '暂不可测：{items}', { items: metrics.notMeasurable.join(', ') })}</p>}
          </>}
          {!metrics && <SharedEmptyState icon="chart" title={t('rendererNext.kb.noMetrics', '暂无会议指标。')} />}
        </div>}
        {activePanel === 'pack' && <div className="kb-health-grid" data-kb-glossary-pack>
          <label><Checkbox id="kb-glossary-people" label={t('rendererNext.kb.includePeople', '包含人名（默认不导出）')} value={includePeople} onChange={setIncludePeople} /></label>
          <div className="kb-glo__panel-actions">
            <SharedButton size="sm" role="secondary" label={t('rendererNext.kb.reviewPack', '审查贡献包')} loading={busy} onClick={() => void act(async () => {
              const exported = await exportGlossaryPack({ includePeople });
              setImportReview(packCounts(await reviewGlossaryPack(exported.pack)));
            }, t('rendererNext.kb.packReviewed', '贡献包已审查。'))} />
            <SharedButton size="sm" role="secondary" label={t('rendererNext.kb.exportPack', '导出贡献包')} loading={busy} onClick={() => void doExport(true)} />
          </div>
          {importReview && <p data-kb-pack-counts>{t('rendererNext.kb.packCounts', '新增 {created} · 更新 {updated} · 跳过 {skipped} · 无效 {invalid} · 无效果 {noEffect}', importReview)}</p>}
          <SharedField id="kb-glossary-import-text" kind="textarea" ariaLabel={t('rendererNext.kb.importJson', '导入 JSON')} value={importText}
            onChange={setImportText} attrs={{ rows: 5 }} placeholder="{}" />
          <SharedButton size="sm" role="primary" label={t('rendererNext.kb.importJson', '导入 JSON')} loading={busy} onClick={() => void previewImport(importText, true)} />
        </div>}
      </section>}

      {state === 'loading' && <p className="kb-glo__status" role="status"><Icon name="loader" /> {t('rendererNext.loading', '加载中…')}</p>}
      {state === 'error' ? <SharedEmptyState icon="alert" title={error} /> : state === 'ready' && filtered.length === 0
        ? entries.length === 0
          ? <div className="kb-glo__empty">
            <h3>{t('kb.glossary.empty_title', '还没有纠错词表')}</h3>
            <p>{t('kb.glossary.empty_hint', '导入现有词表，或先添加一条经常被转错的词。')}</p>
            <div className="kb-glo__empty-actions">
              <SharedButton size="sm" role="primary" label={t('kb.glossary.add', '添加词条')} onClick={() => openEditor()} />
              <SharedButton size="sm" role="ghost" label={t('kb.glossary.import_action', '导入')} onClick={() => importFile.current?.click()} />
            </div>
          </div>
          : <SharedEmptyState icon="book" title={t('kb.glossary.no_match', '没有符合条件的词条')} />
        : <div className="kb-glo__list" data-kb-glossary-rows>{filtered.map(entry => <div key={entry.id} className={selected.has(entry.id) ? "kb-glo__row is-selected" : "kb-glo__row"}
          data-kb-glossary-row={entry.id} data-paused={entry.status === 'paused' ? '1' : undefined}
          data-selected={selected.has(entry.id) ? 'true' : undefined}>
          <span className="kb-glo__select">
            <Checkbox id={`kb-glossary-${entry.id}`} label={t('kb.glossary.select', '选择')} value={selected.has(entry.id)}
              onChange={checked => toggle(entry.id, checked)} attrs={{ 'data-kb-glossary-check': entry.id }} />
          </span>
          <div className="kb-glo__row-main">
            <div className="kb-glo__pair">
              <span>{entry.wrong}</span>
              <span aria-hidden className="kb-glo__arrow">{entry.action === 'delete' ? '（删除）' : '→'}</span>
              <span>{entry.action === 'delete' ? '' : entry.correct || '—'}</span>
            </div>
            <p className="kb-glo__row-meta">{metaText(entry)}</p>
          </div>
          <div className="kb-glo__row-actions" data-kb-glossary-menu-root={entry.id}>
            <Button role="ghost" iconOnly icon="more-horizontal" size="sm" label={t('kb.glossary.row_menu', '更多操作')}
              attrs={{ 'data-kb-glossary-row-menu': entry.id, 'aria-haspopup': 'menu', 'aria-expanded': String(rowMenuId === entry.id) }}
              onClick={() => setRowMenuId(current => current === entry.id ? null : entry.id)} />
            {rowMenuId === entry.id && <div className="kb-glo__menu" role="menu" aria-label={t('kb.glossary.row_menu', '更多操作')}
              data-kb-glossary-row-menu-popup={entry.id}
              onKeyDown={event => moveMenuFocus(event, '[data-kb-glossary-menu-item]:not(:disabled):not([hidden])')}>
              <Button role="ghost" size="sm" label={t('kb.glossary.detail', '详情')} attrs={{ 'data-kb-glossary-menu-item': 'detail', role: 'menuitem' }}
                onClick={() => { closeMenus(); setDetailEntry(entry); }} />
              <Button role="ghost" size="sm" label={t('kb.glossary.edit', '编辑')} attrs={{ 'data-kb-glossary-menu-item': 'edit', role: 'menuitem' }}
                onClick={() => openEditor(entry)} />
              <Button role="ghost" size="sm" label={entry.status === 'active' ? t('kb.glossary.pause', '暂停') : t('kb.glossary.resume', '启用')}
                disabled={busy} attrs={{ 'data-kb-glossary-menu-item': 'status', role: 'menuitem' }}
                onClick={() => { closeMenus(); void act(() => setGlossaryStatus([entry.id], entry.status === 'active' ? 'paused' : 'active', scope), t('rendererNext.kb.updated', '已更新。')); }} />
              <Button role="danger" size="sm" label={t('kb.glossary.delete', '删除')} disabled={busy}
                attrs={{ 'data-kb-glossary-menu-item': 'delete', role: 'menuitem' }}
                onClick={() => { closeMenus(); void act(() => deleteGlossary([entry.id], scope), t('rendererNext.kb.entriesDeleted', '已删除词条。')); }} />
            </div>}
          </div>
        </div>)}</div>}
    </div>

    {editor && <ContactsDialog title={editorTitle} initialFocus="#kb-glossary-wrong" onClose={() => setEditor(null)}
      footer={<><SharedButton role="ghost" label={t('common.cancel', '取消')} onClick={() => setEditor(null)} />
        <SharedButton role="primary" label={t('kb.glossary.add_save', '保存')} disabled={!editor.wrong.trim()} onClick={saveEditor} /></>}>
      <label htmlFor="kb-glossary-wrong">{t('kb.glossary.add_wrong', '错词')}</label>
      <SharedField id="kb-glossary-wrong" value={editor.wrong} onChange={value => setEditor({ ...editor, wrong: value })}
        ariaLabel={t('kb.glossary.add_wrong', '错词')} placeholder={t('kb.glossary.add_wrong_placeholder', '转写里被写错的词')} />
      <label htmlFor="kb-glossary-correct">{t('kb.glossary.add_correct', '正确写法')}</label>
      <SharedField id="kb-glossary-correct" value={editor.correct ?? ''} onChange={value => setEditor({ ...editor, correct: value })}
        ariaLabel={t('kb.glossary.add_correct', '正确写法')} placeholder={t('kb.glossary.add_correct_placeholder', '应该写成什么')} />
      <label htmlFor="kb-glossary-editor-kind">{t('kb.glossary.add_kind', '类别')}</label>
      <SharedField id="kb-glossary-editor-kind" kind="select" ariaLabel={t('kb.glossary.add_kind', '类别')} value={editor.kind ?? 'term'}
        onChange={value => setEditor({ ...editor, kind: value })}
        options={['product', 'term', 'people', 'org', 'course', 'filler'].map(value => ({ value, label: kindLabel(value) }))} />
      <label htmlFor="kb-glossary-editor-risk">{t('kb.glossary.risk', '风险')}</label>
      <SharedField id="kb-glossary-editor-risk" kind="select" ariaLabel={t('kb.glossary.risk', '风险')} value={editor.riskLevel ?? 'medium'}
        onChange={value => setEditor({ ...editor, riskLevel: value as 'low' | 'medium' | 'high' })}
        options={['low', 'medium', 'high'].map(value => ({ value, label: riskLabel(value) }))} />
      <p className="kb-glo__field-hint">{t('kb.glossary.risk_edit_hint', '低：命中直接改；中：先给候选；高：每次确认。按你的判断选。')}</p>
      <p className="kb-glo__field-hint">{t('kb.glossary.add_scope_hint', '保存后默认对所有转写生效；只想对某一次转写生效，请在该次纠错面板里加入。')}</p>
    </ContactsDialog>}

    {detailEntry && <ContactsDialog title={t('kb.glossary.detail_title', '词条详情')} initialFocus="[data-kb-glossary-detail-close]"
      onClose={() => setDetailEntry(null)}
      footer={<SharedButton role="ghost" label={t('common.close', '关闭')} attrs={{ 'data-kb-glossary-detail-close': true }} onClick={() => setDetailEntry(null)} />}>
      <div className="kb-glo__detail">
        <div className="kb-glo__pair kb-glo__detail-pair">
          <span>{detailEntry.wrong}</span><span aria-hidden className="kb-glo__arrow">
            {detailEntry.action === 'delete' ? '（删除）' : '→'}</span><span>{detailEntry.correct || '—'}</span>
        </div>
        <dl>
          <div><dt>{t('kb.glossary.detail_risk', '风险')}</dt><dd>{riskLabel(detailEntry.riskLevel)}</dd></div>
          <div><dt>{t('kb.glossary.detail_status', '状态')}</dt><dd>{metaText(detailEntry)}</dd></div>
          <div><dt>{t('kb.glossary.detail_updated', '维护时间')}</dt><dd>{formatUpdatedAt(detailEntry.updatedAt)}</dd></div>
          {(detailEntry.freq ?? 0) > 0 && <div><dt>{t('kb.glossary.detail_freq', '已确认')}</dt>
            <dd>{t('kb.glossary.freq', '确认 {count} 次', { count: detailEntry.freq ?? 0 })}</dd></div>}
          {detailEntry.contextAllow.length > 0 && <div><dt>{t('kb.glossary.detail_allow', '加白')}</dt>
            <dd>{detailEntry.contextAllow.join(', ')}</dd></div>}
        </dl>
      </div>
    </ContactsDialog>}
  </ContactsDialog>;
}
