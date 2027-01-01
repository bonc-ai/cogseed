import { useEffect, useRef, useState } from 'react';
import { listGraphSyncTargets, mergeGraphNodes, readGraphReview, reviewGraphRow, syncGraphToOntology, type ReviewGraph } from '../api/kbWorkflows';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { SharedButton, SharedField } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];

export function KnowledgeGraphReview({ t }: { t: T }) {
  const [open, setOpen] = useState(false);
  const [graph, setGraph] = useState<ReviewGraph | null>(null);
  const [targets, setTargets] = useState<{ id: string; title: string }[]>([]);
  const [target, setTarget] = useState('');
  const [source, setSource] = useState('');
  const [destination, setDestination] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const mounted = useRef(true);
  const lock = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const title = t('kb.workbench.math_graph_review', '审核数学知识图谱');

  const run = async (action?: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action?.();
      const [result, ontology] = await Promise.all([readGraphReview(), listGraphSyncTargets()]);
      if (!mounted.current) return;
      setGraph(result.graph);
      setTargets(ontology.targets);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const pending = (row: { status: string }) => row.status === 'candidate' || row.status === 'needs_review';
  const names = new Map(graph?.nodes.map(node => [node.nodeId, node.name]));
  const mergeOptions = (exclude: string) => [{ value: '', label: t('chat.form.required_select', '请选择') },
    ...(graph?.nodes || []).filter(node => node.nodeId !== exclude && node.status !== 'rejected')
      .map(node => ({ value: node.nodeId, label: node.name }))];
  const rows = [
    ...(graph?.nodes.filter(pending).slice(0, 20).map(node => ({
      type: 'node' as const, id: node.nodeId, text: node.name, detail: node.statement,
    })) || []),
    ...(graph?.edges.filter(pending).slice(0, 20).map(edge => ({
      type: 'edge' as const, id: edge.edgeId,
      text: (names.get(edge.fromNodeId) || edge.fromNodeId) + ' · ' + edge.relation + ' · ' + (names.get(edge.toNodeId) || edge.toNodeId),
      detail: undefined,
    })) || []),
  ];

  return <>
    <SharedButton size="sm" role="ghost" label={title} attrs={{ 'data-kb-graph-review': true }}
      onClick={() => { setOpen(true); void run(); }} />
    {open && <ContactsDialog title={title} initialFocus="[data-kb-graph-close]"
      onClose={() => { if (!busy) setOpen(false); }} footer={
        <SharedButton role="ghost" label={t('common.close', '关闭')} disabled={busy}
          attrs={{ 'data-kb-graph-close': true }} onClick={() => setOpen(false)} />
      }>
      {busy && <p role="status">{t('rendererNext.kb.working', '处理中…')}</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {graph && !rows.length && <p>{t('kb.workbench.math_graph_no_pending', '没有待审图谱项')}</p>}
      <ul>{rows.map(row => <li key={row.type + ':' + row.id}>
        <p>{row.text}</p>{row.detail && <p>{row.detail}</p>}
        <SharedButton role="secondary" label={t('kb.workbench.math_graph_approve', '通过')} disabled={busy}
          attrs={{ 'data-kb-graph-approve': row.id }}
          onClick={() => void run(() => reviewGraphRow(row.type, row.id, 'approved'))} />
        <SharedButton role="ghost" label={t('kb.workbench.math_graph_reject', '拒绝')} disabled={busy}
          attrs={{ 'data-kb-graph-reject': row.id }}
          onClick={() => void run(() => reviewGraphRow(row.type, row.id, 'rejected'))} />
      </li>)}</ul>
      {graph && graph.nodes.filter(node => node.status !== 'rejected').length > 1 && <div className="kb-toolbar">
        <SharedField kind="select" id="kb-graph-source" ariaLabel={t('rendererNext.kb.graphSource', '待合并节点')}
          options={mergeOptions(destination)} value={source} onChange={setSource} disabled={busy} />
        <SharedField kind="select" id="kb-graph-destination" ariaLabel={t('rendererNext.kb.graphTarget', '合并到的节点')}
          options={mergeOptions(source)} value={destination} onChange={setDestination} disabled={busy} />
        <SharedButton role="secondary" label={t('rendererNext.kb.graphMerge', '合并节点')} attrs={{ 'data-kb-graph-merge': true }} disabled={busy || !source || !destination}
          onClick={() => void run(async () => {
            await mergeGraphNodes(source, destination);
            if (mounted.current) { setSource(''); setDestination(''); }
          })} />
      </div>}
      {graph?.nodes.some(node => node.status === 'approved') && targets.length > 0 && <div className="kb-toolbar">
        <SharedField kind="select" id="kb-graph-ontology" ariaLabel={t('rendererNext.kb.graphOntology', '目标本体')}
          value={target} onChange={setTarget} disabled={busy}
          options={[{ value: '', label: t('chat.form.required_select', '请选择') }, ...targets.map(row => ({ value: row.id, label: row.title }))]} />
        <SharedButton role="secondary" label={t('kb.workbench.math_graph_review_sync', '同步到本体')}
          attrs={{ 'data-kb-graph-sync': true }} disabled={busy || !target} onClick={() => void run(async () => {
            const receipt = await syncGraphToOntology(target);
            if (mounted.current) setNotice(t('rendererNext.kb.graphSynced', '已同步 {count} 个节点', { count: receipt.synced }));
          })} />
      </div>}
    </ContactsDialog>}
  </>;
}
