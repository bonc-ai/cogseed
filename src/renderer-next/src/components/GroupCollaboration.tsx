import { useEffect, useState } from 'react';
import { z } from 'zod';
import { invokeContract } from '../api/bridge';
import { accessBoard } from '../api/groups';
import type { Bot } from '../api/directory';
import type { useI18n } from '../i18n';
import { Avatar } from './Avatar';
import { ContactsDialog } from './ContactsDialog';
import { FormModal } from './Modal';
import { Button, Checkbox, SharedField } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];

const createContract = {
  channel: 'main_bot.create',
  result: z.object({ conversation: z.object({ conversation_id: z.string().min(1) }) }),
};

/** Convert the current private assistant conversation into a Main BOT group.
 * The original assistant is kept as a locked member; the host preserves a
 * bounded context brief in the new group and records a source link back to
 * the untouched private conversation. */
export function ConvertToGroupDialog({ t, sourceCid, sourceTitle, owner, bots, onClose, onCreated }: {
  t: T;
  sourceCid: string;
  sourceTitle: string;
  owner: Pick<Bot, 'agent_id' | 'name' | 'icon' | 'color' | 'source'>;
  bots: Bot[];
  onClose: () => void;
  onCreated: (cid: string) => void;
}) {
  const [title, setTitle] = useState(`${owner.name}协作群`);
  const [purpose, setPurpose] = useState(t('groups.convertPurpose', '由私聊「{title}」转入', { title: sourceTitle }));
  const [members, setMembers] = useState<string[]>([owner.agent_id]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const candidates = bots.filter(bot => bot.enabled !== false && bot.agent_id !== owner.agent_id);
  const ownerBot = bots.find(bot => bot.agent_id === owner.agent_id) ?? owner as Bot;

  async function submit() {
    if (busy || !title.trim() || !members.includes(owner.agent_id)) return;
    setBusy(true);
    setError('');
    try {
      const result = await invokeContract(createContract, {
        title: title.trim(),
        purpose: purpose.trim(),
        members: [...new Set([owner.agent_id, ...members])],
        owner: 'commander',
        spaceId: '',
        sourceCid,
      });
      onCreated(result.conversation.conversation_id);
    } catch {
      setError(t('groups.createFailed', 'Check member availability and try again.'));
    } finally {
      setBusy(false);
    }
  }

  return <FormModal
    title={t('groups.convert', 'Start a group from this chat')}
    description={t('groups.isolation', 'The group gets its own space. Previous messages, files and directory permissions stay in the original space.')}
    compact={false}
    closeLabel={t('common.close', '关闭')}
    cancelLabel={t('common.cancel', '取消')}
    submitLabel={t('groups.create', 'Create group')}
    submitMarker="data-create-group"
    busy={busy}
    locked={busy}
    submitDisabled={busy || !title.trim() || !members.includes(owner.agent_id)}
    feedback={error}
    feedbackMarker="data-create-group-error"
    initialFocus="#group-name"
    onDismiss={onClose}
    onSubmit={() => void submit()}
  >
    <div className="group-create-fields">
      <div className="ui-field">
        <div className="ui-field__label-row"><label htmlFor="group-name">{t('groups.name', 'Group name')}</label></div>
        <SharedField id="group-name" value={title} disabled={busy} placeholder={t('home.groupNameHint', '按用途命名，例如「日报协作组」')}
          onChange={setTitle} attrs={{ maxLength: 100 }} />
      </div>
      <div className="ui-field">
        <div className="ui-field__label-row"><label htmlFor="group-purpose">{t('home.groupPurpose', '职责')}</label></div>
        <SharedField id="group-purpose" value={purpose} disabled={busy} placeholder={t('home.groupPurposeHint', '用一句话描述这个群负责什么')}
          onChange={setPurpose} attrs={{ maxLength: 500 }} />
      </div>
      <p className="group-create-note">{t('groups.sourceContextNote', '原助手会加入群聊；最近对话摘要会带入群聊，原私聊与文件仍保留在来源会话。')}</p>
      <div className="group-create-label">{t('groups.members', 'Choose members')}</div>
      <div className="group-create-members">
        <label className="group-create-member">
          <Checkbox id={`group-member-${owner.agent_id}`} label={ownerBot.name} value disabled
            onChange={() => undefined} />
          <Avatar identity={ownerBot} size={30} catalogLoaded />
          <span><strong>{ownerBot.name}</strong><small>{t('groups.sourceAssistant', '原私聊助手（已保留）')}</small></span>
        </label>
        {candidates.map(bot => <label className="group-create-member" key={bot.agent_id}>
          <Checkbox id={`group-member-${bot.agent_id}`} label={bot.name} value={members.includes(bot.agent_id)}
            disabled={busy} onChange={(on: boolean) => setMembers(old => on ? [...new Set([...old, bot.agent_id])] : old.filter(id => id !== bot.agent_id || id === owner.agent_id))} />
          <Avatar identity={bot} size={30} catalogLoaded />
          <span><strong>{bot.name}</strong>{bot.description && <small>{bot.description}</small>}</span>
        </label>)}
      </div>
    </div>
  </FormModal>;
}

/** Shared Markdown board for a group or topic. Saves use optimistic revision
 * checks: on conflict the latest host version is shown in a dialog while the
 * local draft stays in the editor so it can be merged before retrying. */
export function GroupBoardDialog({ cid, t, onClose }: { cid: string; t: T; onClose: () => void }) {
  const [text, setText] = useState('');
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<{ text: string; revision: number }>();

  useEffect(() => {
    let live = true;
    setLoading(true);
    void accessBoard(cid).then(result => {
      if (!live) return;
      setText(result.board.text);
      setRevision(result.board.revision);
      setLoading(false);
    }, () => {
      if (!live) return;
      setError(t('groups.readFailed', 'Could not load groups'));
      setLoading(false);
    });
    return () => { live = false; };
  }, [cid, t]);

  async function save() {
    if (saving || loading || conflict) return;
    setSaving(true);
    setError('');
    try {
      const result = await accessBoard(cid, { revision, text });
      if (result.conflict) {
        // Keep the local draft in the editor. Move the base revision forward
        // only after showing the host's newer text, so the user must merge
        // before the next save can overwrite it.
        setConflict({ text: result.board.text, revision: result.board.revision });
        return;
      }
      setText(result.board.text);
      setRevision(result.board.revision);
      onClose();
    } catch {
      setError(t('groups.boardFailed', 'Could not save. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  if (conflict) {
    return <ContactsDialog
      title={t('groups.board', 'Shared board')}
      description={t('groups.boardConflict', 'A newer version appears below. Merge the changes into your draft before saving.')}
      onClose={() => setConflict(undefined)}
      initialFocus="[data-board-conflict-close]"
      alert
      footer={<Button role="primary" label={t('common.ok', '知道了')}
        attrs={{ 'data-board-conflict-close': '' }} onClick={() => { setConflict(undefined); setRevision(conflict.revision); }} />}
    >
      <pre>{conflict.text}</pre>
    </ContactsDialog>;
  }

  return <ContactsDialog
    title={t('groups.board', 'Shared board')}
    description={t('groups.boardScope', 'Members of this conversation can edit this Markdown document.')}
    closeLabel={t('common.close', '关闭')}
    onClose={onClose}
    initialFocus="#group-board-text"
    busy={saving}
    footer={<>
      <Button role="ghost" label={t('common.cancel', '取消')} disabled={saving} onClick={onClose} />
      <Button role="primary" label={t('common.save', '保存')} attrs={{ 'data-save-board': '' }}
        loading={saving} disabled={saving || loading || Boolean(error && !text && revision === 0)} onClick={() => void save()} />
    </>}
  >
    {loading ? <p role="status">{t('common.loading', '加载中…')}</p>
      : error && !text ? <div className="plugin-install-error" role="alert" data-group-board-error>{error}</div>
        : <>
          <SharedField kind="textarea" id="group-board-text" ariaLabel={t('groups.board', 'Shared board')}
            value={text} disabled={saving} onChange={setText} attrs={{ rows: 10, maxLength: 24000 }} />
          {error && <p className="plugin-install-error" role="alert" data-group-board-error>{error}</p>}
        </>}
  </ContactsDialog>;
}
