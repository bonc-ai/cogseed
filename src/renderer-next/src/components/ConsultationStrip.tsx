import { useCallback, useEffect, useRef, useState } from 'react';
import { answerConsultation, listConsultations, type A2AConsultation, type A2AConsultationDecision } from '../api/a2a';
import type { useI18n } from '../i18n';
import { consultationDeliveryKey, consultationDeliveryLabelKey, isPendingConsultation } from './consultationState';
import { Button, SharedField } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];

/** Receiver-side private decision strip for A2A consultations (D-7/R-11).
 * This is a decision surface above the composer, not transcript content. */
export function ConsultationStrip({ conversationId, t, accountGeneration }: {
  conversationId: string; t: T; accountGeneration: { current: number };
}) {
  const [rows, setRows] = useState<A2AConsultation[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [revising, setRevising] = useState('');
  const [revisedText, setRevisedText] = useState('');
  const request = useRef(0);
  const mounted = useRef(false);
  const answerLock = useRef(false);

  const load = useCallback(async () => {
    const serial = ++request.current;
    const account = accountGeneration.current;
    setLoading(true);
    try {
      const next = await listConsultations(conversationId);
      if (!mounted.current || serial !== request.current || account !== accountGeneration.current) return;
      setRows(next);
      setError('');
    } catch (cause) {
      if (mounted.current && serial === request.current && account === accountGeneration.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (mounted.current && serial === request.current && account === accountGeneration.current) setLoading(false);
    }
  }, [accountGeneration, conversationId]);

  useEffect(() => {
    mounted.current = true;
    setRows([]);
    setRevising('');
    setRevisedText('');
    setError('');
    void load();
    const off = window.cogseed?.onPushEvent?.('a2a:consultation', (notice) => {
      if (notice?.conversationId !== conversationId) return;
      void load();
    });
    return () => {
      mounted.current = false;
      request.current += 1;
      off?.();
    };
  }, [conversationId, load]);

  async function answer(row: A2AConsultation, decision: A2AConsultationDecision, text?: string) {
    if (answerLock.current || busyId) return;
    if (decision === 'revise' && !text?.trim()) return;
    const account = accountGeneration.current;
    answerLock.current = true;
    setBusyId(row.id);
    setError('');
    try {
      await answerConsultation(row.id, decision, text);
      if (mounted.current && account === accountGeneration.current) {
        setRevising('');
        setRevisedText('');
        await load();
      }
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      answerLock.current = false;
      if (mounted.current && account === accountGeneration.current) setBusyId('');
    }
  }

  const visible = rows.filter(isPendingConsultation);
  if (!visible.length && !loading && !error) return null;
  return <section className="run-center-section" aria-live="polite" data-a2a-consultation-strip>
    {loading && !rows.length && <p className="state-row" role="status">{t('common.loading', 'Loading…')}</p>}
    {error && <p className="plugin-install-error" role="alert" data-a2a-consultation-error>
      {t('a2a.consultation.answer_failed', '没能记录这次决定，请重试。')}
    </p>}
    {visible.map(row => {
      const decided = row.state !== 'pending';
      const busy = busyId === row.id;
      const editing = revising === row.id;
      return <article key={row.id} className="run-center-section" data-consult-card={row.id} data-consult-state={row.state}>
        <h3>{t('a2a.consultation.title', '助理在等你决定')}</h3>
        {row.peerName && <p className="plugin-meta">{t('a2a.consultation.from', '来自 {name}', { name: row.peerName })}</p>}
        <p className="plugin-meta">{t('a2a.consultation.question', '对方的问题')}</p>
        <p data-a2a-consultation-question>{row.question}</p>
        <p className="plugin-meta">{t('a2a.consultation.proposed', '准备这样回复')}</p>
        <p data-a2a-consultation-proposed>{row.finalReply || row.proposedReply}</p>
        {row.creationError && !decided && <p role="status" data-a2a-consultation-creation-failed>
          {t('a2a.consultation.creation_failed', '拟答复未能生成，请填写答复或选择不答。')}
        </p>}
        {decided && row.delivery && row.delivery.state !== 'sent' && <p role="status" data-a2a-consultation-delivery={consultationDeliveryKey(row)}>
          {t(consultationDeliveryLabelKey(row), consultationDeliveryLabelKey(row).endsWith('uncertain')
            ? '发送结果待核实，未自动重发' : consultationDeliveryLabelKey(row).endsWith('failed')
              ? '答复未送达，可重试原答复' : '正在发送答复')}
        </p>}
        {!decided && <div className="run-center-actions">
          {!row.creationError && <Button size="sm" role="primary" label={t('a2a.consultation.approve', '同意')}
            disabled={Boolean(busyId)} loading={busy} attrs={{ 'data-consult-approve': row.id }}
            onClick={() => void answer(row, 'approve')} />}
          <Button size="sm" label={t('a2a.consultation.revise', '改口径')} disabled={Boolean(busyId)}
            attrs={{ 'data-consult-revise': row.id }} onClick={() => { setRevising(row.id); setRevisedText(row.proposedReply); }} />
          <Button size="sm" role="danger" label={t('a2a.consultation.decline', '不答')} disabled={Boolean(busyId)}
            attrs={{ 'data-consult-decline': row.id }} onClick={() => void answer(row, 'decline')} />
        </div>}
        {editing && !decided && <div className="run-center-section">
          <label>{t('a2a.consultation.revise_prompt', '改成怎么回复')}
            <SharedField id={`a2a-consultation-revise-${row.id}`} kind="textarea" value={revisedText}
              disabled={Boolean(busyId)} attrs={{ rows: 3, maxlength: 4000, 'data-a2a-consultation-revised-text': '' }}
              onChange={setRevisedText}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  if (!busyId && revisedText.trim()) void answer(row, 'revise', revisedText.trim());
                }
              }} />
          </label>
          <Button size="sm" role="primary" loading={busy} disabled={!revisedText.trim() || Boolean(busyId)}
            label={t('a2a.consultation.revise', '改口径')} attrs={{ 'data-consult-revise-submit': row.id }}
            onClick={() => void answer(row, 'revise', revisedText.trim())} />
          <Button size="sm" label={t('common.cancel', '取消')} disabled={busy}
            onClick={() => { setRevising(''); setRevisedText(''); }} />
        </div>}
        {decided && row.delivery?.state === 'failed' && <div className="run-center-actions">
          <Button size="sm" role="primary" label={t('common.retry', '重试')} loading={busy} disabled={Boolean(busyId)}
            attrs={{ 'data-consult-retry': row.id }}
            onClick={() => void answer(row, row.state === 'revised' ? 'revise' : 'approve', row.finalReply)} />
        </div>}
      </article>;
    })}
  </section>;
}
