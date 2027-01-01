import { useCreationRequest } from './useCreationRequest';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AvatarPicker, loadAvatarCatalog, portraitAvailable, PortraitImage, useAvatarCatalog, type Portrait } from './Avatar';
import './BotCreator.css';
import { chatCreationDraft, type ChatCreationDraft } from '../../../shared/chat-creation-draft';
import { createPersonalAssistant, draftPersonalAssistant } from '../api/agents';
import { pickWorkspaceDirectory } from '../api/spaces';
import { addBotToShelf, type Bot } from '../api/directory';
import type { useI18n } from '../i18n';
import { Button, Field, SharedButton } from './SharedFormControls';
import { FormModal } from './Modal';

type T = ReturnType<typeof useI18n>['t'];
type Profile = { name: string; description: string; instructions: string };
type DraftProfile = Pick<ChatCreationDraft, 'name' | 'description' | 'instructions'>;
type Props = {
  t: T; account: number; generation: { current: number }; onDismiss: () => void;
} & (
  | { kind: 'personal'; draft?: DraftProfile; onCreated: (bot: Bot, open: boolean) => void }
  | { kind: 'education'; title: string; description: string; initialName: string; save: (profile: Profile) => Promise<void> }
);

const fieldErrors: Record<string, string> = {
  E_AGENT_NAME_INVALID: 'personal_bot.create_name_invalid',
  E_AGENT_NAME_TAKEN: 'agents.name_taken',
  E_AGENT_NAME_RESERVED: 'agents.name_reserved',
  E_AGENT_NAME_TOO_LONG: 'agents.name_too_long',
  E_ASSISTANT_INSTRUCTIONS_INVALID: 'personal_bot.create_instructions_invalid',
};

function creationErrorKey(error: unknown) {
  const code = (error as { code?: string })?.code;
  return (code && fieldErrors[code]) || 'personal_bot.create_failed';
}

function draftInstanceKey(props: Props) {
  if (props.kind !== 'personal') return 'education';
  return JSON.stringify([props.account, props.draft?.name, props.draft?.description, props.draft?.instructions]);
}

export function BotCreationForm(props: Props) {
  return <BotCreationFormBody key={draftInstanceKey(props)} {...props} />;
}

function BotCreationFormBody(props: Props) {
  const { t, account, generation, onDismiss } = props;
  const personal = props.kind === 'personal';
  const prefix = personal ? 'new-bot' : 'eduseed-bot';
  const title = personal ? t('rendererNext.createBot', '新建助手') : props.title;
  const [profile, setProfile] = useState<Profile>(personal && props.draft
    ? { name: props.draft.name, description: props.draft.description, instructions: props.draft.instructions }
    : { name: personal ? '' : props.initialName, description: '', instructions: '' });
  const [portrait, setPortrait] = useState<Portrait>({ icon: 'squirrel-classic', color: 'mint' });
  const [picker, setPicker] = useState<'initial' | 'loading' | 'open' | 'closed'>('initial');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState<'draft' | 'save'>();
  const [original, setOriginal] = useState<Omit<Profile, 'name'>>();
  const [suggestion, setSuggestion] = useState<string>();
  const [saved, setSaved] = useState<{ agentId: string; requestId: string }>();
  const creationRequest = useCreationRequest();
  const [directory, setDirectory] = useState('');
  const locked = Boolean(saved);
  const ready = useAvatarCatalog();
  const avatar = useRef<HTMLButtonElement>(null);
  const work = useRef<HTMLDetailsElement>(null);
  const mounted = useRef(false);
  const pending = useRef(false);
  const current = useCallback(() => mounted.current && account === generation.current, [account, generation]);
  const closePicker = useCallback(() => setPicker('closed'), []);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!personal || ready) return;
    void loadAvatarCatalog().then(ok => {
      if (current() && !ok) setFeedback(key => key || 'botGuide.avatarUnavailable');
    });
  }, [personal, current, ready]);

  async function chooseAvatar() {
    if (!current() || pending.current || locked || picker === 'loading') return;
    if (picker === 'open') return closePicker();
    if (!portraitAvailable(portrait.icon)) {
      setPicker('loading');
      await loadAvatarCatalog();
      if (!current()) return;
      if (pending.current || !portraitAvailable(portrait.icon)) {
        setPicker('initial');
        if (!pending.current) setFeedback('botGuide.avatarUnavailable');
        return;
      }
    }
    setFeedback(key => key === 'botGuide.avatarUnavailable' ? '' : key);
    setPicker('open');
  }

  function focusField(id: string) {
    requestAnimationFrame(() => { if (current()) document.getElementById(prefix + '-' + id)?.focus(); });
  }

  function apply() {
    const extra = suggestion?.trim();
    if (!extra || !current() || pending.current) return;
    const existing = profile.instructions.trim();
    const combined = existing && existing !== extra ? profile.instructions + '\n\n' + extra : extra;
    if (combined.length > 8000) { setFeedback('botGuide.tooLong'); return; }
    setOriginal({ description: profile.description, instructions: profile.instructions });
    setProfile({ ...profile, instructions: combined });
    setSuggestion(undefined);
    setFeedback('');
    focusField('instructions');
  }

  async function draft() {
    if (!current() || pending.current || locked) return;
    setFeedback('');
    if (suggestion !== undefined || original) {
      if (original) setProfile({ ...profile, ...original });
      setOriginal(undefined);
      setSuggestion(undefined);
      focusField('instructions');
      return;
    }
    if (!profile.name.trim()) {
      setFeedback('personal_bot.create_name_missing');
      focusField('name');
      return;
    }
    pending.current = true;
    setBusy('draft');
    try {
      const result = await draftPersonalAssistant({
        name: profile.name.trim(), description: profile.description.trim(), instructions: profile.instructions.trim(),
      });
      if (!current()) return;
      if (work.current) work.current.open = true;
      if (profile.instructions.trim() || profile.description.trim()) {
        setSuggestion(result.instructions);
        focusField('suggestion');
      } else {
        setOriginal({ description: profile.description, instructions: profile.instructions });
        setProfile({ ...profile, description: result.description, instructions: result.instructions });
        focusField('instructions');
      }
    } catch {
      if (current()) {
        setFeedback('botGuide.unavailable');
        focusField('draft');
      }
    } finally {
      pending.current = false;
      if (current()) setBusy(undefined);
    }
  }

  async function save(form: HTMLFormElement) {
    if (!current() || pending.current) return;
    const fields = new FormData(form);
    const name = String(fields.get('name') ?? '').trim();
    if (!name) {
      setFeedback('personal_bot.create_name_missing');
      focusField('name');
      return;
    }
    const description = String(fields.get('description') ?? '');
    const instructions = String(fields.get('instructions') ?? '');
    pending.current = true;
    setBusy('save');
    setFeedback('');
    let receipt = saved;
    try {
      if (props.kind === 'education') {
        await props.save({ name, description, instructions });
        if (current()) onDismiss();
        return;
      }
      if (!receipt) {
        const input = { ...portrait, ...(directory.trim() ? { directory: directory.trim() } : {}), name, description: description.trim() || name, instructions: instructions.trim() };
        const requestId = creationRequest(input);
        const agent = await createPersonalAssistant({ ...input, requestId });
        if (!current()) return;
        receipt = { agentId: agent.agent_id, requestId };
        // The assistant exists now. Pin its id before the second association
        // so a failed shelf write can only retry this object, never create
        // another one under the same name.
        setSaved(receipt);
      }
      const bot = await addBotToShelf(receipt.agentId, receipt.requestId);
      if (!current()) return;
      onDismiss();
      props.onCreated(bot, true);
    } catch (error) {
      if (!current()) return;
      if (receipt) {
        // Persisted already. A retry may only attach this id to the shelf.
        setSuggestion(undefined);
        setFeedback('personal_bot.create_open_failed');
      } else setFeedback(creationErrorKey(error));
    } finally {
      pending.current = false;
      if (current()) setBusy(undefined);
    }
  }

  const input = (key: keyof Profile | 'suggestion', suffix: string, label: string, placeholder?: string, hint?: string) => {
    const id = prefix + '-' + suffix;
    const preview = key === 'suggestion';
    const text = preview || key === 'instructions';
    return <div className="ui-field">
      <div className="ui-field__label-row"><label htmlFor={id}>{label}</label></div>
      <Field id={id} kind={text ? 'textarea' : undefined} placeholder={placeholder} required={key === 'name'}
        disabled={Boolean(busy)} readOnly={locked} value={preview ? suggestion ?? '' : profile[key]}
        onChange={next => {
          if (preview) return setSuggestion(next);
          // A pending suggestion and its undo snapshot belong to the exact
          // profile sent to the model. Never discard subsequent manual edits.
          setSuggestion(undefined);
          setOriginal(undefined);
          setProfile(old => ({ ...old, [key]: next }));
        }}
        attrs={{ name: preview ? undefined : key, autocomplete: key === 'name' ? 'off' : undefined,
          rows: preview ? 3 : text ? 4 : undefined, maxlength: preview ? 1000 : text ? 8000 : key === 'description' ? 200 : undefined,
          'aria-describedby': hint ? id + '-hint' : undefined }} />
      {hint && <p className="ui-field__hint" id={id + '-hint'}>{hint}</p>}
    </div>;
  };
  const name = input('name', 'name', t(personal ? 'botGuide.name' : 'personal_bot.create_name'),
    t(personal ? 'personal_bot.create_name' : 'personal_bot.template_materials_name'));
  const intro = input('description', 'intro', t(personal ? 'botGuide.purpose' : 'personal_bot.create_introduction'),
    t('personal_bot.create_intro_placeholder'));
  const instructions = input('instructions', 'instructions', t(personal ? 'botGuide.work' : 'personal_bot.create_instructions'),
    t(personal ? 'botGuide.example' : 'personal_bot.create_instructions_placeholder'),
    personal ? undefined : t('personal_bot.create_instructions_hint'));
  const submitLabel = busy ? t(busy === 'draft' ? 'botGuide.thinking' : 'personal_bot.create_busy')
    : personal ? t(locked ? 'personal_bot.create_continue' : 'botGuide.create') : title;
  return <FormModal title={title} compact={personal} description={personal ? undefined : props.description}
    closeLabel={t('common.close', '关闭')} cancelLabel={t('common.cancel', '取消')} busy={Boolean(busy)}
    locked={busy === 'save'} submitLabel={submitLabel} submitDisabled={personal && !profile.name.trim()}
    submitMarker={personal ? 'data-bot-create-submit' : 'data-eduseed-create-confirm'}
    feedbackMarker={personal ? 'data-bot-create-feedback' : undefined} feedback={feedback ? t(feedback) : ''}
    initialFocus={'#' + prefix + '-name'} onDismiss={() => {
      if (picker === 'open') { closePicker(); avatar.current?.focus(); }
      else onDismiss();
    }} onSubmit={form => void save(form)}>
    {personal ? <>
      <div className="ui-form__item"><div className="bot-creator-identity">
        <Button role="ghost" className="avatar-button" buttonRef={avatar} busy={picker === 'loading'}
          label={t(picker === 'loading' ? 'botGuide.avatarLoading' : 'avatar.change')}
          attrs={{ id: prefix + '-avatar', 'data-bot-avatar': '', 'aria-expanded': String(picker === 'open') }}
          disabled={locked || Boolean(busy)} onClick={() => void chooseAvatar()}
          leading={<PortraitImage {...portrait} size={56} />} />
        {name}
      </div></div>
      <div className="ui-form__item"><div className="ui-accordion bot-creator-work">
        <details open={props.draft ? true : undefined} ref={work} className="ui-accordion__item">
          <summary><span className="ui-accordion__chevron" aria-hidden="true" />
            <span className="ui-accordion__title">{t('botGuide.expand')}</span></summary>
          <div className="ui-accordion__body">
            {intro}{instructions}
            <div className="ui-field">
              <label htmlFor="new-bot-directory">{t('home.workingDirectory', '工作目录（可选）')}</label>
              <div className="bot-directory-picker">
                <Field id="new-bot-directory" value={directory} disabled={locked || Boolean(busy)}
                  placeholder={t('home.directoryDefault', '留空使用默认工作目录')} onChange={setDirectory} />
                <Button label={t('input.dir.pick', '选择目录')} disabled={locked || Boolean(busy)} onClick={() => {
                  void pickWorkspaceDirectory(t('input.dir.pick', '选择目录')).then(path => {
                    if (path && current()) setDirectory(path);
                  }).catch(() => { if (current()) setFeedback('rendererNext.workspaceSetup.directoryFailed'); });
                }} />
              </div>
            </div>
            <div data-bot-preview hidden={suggestion === undefined}>
              {input('suggestion', 'suggestion', t('botGuide.preview'))}
              <Button label={t('botGuide.apply')} attrs={{ 'data-bot-apply': '' }}
                disabled={Boolean(busy) || !suggestion?.trim()} onClick={apply} />
            </div>
            <Button label={t(original ? 'botGuide.undo' : suggestion === undefined ? 'botGuide.draft' : 'botGuide.discard')}
              attrs={{ id: prefix + '-draft', 'data-bot-draft': '' }} hidden={locked} disabled={Boolean(busy)} onClick={() => void draft()} />
          </div>
        </details>
      </div></div>
      {(picker === 'open' || picker === 'closed') && <AvatarPicker anchor={avatar} t={t} open={picker === 'open'}
        portrait={portrait} onChange={setPortrait} onDismiss={closePicker} />}
    </> : <>
      <div className="ui-form__item">{name}</div>
      <div className="ui-form__item">{intro}</div>
      <div className="ui-form__item">{instructions}</div>
    </>}
  </FormModal>;
}

export function BotCreator({ t, accountGeneration, onCreated, textTrigger, onOpen }: {
  t: T; accountGeneration: { current: number }; onCreated: (bot: Bot, open: boolean) => void;
  textTrigger?: boolean; onOpen?: () => void;
}) {
  const [account, setAccount] = useState<number>();
  const label = t('rendererNext.createBot', '新建助手');
  return <>
    <SharedButton label={label} iconOnly={!textTrigger} icon={textTrigger ? undefined : 'plus'} role="ghost"
      attrs={{ 'data-bot-create-open': '', 'aria-label': label }} onClick={() => {
        onOpen?.();
        setAccount(accountGeneration.current);
      }} />
    {account !== undefined && account === accountGeneration.current && <BotCreationForm kind="personal" t={t}
      account={account} generation={accountGeneration} onDismiss={() => setAccount(undefined)} onCreated={onCreated} />}
  </>;
}

export function ReviewCreation({ draft, t, onReview }: {
  draft: unknown; t: T; onReview: (draft: ChatCreationDraft) => void;
}) {
  if (!draft) return null;
  const result = chatCreationDraft.safeParse(draft);
  if (!result.success) return null;
  return <SharedButton size="sm" label={t(result.data.kind === 'assistant' ? 'groups.reviewAssistant' : 'groups.reviewSpace') + ' · ' + result.data.name}
    attrs={{ 'data-review-creation': result.data.kind }} onClick={() => onReview(result.data)} />;
}
