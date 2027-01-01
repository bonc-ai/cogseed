import { pickWorkspaceDirectory } from '../api/spaces';
import { useEffect, useRef, useState } from 'react';
import { invokeContract } from '../api/bridge';
import { z } from 'zod';
import type { Bot } from '../api/directory';
import type { useI18n } from '../i18n';
import { Avatar, brandAvatar } from './Avatar';
import { BotCreator } from './BotCreator';
import { FormModal } from './Modal';
import { Icon } from './Icon';
import type { DirectoryAction } from './DirectoryMenu';
import type { MouseEvent } from 'react';

type T = ReturnType<typeof useI18n>['t'];

export function CogSeedHome({ t, onStart, onTasks }: {
  t: T; onStart: (text: string) => void; onTasks: () => void;
}) {
  const [text, setText] = useState('');
  const hour = new Date().getHours();
  const greeting = hour < 12 ? t('home.morning', '早上好') : hour < 18 ? t('home.afternoon', '下午好') : t('home.evening', '晚上好');
  return <section className="cogseed-home">
    <div className="cogseed-home-content">
      <img src={brandAvatar} alt="" />
      <h1>{greeting}</h1>
      <form onSubmit={event => { event.preventDefault(); if (text.trim()) onStart(text.trim()); }}>
        <textarea value={text} onChange={event => setText(event.target.value)}
          placeholder={t('home.ask', '有什么事交给 CogSeed？')} aria-label={t('home.ask', '有什么事交给 CogSeed？')} />
        <button type="submit" disabled={!text.trim()} aria-label={t('common.send', '发送')}>↑</button>
      </form>
      <button className="cogseed-home-tasks" type="button" onClick={onTasks}>
        <Icon name="activity" /><span className="cogseed-home-task-label">{t('home.myItems', '我的事项')}</span><span>›</span>
      </button>

    </div>
  </section>;
}

const groupsContract = {
  channel: 'main_bot.list',
  result: z.object({ sessions: z.array(z.object({
    cid: z.string(), title: z.string(), group: z.boolean().optional(), purpose: z.string().optional(), archived: z.boolean().optional(),
  })) }),
};
type BotGroup = z.output<typeof groupsContract.result>['sessions'][number];

export function BotGroups({ t, generation, revision, active, onOpen, menu, onChanged }: {
  t: T; generation: { current: number }; revision: number; active?: string; onOpen: (cid: string, details?: boolean) => void;
  menu: (event: MouseEvent, actions: DirectoryAction[]) => void; onChanged: () => void;
}) {
  const [groups, setGroups] = useState<BotGroup[]>([]);
  useEffect(() => {
    let live = true;
    const account = generation.current;
    void invokeContract(groupsContract, {}).then(result => {
      if (live && account === generation.current) setGroups(result.sessions.filter(row => row.group));
    }).catch(() => {});
    return () => { live = false; };
  }, [generation, revision]);
  async function archive(cid: string, archived: boolean) {
    try {
      await invokeContract({ channel: 'main_bot.group_archive', result: z.object({ ok: z.literal(true) }) }, { cid, archived });
      onChanged();
    } catch { /* Keep the group visible if archiving fails. */ }
  }
  const visible = groups.filter(row => !row.archived);
  const archived = groups.filter(row => row.archived);
  if (!groups.length) return null;
  return <section className="bot-groups" aria-label={t('home.groups', '群组')}>
    <h2>{t('home.groups', '群组')}</h2>
    {visible.map(group => <button key={group.cid} type="button" className="bot-group-entry"
      aria-current={active === group.cid ? 'page' : undefined} onClick={() => onOpen(group.cid)}
      onContextMenu={event => menu(event, [
        { label: t('home.groupSettings', '群详情'), run: () => onOpen(group.cid, true) },
        { label: t('home.archiveGroup', '归档这个群'), run: () => {
          if (window.confirm(t('home.archiveGroupConfirm', '归档后群将从列表收起，历史记录会保留。是否继续？'))) void archive(group.cid, true);
        } },
      ])}>
      <span className="bot-group-icon"><Icon name="users" /></span>
      <span><strong>{group.title}</strong>{group.purpose && <small>{group.purpose}</small>}</span>
    </button>)}
    {archived.length > 0 && <details className="hidden-bot-list"><summary>{t('home.archivedGroups', '已归档的群')} · {archived.length}</summary>
      {archived.map(group => <button type="button" key={group.cid} onClick={() => void archive(group.cid, false)}>
        {group.title} · {t('home.restoreGroup', '恢复群')}</button>)}
    </details>}
  </section>;
}

export function CreateMenu({ t, generation, bots, onCreated, onGroup }: {
  t: T; generation: { current: number }; bots: Bot[];
  onCreated: (bot: Bot, open: boolean) => void; onGroup: (cid: string) => void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [group, setGroup] = useState(false);
  const [members, setMembers] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [directory, setDirectory] = useState('');
  const [owner, setOwner] = useState('commander');
  const [purpose, setPurpose] = useState('');
  const [groups, setGroups] = useState<BotGroup[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!group) return;
    let live = true;
    const account = generation.current;
    void invokeContract(groupsContract, {}).then(result => {
      if (live && account === generation.current) setGroups(result.sessions.filter(row => row.group));
    }).catch(() => {});
    return () => { live = false; };
  }, [group, generation]);
  function closeMenu() { if (menu.current) menu.current.open = false; }
  async function createGroup() {
    if (busy || members.length < 1 || !title.trim()) return;
    const account = generation.current;
    setBusy(true);
    setError('');
    try {
      const result = await invokeContract({
        channel: 'main_bot.create',
        result: z.object({ conversation: z.object({ conversation_id: z.string() }) }),
      }, { title: title.trim(), purpose: purpose.trim(), spaceId: '', members, directory, owner: members.includes(owner) ? owner : 'commander' });
      if (generation.current !== account) return;
      setGroup(false);
      setTitle('');
      setPurpose(''); setOwner('commander'); setDirectory('');
      setMembers([]);
      onGroup(result.conversation.conversation_id);
    } catch { setError(t('common.error', '操作失败')); }
    finally { setBusy(false); }
  }
  return <>
    <details className="bot-create-menu" ref={menu}>
      <summary aria-label={t('home.create', '新建')} title={t('home.create', '新建')}>＋</summary>
      <div className="bot-create-menu-items">
        <BotCreator t={t} accountGeneration={generation} onCreated={onCreated} textTrigger onOpen={closeMenu} />
        <button type="button" onClick={() => { closeMenu(); setError(''); setGroup(true); }}>
          {t('home.createGroup', '建群')}
        </button>
      </div>
    </details>
    {group && <FormModal title={t('home.newGroup', '新建群')} compact={false}
      closeLabel={t('common.close')} cancelLabel={t('common.cancel')}
      submitLabel={t('home.createGroup', '建群')} submitMarker="create-bot-group" busy={busy} locked={busy}
      submitDisabled={members.length < 1 || !title.trim()} feedback={error} initialFocus="input"
      onDismiss={() => setGroup(false)} onSubmit={() => void createGroup()}>
      <div className="group-create-fields">
        {groups.length > 0 && <label>{t('home.reuseGroup', '沿用已有群的设置创建')}
          <select defaultValue="" onChange={event => {
            const cid = event.target.value;
            if (!cid) { setMembers([]); return; }
            void invokeContract({ channel: 'main_bot.roster', result: z.object({ ids: z.array(z.string()) }) }, { cid })
              .then(result => setMembers(result.ids)).catch(() => setError(t('common.error', '操作失败')));
          }}>
            <option value="">{t('home.freshGroup', '不沿用，自行选择成员')}</option>
            {groups.map(row => <option key={row.cid} value={row.cid}>{row.title}</option>)}
          </select>
        </label>}
        <label>{t('home.groupName', '群名')}
          <input value={title} maxLength={100} placeholder={t('home.groupNameHint', '按用途命名，例如「日报协作组」')}
            onChange={event => setTitle(event.target.value)} />
        </label>
        <label>{t('home.groupPurpose', '职责')}
          <input value={purpose} maxLength={500} placeholder={t('home.groupPurposeHint', '用一句话描述这个群负责什么')}
            onChange={event => setPurpose(event.target.value)} />
        </label>
        <label>{t('home.workingDirectory', '工作目录（可选）')}
          <div className="bot-directory-picker">
            <input readOnly value={directory} placeholder={t('home.directoryDefault', '留空使用默认工作目录')} />
            <button type="button" disabled={busy} onClick={() => {
              if (directory) return setDirectory('');
              const account = generation.current;
              void pickWorkspaceDirectory(t('input.dir.pick', '选择目录')).then(path => {
                if (path && account === generation.current) setDirectory(path);
              }).catch(() => setError(t('common.error', '操作失败')));
            }}>{directory ? '清除' : t('input.dir.pick', '选择目录')}</button>
          </div>
        </label>
        <label>群主
          <select value={members.includes(owner) ? owner : 'commander'} onChange={e => setOwner(e.target.value)}>
            <option value="commander">CogSeed</option>
            {members.map(id => <option key={id} value={id}>{bots.find(b => b.agent_id === id)?.name || id}</option>)}
          </select>
        </label>
        <div className="group-create-label">{t('home.groupMembersLabel', '成员')}</div>
        <div className="group-create-members">
          <div className="group-create-main"><img src={brandAvatar} alt="" /><span><strong>CogSeed</strong>
            <small>{t('mainBot.subtitle', '主助手')}</small></span></div>
          {bots.filter(bot => bot.enabled !== false).map(bot => <label className="group-create-member" key={bot.agent_id}>
            <input type="checkbox" checked={members.includes(bot.agent_id)}
              disabled={busy || (members.length >= 19 && !members.includes(bot.agent_id))}
              onChange={event => setMembers(old => event.target.checked ? [...old, bot.agent_id] : old.filter(id => id !== bot.agent_id))} />
            <Avatar identity={bot} size={30} catalogLoaded />
            <span><strong>{bot.name}</strong>{bot.description && <small>{bot.description}</small>}</span>
          </label>)}
        </div>
        <p className="group-create-note">{t('home.groupNote', '助手在群中共用自身的技能和记忆，每个群的对话独立保存。')}</p>
      </div>
    </FormModal>}
  </>;
}
