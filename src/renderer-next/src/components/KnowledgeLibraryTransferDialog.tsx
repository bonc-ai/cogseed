import { useEffect, useMemo, useState } from 'react';
import { readKbTree, type KbNode } from '../api/kb';
import type { SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Checkbox, SharedButton, SharedField } from './SharedFormControls';
import { SharedEmptyState, SharedSegments } from './SharedPageParts';
import { DirectoryTree } from './KnowledgeBaseDirectory';
import { listEntries } from './KnowledgeFileList';

type T = ReturnType<typeof useI18n>['t'];
type TransferMode = 'copy' | 'move';
type DialogKind = 'entries' | 'library';
export type SourceSelection = { label: string; spaceId?: string };

function filesIn(nodes: KbNode[], dir: string): KbNode[] {
  const find = (items: KbNode[]): KbNode | undefined => {
    for (const node of items) {
      if (node.path === dir) return node;
      const child = node.children ? find(node.children) : undefined;
      if (child) return child;
    }
  };
  const root = dir ? find(nodes) : { path: '', type: 'dir' as const, name: '', children: nodes };
  return listEntries(root?.children ?? [], '', 'name', true);
}

export function KnowledgeLibraryTransferDialog({ t, busy, error, destinationLabel, destinationIsPersonal, destinationSpaceId,
  spaces, onClose, onTransfer, onMigrate }: {
  t: T; busy: boolean; error: string; destinationLabel: string; destinationIsPersonal: boolean;
  destinationSpaceId?: string; spaces: SpaceItem[]; onClose: () => void;
  onTransfer: (input: { mode: TransferMode; source: SourceSelection; paths: string[] }) => void;
  onMigrate: (input: { from: string; to: string }) => void;
}) {
  const [kind, setKind] = useState<DialogKind>('entries');
  const [mode, setMode] = useState<TransferMode>('copy');
  const [sourceId, setSourceId] = useState('');
  const [sourceTree, setSourceTree] = useState<KbNode[]>([]);
  const [sourceDir, setSourceDir] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [moveConfirm, setMoveConfirm] = useState(false);
  const [migrationFrom, setMigrationFrom] = useState('');
  const [migrationTo, setMigrationTo] = useState('');
  const personalLabel = t('kb.workbench.group_personal', '个人知识库');
  const libraryOptions = useMemo(() => [
    { value: 'personal:', label: destinationIsPersonal ? `${personalLabel} · ${destinationLabel}` : personalLabel },
    ...spaces.filter(space => space.space_id !== destinationSpaceId)
      .map(space => ({ value: `space:${space.space_id}`, label: space.name })),
  ], [destinationIsPersonal, destinationSpaceId, personalLabel, spaces]);

  useEffect(() => {
    const spaceId = sourceId.startsWith('space:') ? sourceId.slice(6) : undefined;
    let current = true;
    setSourceTree([]);
    setSourceDir('');
    setSelected([]);
    readKbTree(spaceId).then(tree => { if (current) setSourceTree(tree); }).catch(() => { if (current) setSourceTree([]); });
    return () => { current = false; };
  }, [sourceId]);

  const source = sourceId.startsWith('space:')
    ? { label: libraryOptions.find(item => item.value === sourceId)?.label || '', spaceId: sourceId.slice(6) }
    : { label: personalLabel };
  const sourceLabel = sourceId ? libraryOptions.find(item => item.value === sourceId)?.label || '' : '';
  const dirOptions = useMemo(() => {
    const rows: Array<{ value: string; label: string }> = [{ value: '', label: t('rendererNext.kb.personal', '个人库') }];
    const visit = (nodes: KbNode[]) => nodes.forEach(node => {
      if (node.type === 'dir' && node.path !== 'external') {
        rows.push({ value: node.path, label: `${node.path.includes('/') ? '  ' : ''}${node.name}` });
        visit(node.children ?? []);
      }
    });
    visit(sourceTree);
    return rows;
  }, [sourceTree, t]);
  const files = useMemo(() => filesIn(sourceTree, sourceDir), [sourceDir, sourceTree]);
  const personalDirs = useMemo(() => {
    const rows: Array<{ value: string; label: string }> = [];
    const visit = (nodes: KbNode[]) => nodes.forEach(node => {
      if (node.type === 'dir' && node.path !== 'external' && !node.path.includes('/')) {
        rows.push({ value: node.path, label: node.name });
      }
    });
    visit(sourceTree);
    return rows;
  }, [sourceTree]);

  const submitTransfer = () => {
    if (!sourceId || !selected.length) return;
    if (mode === 'move' && !moveConfirm) { setMoveConfirm(true); return; }
    onTransfer({ mode, source, paths: selected });
  };
  const submitMigration = () => {
    if (migrationFrom && migrationTo && migrationFrom !== migrationTo) onMigrate({ from: migrationFrom, to: migrationTo });
  };

  return <ContactsDialog title={t('rendererNext.kb.transferTitle', '跨库导入')}
    description={t('rendererNext.kb.targetDir', '目标目录：{path}', { path: destinationLabel })}
    initialFocus="[data-kb-transfer-close]" onClose={onClose} closeLabel={t('common.close', '关闭')}
    footer={<>
      <SharedButton role="secondary" attrs={{ 'data-kb-transfer-close': true }} disabled={busy}
        onClick={onClose} label={t('common.cancel', '取消')} />
      {kind === 'entries' ? <SharedButton role="primary" attrs={{ 'data-kb-transfer-submit': true }}
        disabled={busy || !sourceId || !selected.length}
        onClick={submitTransfer}
        label={busy ? t('rendererNext.kb.working', '正在处理…')
          : moveConfirm ? t('rendererNext.kb.transferConfirmMove', '确认移动')
            : mode === 'move' ? t('rendererNext.kb.transferMove', '移动') : t('rendererNext.kb.transferCopy', '复制')} />
        : <SharedButton role="primary" attrs={{ 'data-kb-migrate-submit': true }} disabled={busy || !migrationFrom || !migrationTo || migrationFrom === migrationTo}
          onClick={submitMigration}
          label={busy ? t('rendererNext.kb.working', '正在处理…') : t('rendererNext.kb.migrateConfirm', '开始迁移')} />}
    </>}>
    <div className="kb-transfer" data-kb-transfer-dialog>
      <SharedSegments label={t('rendererNext.kb.transferTitle', '跨库导入')} value={kind}
        className="kb-transfer-kind" onChange={value => { setKind(value); setMoveConfirm(false); }} items={[
          { value: 'entries', label: t('rendererNext.kb.transferEntries', '选择文件') },
          ...(destinationIsPersonal ? [{ value: 'library' as const, label: t('rendererNext.kb.migrateTitle', '整库迁移') }] : []),
        ]} />
      {kind === 'entries' ? <div className="kb-transfer-grid">
        <SharedSegments label={t('rendererNext.kb.transferSource', '来源库')} value={mode}
          className="kb-transfer-mode" onChange={value => { setMode(value); setMoveConfirm(false); }} items={[
            { value: 'copy', label: t('rendererNext.kb.transferCopy', '复制') },
            { value: 'move', label: t('rendererNext.kb.transferMove', '移动') },
          ]} />
        <div>
          <label htmlFor="kb-transfer-source">{t('rendererNext.kb.transferSource', '来源库')}</label>
          <SharedField id="kb-transfer-source" kind="select" ariaLabel={t('rendererNext.kb.transferSource', '来源库')}
            attrs={{ 'data-kb-transfer-source': true }} value={sourceId} onChange={setSourceId} disabled={busy}
            options={[{ value: '', label: t('rendererNext.kb.chooseLibrary', '选择知识库') }, ...libraryOptions]} />
          <div className="kb-transfer-tree" data-kb-transfer-tree>
            <DirectoryTree nodes={sourceTree} current={sourceDir} label={sourceLabel || personalLabel}
              query="" onSelect={path => setSourceDir(path)} />
            {!sourceTree.length && <SharedEmptyState title={t('rendererNext.kb.transferNoFiles', '该知识库暂无可选文件')} />}
          </div>
        </div>
        <div>
          <label htmlFor="kb-transfer-dir">{t('rendererNext.kb.transferEntries', '选择文件')}</label>
          <SharedField id="kb-transfer-dir" kind="select" ariaLabel={t('rendererNext.kb.transferSource', '来源目录')}
            attrs={{ 'data-kb-transfer-dir': true }} value={sourceDir} onChange={value => { setSourceDir(value); setSelected([]); }}
            disabled={busy} options={dirOptions} />
          <div className="kb-transfer-files" data-kb-transfer-files>
            {!files.length && <SharedEmptyState title={t('rendererNext.kb.transferNoFiles', '该知识库暂无可选文件')} />}
            {files.map((node, index) => <label key={node.path} className="kb-transfer-file" data-kb-transfer-file={node.path}>
              <Checkbox id={`kb-transfer-entry-${index}`} label={node.path} value={selected.includes(node.path)}
                onChange={checked => setSelected(current => checked
                  ? [...current, node.path] : current.filter(path => path !== node.path))} />
              <span>{node.name}</span>
            </label>)}
          </div>
          <p data-kb-transfer-count={selected.length}>
            {t('rendererNext.kb.transferSelected', '已选 {count} 个文件', { count: selected.length })}
          </p>
          {mode === 'move' && moveConfirm && <p role="alert" data-kb-transfer-move-warning>
            {t('rendererNext.kb.transferMoveWarning', '移动会从来源库移除原文件。')}</p>}
        </div>
      </div> : <div className="kb-dialog-form" data-kb-migrate-dialog>
        <p>{t('rendererNext.kb.migrateFrom', '来源库')}</p>
        <div className="kb-migrate-options" role="group" aria-label={t('rendererNext.kb.migrateFrom', '来源库')}>
          {personalDirs.map(item => <SharedButton key={item.value} role={migrationFrom === item.value ? 'primary' : 'ghost'}
            label={item.label} attrs={{ 'data-kb-migrate-from': item.value, 'aria-pressed': String(migrationFrom === item.value) }}
            disabled={busy} onClick={() => { setMigrationFrom(item.value); if (item.value === migrationTo) setMigrationTo(''); }} />)}
        </div>
        <p>{t('rendererNext.kb.migrateTo', '目标库')}</p>
        <div className="kb-migrate-options" role="group" aria-label={t('rendererNext.kb.migrateTo', '目标库')}>
          {personalDirs.filter(item => item.value !== migrationFrom).map(item => <SharedButton key={item.value}
            role={migrationTo === item.value ? 'primary' : 'ghost'} label={item.label}
            attrs={{ 'data-kb-migrate-to': item.value, 'aria-pressed': String(migrationTo === item.value) }}
            disabled={busy} onClick={() => setMigrationTo(item.value)} />)}
        </div>
        <p role="note" data-kb-migrate-warning>{t('rendererNext.kb.migrateWarning', '内容会被复制，源库保留。')}</p>
      </div>}
      {error && <p className="plugin-install-error" role="alert" data-kb-transfer-error>{error}</p>}
    </div>
  </ContactsDialog>;
}
