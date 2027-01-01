import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  applyCorrection, scanCorrection, revertCorrection, setGlossaryIgnored,
  addGlossaryAllow, removeGlossaryAllow, updateGlossary,
  type CorrectionApplyResult, type CorrectionScanResult,
} from '../api/kbTranscript';
import { writeText } from '../api/kbGlossary';
import type { KbLibraryScope } from '../api/kbCommon';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Glyph, Icon } from './Icon';
import { Checkbox, SharedButton, SharedField } from './SharedFormControls';
import { SharedEmptyState } from './SharedPageParts';

type T = ReturnType<typeof useI18n>['t'];

function SideCard({ title, count, attrs, children }: {
  title: string; count?: number; attrs?: Record<string, string>; children: ReactNode;
}) {
  return <details className="kb-side-card" open {...attrs}>
    <summary><span className="kb-side-card-title">{title}</span>
      {count != null && count > 0 && <span className="kb-side-card-count">{count}</span>}
      <Glyph name="chevron-down" className="kb-side-card-chevron" />
    </summary>
    <div className="kb-side-card-body">{children}</div>
  </details>;
}

export type CorrectionRow = {
  entryRef: string; wrong: string; correct: string; action: 'replace' | 'delete';
  riskLevel: 'low' | 'medium' | 'high'; count: number; spans: Array<{ start: number; end: number }>;
  quoted: boolean; fromModel: boolean; ignoredCount: number; contextAllow: string[];
};

/** Aggregate exact spans by entry while keeping quoted examples read-only and separate. */
export function groupCandidates(candidates: unknown[]): CorrectionRow[] {
  const rows = new Map<string, CorrectionRow>();
  for (const raw of candidates) {
    const item = raw as { entryRef?: unknown; wrong?: unknown; correct?: unknown; action?: unknown;
      riskLevel?: unknown; span?: unknown; disposition?: unknown; fromModel?: unknown;
      ignoredCount?: unknown; contextAllow?: unknown };
    const entryRef = typeof item?.entryRef === 'string' ? item.entryRef : '';
    const span = item?.span as { start?: unknown; end?: unknown } | undefined;
    if (!entryRef || typeof span?.start !== 'number' || typeof span?.end !== 'number') continue;
    const quoted = item?.disposition === 'quoted_example';
    const key = quoted ? `${entryRef}::quoted` : entryRef;
    const previous = rows.get(key);
    if (previous) { previous.count += 1; previous.spans.push({ start: span.start, end: span.end }); continue; }
    rows.set(key, {
      entryRef, wrong: String(item?.wrong ?? ''), correct: String(item?.correct ?? ''),
      action: item?.action === 'delete' ? 'delete' : 'replace',
      riskLevel: item?.riskLevel === 'high' || item?.riskLevel === 'medium' ? item.riskLevel : 'low',
      count: 1, spans: [{ start: span.start, end: span.end }], quoted,
      fromModel: item?.fromModel === true, ignoredCount: Number(item?.ignoredCount ?? 0),
      contextAllow: Array.isArray(item?.contextAllow) ? item.contextAllow.map(String) : [],
    });
  }
  return [...rows.values()].sort((left, right) => right.count - left.count);
}

export function summarizeRows(rows: CorrectionRow[], selected: ReadonlySet<string>) {
  return {
    total: rows.length, selected: rows.filter(row => selected.has(row.entryRef)).length,
    spans: rows.reduce((total, row) => total + row.count, 0),
    pendingHigh: rows.filter(row => row.riskLevel === 'high' && !selected.has(row.entryRef)).length,
  };
}

export function defaultAcceptedIds(rows: CorrectionRow[]) {
  return rows.filter(row => !row.quoted && row.riskLevel === 'low').map(row => row.entryRef);
}

export function cleanedFileName(path: string, suffix = 'cleaned') {
  const normalized = String(path || 'transcript.txt');
  const cut = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  const dir = cut >= 0 ? normalized.slice(0, cut + 1) : '';
  const base = cut >= 0 ? normalized.slice(cut + 1) : normalized;
  const extension = /\.[^.]+$/.exec(base)?.[0] || '.txt';
  const stem = base.slice(0, base.length - extension.length) || 'transcript';
  return `${dir}${stem}-${suffix}${extension}`;
}

export function nextCandidateName(path: string, attempt: number) {
  return attempt <= 0 ? path : path.replace(/(\.[^.]+)$/, `-${attempt + 1}$1`);
}

export function classifyWriteResult(result: unknown) {
  const item = result as { ok?: unknown; path?: unknown; error?: unknown; code?: unknown;
    existingDir?: unknown; existingPath?: unknown } | null;
  if (item?.ok !== false) return { kind: 'saved' as const, path: String(item?.path ?? '') };
  if (item?.code === 'duplicate_content') return {
    kind: 'duplicate' as const, existingDir: String(item?.existingDir ?? ''),
    existingPath: String(item?.existingPath ?? ''),
  };
  if (/同名文件已存在|already exists|exist/i.test(String(item?.error ?? ''))) return { kind: 'retry' as const };
  return { kind: 'failed' as const, message: String(item?.error ?? 'write failed') };
}

export function KnowledgeTranscriptCorrection({ t, scope, docId, displayPath, text, onSaved, onManageGlossary }: {
  t: T; scope: KbLibraryScope; docId: string; displayPath: string; text: string;
  onSaved?: (path: string) => void; onManageGlossary?: () => void;
}) {
  const [scan, setScan] = useState<CorrectionScanResult | null>(null);
  const [rows, setRows] = useState<CorrectionRow[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState('');
  const [status, setStatus] = useState('');
  const [warning, setWarning] = useState('');
  const [apply, setApply] = useState<CorrectionApplyResult | null>(null);
  const [rename, setRename] = useState<CorrectionRow | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const workspaceLimited = scope.kind === 'workspace' || scope.kind === 'external';

  const summary = useMemo(() => summarizeRows(rows, selected), [rows, selected]);
  const resetScan = () => { setScan(null); setRows([]); setSelected(new Set()); setApply(null); setStatus(''); setWarning(''); };

  const runScan = async () => {
    setBusy('scan'); setStatus(''); setWarning('');
    try {
      const result = await scanCorrection({ docId, text, scope });
      const grouped = groupCandidates(result.candidates);
      setScan(result); setRows(grouped);
      setSelected(new Set(defaultAcceptedIds(grouped)));
      setStatus(t('rendererNext.kb.correctionScanned', '扫描完成：{total} 个词条，{spans} 处命中。', {
        total: grouped.length, spans: grouped.reduce((total, row) => total + row.count, 0),
      }));
    } catch (cause) {
      setWarning(cause instanceof Error ? cause.message : String(cause));
    } finally { setBusy(''); }
  };

  const generate = async () => {
    if (summary.pendingHigh > 0) setWarning(t('rendererNext.kb.correctionHighPending', '仍有 {count} 个高风险词条未确认。', { count: summary.pendingHigh }));
    setBusy('apply');
    try {
      const result = await applyCorrection({
        docId, text, selectedEntryRefs: [...selected].filter(ref => !ref.includes('::quoted')), scope,
      });
      setApply(result);
      setStatus(t('rendererNext.kb.correctionApplied', '清理版已生成：替换 {replaced} 处，删除 {deleted} 处。', {
        replaced: result.replaced ?? 0, deleted: result.deleted ?? 0,
      }));
      if (result.overRewrite) setWarning(t('rendererNext.kb.correctionOverRewrite', '字符保留率异常偏低，请先对照 run 快照。'));
    } catch (cause) { setWarning(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(''); }
  };

  const save = async () => {
    if (!apply?.cleanedText) return;
    setBusy('save');
    try {
      const intent = cleanedFileName(displayPath, t('kb.transcriptCorrect.cleaned_suffix', '清理版'));
      let verdict = { kind: 'failed' as 'saved' | 'duplicate' | 'retry' | 'failed', message: '', path: '', existingPath: '', existingDir: '' };
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const result = await writeText(nextCandidateName(intent, attempt), apply.cleanedText);
        const classified = classifyWriteResult(result);
        if (classified.kind === 'saved' || classified.kind === 'duplicate') {
          verdict = {
            ...classified, message: '',
            path: 'path' in classified ? String(classified.path || '') : '',
            existingPath: 'existingPath' in classified ? String(classified.existingPath || '') : '',
            existingDir: 'existingDir' in classified ? String(classified.existingDir || '') : '',
          };
          break;
        }
        if (classified.kind === 'failed') { verdict = { ...classified, path: '', existingPath: '', existingDir: '' }; break; }
      }
      if (verdict.kind === 'duplicate') setStatus(t('rendererNext.kb.correctionSaveDuplicate', '已有相同内容的清理版{where}，未重复保存。', { where: verdict.existingPath ? `：${verdict.existingPath}` : '' }));
      else if (verdict.kind === 'saved') { setStatus(t('rendererNext.kb.correctionSaved', '已另存为 {path}。', { path: verdict.path || intent })); onSaved?.(verdict.path || intent); }
      else throw new Error(verdict.message || t('rendererNext.kb.saveFailed', '另存失败。'));
    } catch (cause) { setWarning(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(''); }
  };

  const revert = async () => {
    if (!apply?.run?.runId) return;
    setBusy('revert');
    try {
      const result = await revertCorrection(apply.run.runId);
      setStatus(result.sha1Matched ? t('rendererNext.kb.correctionReverted', '回滚完成，原文保持不变。') : t('rendererNext.kb.correctionRevertMismatch', '回滚快照校验不一致，请人工确认。'));
    } catch (cause) { setWarning(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(''); }
  };

  const glossaryAction = async (action: 'ignore' | 'restore' | 'allow' | 'removeAllow', row: CorrectionRow, term = row.wrong) => {
    setBusy(row.entryRef);
    try {
      if (action === 'allow') await addGlossaryAllow([row.entryRef], term, scope);
      else if (action === 'removeAllow') await removeGlossaryAllow([row.entryRef], term, scope);
      else await setGlossaryIgnored([row.entryRef], action === 'ignore', scope);
      await runScan();
    } catch (cause) { setWarning(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(''); }
  };

  useEffect(() => { resetScan(); }, [docId, displayPath, text]);

  return <section className="kb-panel" data-kb-transcript-correction aria-label={t('rendererNext.kb.correction', '转写纠错')}>
    <header className="kb-panel-head kb-side-card-head">
      <h4>{t('rendererNext.kb.correction', '转写纠错')}</h4>
      <div className="kb-panel-actions">
        <SharedButton role="primary" icon="search" attrs={{ 'data-kb-correction-scan': true }} label={t('rendererNext.kb.scan', '扫描候选')} loading={busy === 'scan'} onClick={() => void runScan()} />
        <SharedButton role="ghost" icon="book" attrs={{ 'data-kb-open-glossary': true }} label={t('rendererNext.kb.manageGlossary', '词表管理')} onClick={() => onManageGlossary?.()} />
      </div>
    </header>
    {workspaceLimited && <p className="kb-status-line" role="note" data-kb-correction-scope-note>{t('rendererNext.kb.correctionScopeLimited', '空间库扫描沿用当前服务限制；若主进程拒绝，以下结果为空，不会伪造候选。')}</p>}
    {status && <p className="kb-status-line" role="status">{status}</p>}
    {warning && <p className="kb-status-line is-warning" role="alert">{warning}</p>}
    {rows.length === 0 ? <SharedEmptyState icon="check" title={scan ? t('rendererNext.kb.noCorrections', '未发现候选。') : t('rendererNext.kb.correctionNotScanned', '先扫描候选，再生成清理版。')} />
      : <SideCard title={t('rendererNext.kb.correctionCandidates', '纠错候选')} count={rows.length} attrs={{ 'data-kb-correction-candidates': '' }}>
        <p className="kb-panel-meta">{t('rendererNext.kb.correctionSummary', '已选 {selected}/{total} · 命中 {spans} · 高风险待确认 {pendingHigh}', summary)}</p>
        <div className="kb-card-list" data-kb-correction-rows>
          {rows.map(row => <article key={row.entryRef} className={`kb-card kb-correction-row${row.quoted ? ' is-read-only' : ''}`}
            data-kb-correction-row={row.entryRef} data-risk={row.riskLevel}>
            <label className="kb-card-title">
              {row.quoted ? <Icon name="lock" /> : <Checkbox id={`kb-correction-${row.entryRef}`} label={`${row.wrong} → ${row.correct || t('rendererNext.kb.deleteCandidate', '删除')}`}
                value={selected.has(row.entryRef)} disabled={row.quoted} attrs={{ 'data-kb-correction-check': row.entryRef }}
                onChange={checked => setSelected(previous => { const next = new Set(previous); if (checked) next.add(row.entryRef); else next.delete(row.entryRef); return next; })} />}
              <strong>{row.wrong}</strong>
              <span aria-hidden>→</span>
              <span>{row.correct || t('rendererNext.kb.deleteCandidate', '删除')}</span>
            </label>
            <p className="kb-card-meta">{`${row.count} · ${row.riskLevel}${row.fromModel ? ' · model' : ''}${row.contextAllow.length ? ' · allow' : ''}`}</p>
            <div className="kb-card-actions">
              {!row.quoted && !row.fromModel && <>
                <SharedButton size="sm" role="ghost" label={row.ignoredCount > 0 ? t('rendererNext.kb.restore', '恢复') : t('rendererNext.kb.ignore', '忽略')} loading={busy === row.entryRef}
                  onClick={() => void glossaryAction(row.ignoredCount > 0 ? 'restore' : 'ignore', row)} />
                {!row.contextAllow.includes(row.wrong)
                  ? <SharedButton size="sm" role="ghost" label={t('rendererNext.kb.addAllow', '加白')} onClick={() => void glossaryAction('allow', row)} />
                  : <SharedButton size="sm" role="ghost" label={t('rendererNext.kb.removeAllow', '取消加白')} onClick={() => void glossaryAction('removeAllow', row)} />}
                <SharedButton size="sm" role="ghost" label={t('rendererNext.kb.changeWriting', '修改写法')} onClick={() => { setRename(row); setRenameValue(row.correct); }} />
              </>}
              {row.quoted && <span role="note">{t('rendererNext.kb.quotedReadOnly', '引例只读')}</span>}
            </div>
          </article>)}
        </div>
      </SideCard>}
    <footer className="kb-panel-footer">
      <SharedButton role="secondary" icon="wand" attrs={{ 'data-kb-correction-generate': true }} label={t('rendererNext.kb.generateClean', '生成清理版')} loading={busy === 'apply'} disabled={!rows.length || !apply?.run?.runId && summary.selected === 0} onClick={() => void generate()} />
      <SharedButton role="ghost" icon="save" attrs={{ 'data-kb-correction-save': true }} label={t('rendererNext.kb.saveClean', '另存去重')} loading={busy === 'save'} disabled={!apply?.cleanedText} onClick={() => void save()} />
      <SharedButton role="ghost" icon="history" attrs={{ 'data-kb-correction-revert': true }} label={t('rendererNext.kb.revertRun', '回滚')} loading={busy === 'revert'} disabled={!apply?.run?.runId} onClick={() => void revert()} />
    </footer>
    {rename && <ContactsDialog title={t('rendererNext.kb.changeWriting', '修改写法')} initialFocus="#kb-correction-rename" onClose={() => setRename(null)}
      footer={<>
        <SharedButton role="ghost" label={t('common.cancel', '取消')} onClick={() => setRename(null)} />
        <SharedButton role="primary" label={t('common.save', '保存')} onClick={() => {
          const row = rename; setRename(null);
          if (row) void (async () => {
            setBusy(row.entryRef);
            try { await updateGlossary(row.entryRef, { correct: renameValue }, scope); await runScan(); }
            catch (cause) { setWarning(cause instanceof Error ? cause.message : String(cause)); }
            finally { setBusy(''); }
          })();
        }} />
      </>}>
      <SharedField id="kb-correction-rename" value={renameValue} onChange={setRenameValue} ariaLabel={t('rendererNext.kb.correctWriting', '规范写法')} />
    </ContactsDialog>}
  </section>;
}
