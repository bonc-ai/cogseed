import { useLayoutEffect, useRef, useState } from 'react';
import { invokeContract } from '../api/bridge';
import type { useI18n } from '../i18n';
import {
  checkpointCapture, checkpointDiff, checkpointFork, checkpointList, checkpointRestore,
  type WorkspaceCheckpointBranch, type WorkspaceCheckpointDiff, type WorkspaceCheckpointView,
} from '../../../shared/workspace-checkpoints-contract';
import { BotDetailAction } from './BotDetailArtifacts';
import { ContactsDialog } from './ContactsDialog';

export function TaskCheckpoints({ cid, t, accountGeneration, onFork }: {
  cid: string;
  t: ReturnType<typeof useI18n>['t'];
  accountGeneration: { current: number };
  onFork: (branch: WorkspaceCheckpointBranch) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [items, setItems] = useState<WorkspaceCheckpointView[]>([]);
  const [preview, setPreview] = useState<{ item: WorkspaceCheckpointView; diff: WorkspaceCheckpointDiff }>();
  const active = useRef(true);
  const pending = useRef(false);
  const captureRequest = useRef('');
  const forkRequests = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  function perform(work: () => Promise<() => void>) {
    if (pending.current) return;
    pending.current = true;
    const generation = accountGeneration.current;
    setBusy(true);
    setError('');
    setStatus('');
    const current = () => active.current && generation === accountGeneration.current;
    void work().then(commit => { if (current()) commit(); }).catch(cause => {
      if (current()) setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => {
      pending.current = false;
      if (current()) setBusy(false);
    });
  }

  function openCheckpoints() {
    setOpen(true);
    setItems([]);
    setPreview(undefined);
    perform(async () => {
      const result = await invokeContract(checkpointList, { cid });
      return () => setItems(result.checkpoints);
    });
  }

  function capture() {
    perform(async () => {
      captureRequest.current ||= crypto.randomUUID();
      const { checkpoint } = await invokeContract(checkpointCapture, { cid, requestId: captureRequest.current });
      return () => {
        captureRequest.current = '';
        setItems(current => [checkpoint, ...current.filter(item => item.checkpointId !== checkpoint.checkpointId)]);
        setPreview(undefined);
        setStatus(t('checkpoint.saved', '已保存检查点。'));
      };
    });
  }

  function showDiff(item: WorkspaceCheckpointView) {
    setPreview(undefined);
    perform(async () => {
      const diff = await invokeContract(checkpointDiff, { cid, checkpointId: item.checkpointId });
      return () => setPreview({ item, diff });
    });
  }

  function restore() {
    if (!preview) return;
    const { item, diff } = preview;
    perform(async () => {
      const { safety } = await invokeContract(checkpointRestore, { cid, checkpointId: item.checkpointId, expectedCurrentTreeHash: diff.currentTreeHash });
      return () => {
        setItems(current => [safety, ...current.filter(row => row.checkpointId !== safety.checkpointId)]);
        setPreview(undefined);
        setStatus(t('checkpoint.restored', '工作区已恢复，恢复前状态已另存。'));
      };
    });
  }

  function fork(item: WorkspaceCheckpointView) {
    perform(async () => {
      const checkpointId = item.checkpointId;
      const requestId = forkRequests.current.get(checkpointId) || crypto.randomUUID();
      forkRequests.current.set(checkpointId, requestId);
      const branch = await invokeContract(checkpointFork, { cid, checkpointId, requestId });
      return () => {
        forkRequests.current.delete(checkpointId);
        setOpen(false);
        onFork(branch);
      };
    });
  }

  const title = t('checkpoint.title', '工作区检查点');
  return <>
    <BotDetailAction label={title} attrs={{ 'data-task-checkpoints': cid }} onClick={openCheckpoints} />
    {open && <ContactsDialog title={title} initialFocus="[data-checkpoint-capture]" onClose={() => { if (!pending.current) setOpen(false); }}
      description={t('checkpoint.description', '保存工作区文件，查看变更或恢复到选中的检查点。')}
      footer={<BotDetailAction label={t('common.close', '关闭')} disabled={busy} onClick={() => setOpen(false)} />}>
      <div data-workspace-checkpoints>
        <BotDetailAction label={t('checkpoint.capture', '保存当前检查点')} disabled={busy} attrs={{ 'data-checkpoint-capture': '' }} onClick={capture} />
        {busy && <p role="status">{t('common.loading', '加载中…')}</p>}
        {status && <p role="status" data-checkpoint-receipt>{status}</p>}
        {error && <p role="alert">{error}</p>}
        {!busy && !error && !items.length && <p className="section-empty">{t('checkpoint.empty', '暂无检查点')}</p>}
        <ul className="cognition-workspace-list">{items.map(item => <li key={item.checkpointId} data-checkpoint-id={item.checkpointId}>
          <span>{new Date(item.createdAt).toLocaleString()} · {t('checkpoint.files', '{count} 个文件有变化', { count: item.changedFiles })}</span>
          <BotDetailAction label={t('checkpoint.compare', '查看差异')} disabled={busy} attrs={{ 'data-checkpoint-compare': item.checkpointId }} onClick={() => showDiff(item)} />
        </li>)}</ul>
        {preview && <section data-checkpoint-preview>
          <p>{t('checkpoint.restore_info', '恢复会覆盖所列的工作区差异，并先保存恢复前状态。')}</p>
          <ul>{preview.diff.files.map(file => <li key={file.path}><code>{file.path}</code> · {t(`checkpoint.${file.status}`, file.status)}</li>)}</ul>
          {preview.diff.patch && <pre className="checkpoint-patch">{preview.diff.patch}</pre>}
          {preview.diff.truncated && <p>{t('checkpoint.truncated', '差异正文过长，已截取预览。')}</p>}
          <BotDetailAction label={t('checkpoint.restore', '确认恢复')} danger disabled={busy || !preview.diff.files.length}
            attrs={{ 'data-checkpoint-restore': '' }} onClick={restore} />
          <BotDetailAction label={t('checkpoint.fork', '从此处分支')} disabled={busy}
            attrs={{ 'data-checkpoint-fork': '' }} onClick={() => fork(preview.item)} />
        </section>}
      </div>
    </ContactsDialog>}
  </>;
}
