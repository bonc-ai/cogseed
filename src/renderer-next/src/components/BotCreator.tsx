import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AvatarPicker, loadAvatarCatalog, portraitAvailable, PortraitImage, useAvatarCatalog, type Portrait } from './Avatar';
import './BotCreator.css';
import { createPersonalAssistant, draftPersonalAssistant } from '../api/agents';
import { addBotToShelf, type Bot } from '../api/directory';
import type { useI18n } from '../i18n';
import { Button, Field, SharedButton } from './SharedFormControls';
import { FormModal } from './Modal';

type T = ReturnType<typeof useI18n>['t'];
type Profile = { name: string; description: string; instructions: string };
type Props = {
  t: T; account: number; generation: { current: number }; onDismiss: () => void;
} & (
  | { kind: 'personal'; onCreated: (bot: Bot, open: boolean) => void }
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

export function BotCreationForm(props: Props) {
  const { t, account, generation, onDismiss } = props;
  const personal = props.kind === 'personal';
  const prefix = personal ? 'new-bot' : 'eduseed-bot';
  const title = personal ? t('rendererNext.createBot', '新建 BOT') : props.title;
  const [profile, setProfile] = useState<Profile>({
    name: personal ? '' : props.initialName, description: '', instructions: '',
  });
  const [portrait, setPortrait] = useState<Portrait>({ icon: 'squirrel-classic', color: 'mint' });
  const [picker, setPicker] = useState<'initial' | 'loading' | 'open' | 'closed'>('initial');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState<'draft' | 'save'>();
  const [original, setOriginal] = useState<Omit<Profile, 'name'>>();
  const [suggestion, setSuggestion] = useState<string>();
  const [savedId, setSavedId] = useState<string>();
  const locked = Boolean(savedId);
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
    let id = savedId;
    try {
      if (props.kind === 'education') {
        await props.save({ name, description, instructions });
        if (current()) onDismiss();
        return;
      }
      if (!id) {
        const agent = await createPersonalAssistant({
          ...portrait, name, description: description.trim() || name, instructions: instructions.trim(),
        });
        if (!current()) return;
        id = agent.agent_id;
      }
      const bot = await addBotToShelf(id);
      if (!current()) return;
      onDismiss();
      props.onCreated(bot, true);
    } catch (error) {
      if (!current()) return;
      if (id) {
        // Persisted already. A retry may only attach this id to the shelf.
        setSavedId(id);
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
        onChange={next => preview ? setSuggestion(next) : setProfile(old => ({ ...old, [key]: next }))}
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
        <details ref={work} className="ui-accordion__item">
          <summary><span className="ui-accordion__chevron" aria-hidden="true" />
            <span className="ui-accordion__title">{t('botGuide.expand')}</span></summary>
          <div className="ui-accordion__body">
            {intro}{instructions}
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

export function BotCreator({ t, compact, accountGeneration, onCreated }: {
  compact: boolean;
  t: T; accountGeneration: { current: number }; onCreated: (bot: Bot, open: boolean) => void;
}) {
  const [account, setAccount] = useState<number>();
  const label = t('rendererNext.createBot', '新建 BOT');
  return <>
    <SharedButton label={compact ? label : t('rendererNext.sidebar.new')} iconOnly={compact} icon="plus" role="ghost"
      attrs={{ 'data-bot-create-open': '', 'aria-label': label }} onClick={() => setAccount(accountGeneration.current)} />
    {account !== undefined && account === accountGeneration.current && <BotCreationForm kind="personal" t={t}
      account={account} generation={accountGeneration} onDismiss={() => setAccount(undefined)} onCreated={onCreated} />}
  </>;
}
