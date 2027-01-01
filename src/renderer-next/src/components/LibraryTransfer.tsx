import { useEffect, useState } from 'react';
import { readKbTree, type KbNode } from '../api/kb';
import type { KbBatchItem } from '../api/kbBatch';
import { listBotWorkspaces } from '../api/botWorkspaces';
import type { Bot } from '../api/directory';
import { listSpaces, type SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { Avatar, useAvatarCatalog } from './Avatar';
import { BotCreationForm } from './BotCreator';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import { SharedButton, SharedField, Checkbox } from './SharedFormControls';
import { SharedTabs } from './SharedPageParts';
import { resolveLibrarySelection } from './librarySelection';

type T = ReturnType<typeof useI18n>['t'];
export type LibraryFile = { path: string; spaceId?: string; revision?: string; kind?: 'file' | 'dir' };
export type LibraryJob = { sourceLabel?: string; files: LibraryFile[]; action: 'attach' | 'map' | 'quiz' | 'analysis' };
export type Delivery = LibraryJob & { botId: string; space: string | null; account: number };
export function LibraryActions({
  t,
  files,
  disabled,
  send,
  composer,
}: {
  t: T;
  files: LibraryFile[];
  disabled: boolean;
  send: (job: LibraryJob) => void;
  composer?: boolean;
}) {
  const buttons: [LibraryJob['action'], string][] = [
    composer ? ['analysis', 'sparkles'] : ['attach', 'send'],
    ['map', 'brain-circuit'],
    ['quiz', 'clipboard-list'],
  ];
  return (
    <div className="kb-transfer-actions">
      {buttons.map(([action, icon]) => (
        <SharedButton
          key={action}
          icon={icon}
          role={action === 'attach' ? 'primary' : 'secondary'}
          attrs={{ 'data-library-action': action }}
          label={t('libraryBot.' + action)}
          disabled={disabled || !files.length || (action === 'map' && files.length > 10)}
          onClick={() => send({ files, action })}
        />
      ))}
      {files.length > 10 && <small>{t('libraryBot.limit')}</small>}
    </div>
  );
}

export function BotDestination({
  t,
  job,
  bots,
  currentBot,
  currentSpace,
  generation,
  created,
  close,
  deliver,
}: {
  currentBot?: string;
  currentSpace?: string | null;
  t: T;
  job: LibraryJob;
  bots: Bot[];
  generation: { current: number };
  created: (bot: Bot) => void;
  close: () => void;
  deliver: (value: Delivery, spaces: SpaceItem[]) => void;
}) {
  const [account] = useState(generation.current);
  const catalogLoaded = useAvatarCatalog();
  const [showAll, setShowAll] = useState(false);
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  const [id, setId] = useState('');
  const [spaces, setSpaces] = useState<SpaceItem[]>();
  const [failed, setFailed] = useState(false);
  const space = id === currentBot ? currentSpace ?? null : null;
  const selected = bots.find((b) => b.agent_id === id && b.enabled !== false);
  useEffect(() => {
    if (!id) return;
    let active = true;
    listBotWorkspaces(id).then(
      (rows) => {
        if (active) setSpaces(rows);
      },
      () => {
        if (active) setFailed(true);
      }
    );
    return () => {
      active = false;
    };
  }, [id]);
  function select(next: string) {
    if (next === id) return;
    setSpaces(undefined);
    setFailed(false);
    setId(next);
  }
  if (creating)
    return (
      <BotCreationForm
        kind="personal"
        t={t}
        account={account}
        generation={generation}
        onDismiss={() => setCreating(false)}
        onCreated={(b) => {
          created(b);
          setQuery('');
          select(b.agent_id);
        }}
      />
    );
  const dest = spaces?.find((s) => s.space_id === space);
  const unavailable = failed || Boolean(space && spaces && !dest);
  const action = t('libraryBot.' + job.action);
  return (
    <ContactsDialog
      title={action}
      description={t('libraryBot.fileCount', undefined, { count: job.files.length })}
      initialFocus="#kb-bot-search"
      onClose={close}
      footer={
        <>
          <SharedButton role="ghost" label={t('common.cancel')} onClick={close} />
          <SharedButton
            label={selected ? action + ' · ' + selected.name : action}
            role="primary"
            attrs={{ 'data-library-confirm': true }}
            disabled={!selected || !spaces || unavailable}
            onClick={() => {
              if (selected && spaces && !unavailable && account === generation.current)
                deliver({ ...job, account, botId: id, space }, spaces);
            }}
          />
        </>
      }
    >
      {job.sourceLabel && <strong>{job.sourceLabel}</strong>}
      <ul className="kb-transfer-files" data-library-files>
        {job.files.slice(0, showAll ? undefined : 3).map(file => <li key={file.path} data-library-kind={file.kind ?? 'file'}>
          <Icon name={file.kind === 'dir' ? 'folder' : 'file'} />
          <span>{file.path}{file.kind === 'dir' ? '/' : ''}</span>
        </li>)}
      </ul>
      {job.files.length > 3 && <SharedButton role="ghost"
        label={showAll ? t('kb.workbench.collapse') : t('kb.workbench.expand')}
        onClick={() => setShowAll(!showAll)} />}
      <SharedField
        id="kb-bot-search"
        type="search"
        placeholder={t('libraryBot.searchBot')}
        value={query}
        onChange={(v) => {
          setQuery(v);
          select('');
        }}
      />
      <div className="kb-transfer-list">
        {bots
          .filter((b) => b.name.toLowerCase().includes(query.toLowerCase()))
          .map((b) => (
            <SharedButton
              key={b.agent_id}
              attrs={{ 'data-library-bot': b.agent_id }}
              label={b.name}
              leading={<Avatar identity={b} catalogLoaded={catalogLoaded} size={28} />}
              iconEnd={id === b.agent_id ? 'check' : undefined}
              pressed={id === b.agent_id}
              disabled={b.enabled === false}
              role="ghost"
              onClick={() => select(b.agent_id)}
            />
          ))}
      </div>
      <SharedButton
        role="secondary"
        icon="plus"
        label={t('rendererNext.createBot')}
        onClick={() => setCreating(true)}
      />
      {selected && (
        <p role="status">
          {unavailable
            ? t('rendererNext.workspaces.unavailable')
            : !spaces
            ? t('common.loading')
            : dest?.name || t('rendererNext.kb.defaultTarget')}
        </p>
      )}
      <p>{t(job.action === 'attach' ? 'libraryBot.draft' : 'libraryBot.submit')}</p>
    </ContactsDialog>
  );
}

export function LibraryPicker({
  t,
  spaceId,
  close,
  confirm,
}: {
  t: T;
  spaceId: string | null;
  close: () => void;
  confirm: (files: LibraryFile[]) => void;
}) {
  const [tab, setTab] = useState<'personal' | 'space'>('personal');
  const [query, setQuery] = useState('');
  const [tree, setTree] = useState<KbNode[]>();
  const [error, setError] = useState(false);
  const [libraries, setLibraries] = useState<SpaceItem[]>();
  const [libraryId, setLibraryId] = useState(spaceId);
  const [listFailed, setListFailed] = useState(false);
  useEffect(() => {
    let live = true;
    listSpaces().then(items => {
      if (!live) return;
      const available = items.filter(item => item.space_id);
      setLibraries(available);
      setLibraryId(id => available.some(item => item.space_id === id) ? id : available[0]?.space_id ?? null);
    }, () => { if (live) setListFailed(true); });
    return () => { live = false; };
  }, []);
  const scope = tab === 'space' ? (libraries ? libraryId : null) : undefined;
  const scopeKey = tab === 'space' ? 'space:' + (libraryId ?? '') : 'personal';
  const [selectedByScope, setSelectedByScope] = useState<Record<string, KbBatchItem[]>>({});
  const selected = selectedByScope[scopeKey] ?? [];
  const setSelected = (update: (items: KbBatchItem[]) => KbBatchItem[]) =>
    setSelectedByScope(previous => ({ ...previous, [scopeKey]: update(previous[scopeKey] ?? []) }));
  useEffect(() => {
    let active = true;
    setTree(undefined);
    setError(false);
    if (scope === null) return;
    readKbTree(scope).then(
      (next) => {
        if (active) setTree(next);
      },
      () => {
        if (active) setError(true);
      }
    );
    return () => {
      active = false;
    };
  }, [scope]);
  const label = t('libraryBot.pick');
  const flatten = (nodes: KbNode[]): KbNode[] =>
    nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);
  const visible = tree && flatten(tree).filter(node => node.path.toLowerCase().includes(query.trim().toLowerCase()));
  const resolution = tree && scope !== null ? resolveLibrarySelection(tree, selected, scope) : [];
  const files = resolution ?? [];
  return (
    <ContactsDialog
      title={label}
      initialFocus="#library-search"
      onClose={close}
      footer={
        <>
          <SharedButton role="ghost" label={t('common.cancel')} onClick={close} />
          <SharedButton
            role="primary"
            attrs={{ 'data-pick-confirm': true }}
            label={t('libraryBot.attach') + ' (' + files.length + ')'}
            disabled={resolution === null || !files.length}
            onClick={() => confirm(files)}
          />
        </>
      }
    >
      <SharedTabs
        label={label}
        value={tab}
        onChange={(next) => {
          if (tab === next) return;
          setTree(undefined);
          setQuery('');
          setTab(next);
        }}
        items={[
          { value: 'personal', label: t('libraryBot.personal') },
          { value: 'space', label: t('libraryBot.space') },
        ]}
      />
      {tab === 'space' && libraries?.length && libraryId ?
        <SharedField id="library-workspace" kind="select" ariaLabel={t('libraryBot.space')}
          value={libraryId} options={libraries.map(item => ({ value: item.space_id, label: item.name }))}
          onChange={id => { if (id !== libraryId) { setTree(undefined); setQuery(''); setLibraryId(id); } }} /> : null}
      <SharedField
        id="library-search"
        type="search"
        value={query}
        onChange={setQuery}
        placeholder={t('libraryBot.search')}
      />
      <div className="kb-transfer-list">
        {scope === null && !listFailed ? (
          !libraries ? t('common.loading') : t('kb.workbench.files_no_match')
        ) : scope === null || error ? (
          <p role="alert">{t('rendererNext.workspaces.unavailable')}</p>
        ) : !visible ? (
          t('common.loading')
        ) : !visible.length ? (
          t('kb.workbench.files_no_match')
        ) : (
          visible.map((node, i) => {
            const exact = selected.some(item => item.path === node.path && item.type === node.type);
            const covered = files.some(file => file.kind === 'dir'
              && (node.path === file.path || node.path.startsWith(file.path + '/')));
            const group = (file: string) =>
              file.includes('/') ? file.split('/')[0] : t(tab === 'space' ? 'libraryBot.space' : 'libraryBot.personal');
            return (
              <div key={node.type + ':' + node.path}>
                {(!i || group(node.path) !== group(visible[i - 1].path)) && <strong>{group(node.path)}</strong>}
                <label className="kb-transfer-actions">
                  <Checkbox
                    id={'library-file-' + i}
                    label={node.path}
                    value={exact || covered}
                    disabled={covered && !exact}
                    onChange={(yes) => setSelected(prev => yes
                      ? [...prev.filter(item => !(node.type === 'dir' && item.path.startsWith(node.path + '/'))
                          && !(item.path === node.path && item.type === node.type)), { path: node.path, type: node.type }]
                      : prev.filter(item => !(item.path === node.path && item.type === node.type)))}
                  />
                  <Icon name={node.type === 'dir' ? 'folder' : 'file'} />
                  <span>{node.path}{node.type === 'dir' ? '/' : ''}</span>
                </label>
              </div>
            );
          })
        )}
      </div>
      {files.length > 0 && <small>{files.map(f => (libraries?.find(item => item.space_id === f.spaceId)?.name ?? t('libraryBot.personal')) + ' / ' + f.path + (f.kind === 'dir' ? '/' : '')).join(' · ')}</small>}
    </ContactsDialog>
  );
}
