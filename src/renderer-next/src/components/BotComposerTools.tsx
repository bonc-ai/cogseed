import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  isExternalModelRecipient, listBotComposerModelsCached, modelOptionKey, openComposerVoice, rememberCliCustomModel,
  invalidateBotComposerModelCache, contextWindowForCliModel, formatContextWindow,
  type BotExecutionConfig, type BotModelRecipient,
} from '../api/composerTools';
import { MODEL_ENTRIES_CHANGED, modelSettings } from '../api/desktopSettings';
import type { Bot } from '../api/directory';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Field, SharedButton } from './SharedFormControls';
import './bot-composer-tools.css';

export type { BotExecutionConfig } from '../api/composerTools';
type T = ReturnType<typeof useI18n>['t'];
type ModelChoice = Awaited<ReturnType<typeof listBotComposerModelsCached>>[number];
type Option = { value: string; label: string };

function ComposerSelect({ label, value, options, disabled, onChange, displayName }: {
  label: string; value: string; options: Option[]; disabled: boolean; onChange: (value: string) => void; displayName?: string;
}) {
  const id = useId();
  const selectedLabel = options.find(option => option.value === value)?.label;
  return <label className="composer-chip bot-model-select">
    <span className="bot-model-field" aria-hidden="true">{displayName ?? selectedLabel}</span>
    <Icon name="chevron-down" />
    <Field kind="select" id={id} ariaLabel={label} options={options}
      attrs={{ title: displayName ? `${selectedLabel} · ${displayName}` : selectedLabel, 'aria-description': displayName }}
      disabled={disabled} value={value} onChange={onChange} />
  </label>;
}

export function useBotModelCatalog(recipient: BotModelRecipient, accountGeneration: { current: number }, visible = true) {
  const { agent_id } = recipient;
  const { kind, cli, model_args } = recipient.runtime ?? {};
  const account = accountGeneration.current;
  const source = JSON.stringify([account, agent_id, kind, cli, model_args]);
  const external = isExternalModelRecipient(recipient);
  const [loaded, setLoaded] = useState<{ source: string; options: ModelChoice[]; fallback?: boolean; status: 'loading' | 'ready' | 'error' }>();
  const [revision, setRevision] = useState(0);
  const inFlight = useRef<string | null>(null);
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    let request = 0;
    const reload = () => {
      const id = ++request;
      inFlight.current = source;
      setLoaded(previous => ({ source, status: 'loading', options: previous?.source === source ? previous.options : [] }));
      const isCurrent = () => alive && id === request && account === accountGeneration.current;
      void listBotComposerModelsCached({ agent_id, runtime: { kind, cli, model_args } }, { refresh: revision > 0, scope: source }).then(async options => {
        const fallback = isCurrent() && !external && !options.length && await modelSettings.hasConfigured();
        if (isCurrent()) {
          inFlight.current = null;
          setLoaded({ source, options, fallback, status: 'ready' });
        }
      }).catch(() => {
        if (isCurrent()) {
          inFlight.current = null;
          setLoaded(previous => ({ source, status: 'error', options: previous?.source === source ? previous.options : [] }));
        }
      });
    };
    reload();
    if (!external) window.addEventListener(MODEL_ENTRIES_CHANGED, reload);
    return () => {
      alive = false;
      window.removeEventListener(MODEL_ENTRIES_CHANGED, reload);
    };
  }, [account, accountGeneration, agent_id, cli, external, kind, model_args, revision, source, visible]);

  const catalog = loaded?.source === source ? loaded : undefined;
  const addCustom = (modelId: string) => {
    const id = modelId.trim();
    if (!external || !cli || !id) return;
    rememberCliCustomModel(cli, id);
    invalidateBotComposerModelCache();
    setLoaded(previous => {
      if (!previous || previous.source !== source) return previous;
      if (previous.options.some(option => option.model === id)) return previous;
      return { ...previous, options: [...previous.options, { model: id, label: id, reasoning: false }] };
    });
  };
  return {
    external, options: catalog?.options ?? [], status: catalog?.status ?? 'loading', fallback: catalog?.fallback,
    isPending: () => inFlight.current === source,
    retry: () => setRevision(current => current + 1),
    addCustom,
  };
}

export function BotModelPicker({ t, recipient, catalog, disabled, value, onChange, modelPolicy }: {
  t: T;
  recipient: BotModelRecipient;
  catalog: ReturnType<typeof useBotModelCatalog>;
  disabled: boolean;
  value: BotExecutionConfig | null;
  modelPolicy?: Bot['model_policy'];
  onChange: (value: BotExecutionConfig | null) => void;
}) {
  const { external, options, status } = catalog;
  const [customDraft, setCustomDraft] = useState('');
  const retry = status === 'error' ? <SharedButton role="ghost" label={t('rendererNext.retry', '重试')}
    attrs={{ 'data-bot-model-retry': '' }} onClick={catalog.retry} disabled={disabled} /> : null;
  if (modelPolicy === 'locked') return retry;
  if (status === 'ready' && !options.length && !external && catalog.fallback) return null;
  const selectedKey = value ? modelOptionKey(value) : '';
  const selected = options.find(option => modelOptionKey(option) === selectedKey);
  const configuredDefault = options.find(option => option.configuredDefault);
  const currentExternal = external ? options.find(option => option.current) : undefined;
  const label = t('composer.model.title', '模型配置');
  const defaultLabel = status === 'loading' ? t('model_chip.loading_models', '加载模型…')
    : status === 'error' ? t('cognition.source_status_failed', '读取失败')
      : external ? (recipient.runtime?.cli ? (currentExternal?.label || t('composer.model.cli_current', 'CLI 当前配置')) : t('composer.model.managed_by_agent', '由该 Agent 管理'))
        : configuredDefault ? t('composer.model.follow_default')
          : catalog.fallback ? t('agents.exec_default_model') : t('model_chip.empty_label', '未配置模型');
  const modelOptions = [
    { value: '', label: defaultLabel },
    ...options.map(option => ({ value: modelOptionKey(option), label: option.label })),
    ...(value && !selected ? [{ value: selectedKey, label: value.model }] : []),
  ];
  const efforts = status === 'ready' ? selected?.reasoningLevels ?? [] : [];
  const contextWindow = external
    ? contextWindowForCliModel(recipient.runtime?.cli, (selected ?? currentExternal)?.model ?? '', options)
    : selected?.contextWindow ?? null;
  const useCustom = () => {
    const id = customDraft.trim();
    if (!id || disabled) return;
    catalog.addCustom(id);
    onChange({ model: id });
    setCustomDraft('');
  };

  return <span className="bot-model-picker" data-bot-model-picker>
    <ComposerSelect label={label} options={modelOptions} value={selectedKey}
      displayName={!value && !modelPolicy && status === 'ready' ? configuredDefault?.label : undefined}
      disabled={disabled || status !== 'ready' || !options.length}
      onChange={key => {
        const next = options.find(option => modelOptionKey(option) === key);
        if (!key) onChange(null);
        else if (next) onChange({ model: next.model, ...(next.provider ? { provider: next.provider } : {}) });
      }} />
    {retry}
    {contextWindow !== null && <span className="bot-model-context" data-bot-model-context={contextWindow}>
      {t('chat.stats.ctxK', 'Context')} {formatContextWindow(contextWindow)}
    </span>}
    {value && efforts.length > 0 && (
      <ComposerSelect label={t('exec_config.section_effort', '思考强度')} disabled={disabled}
        value={value.effort ?? ''} options={[
          { value: '', label: t('model_effort.auto', '自动') },
          ...efforts.map(level => ({ value: level, label: t(`model_effort.${level}`, level) })),
        ]} onChange={key => {
          const effort = efforts.find(level => level === key);
          onChange({ model: value.model, ...(value.provider ? { provider: value.provider } : {}), ...(effort ? { effort } : {}) });
        }} />
    )}
    {external && recipient.runtime?.cli && status === 'ready' && <span className="bot-model-custom">
      <input className="ui-input" value={customDraft} disabled={disabled}
        aria-label={t('exec_config.cli_model_custom_ph', 'Enter a model ID (full names supported)')}
        placeholder={t('exec_config.cli_model_custom_ph', 'Enter a model ID (full names supported)')}
        onChange={event => setCustomDraft(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); useCustom(); } }} />
      <SharedButton role="ghost" size="sm" label={t('exec_config.cli_model_custom_add', 'Use')}
        disabled={disabled || !customDraft.trim()} onClick={useCustom} attrs={{ 'data-bot-model-custom-add': '' }} />
    </span>}
  </span>;
}

type VoicePhase = 'idle' | 'starting' | 'active' | 'stopping';

function voiceErrorKey(cause: unknown, stage: Exclude<VoicePhase, 'idle'>): string {
  if (stage === 'stopping') return 'chat.stt.error_finishing';
  if (stage === 'active') return 'chat.stt.error_interrupted';
  const name = cause instanceof Error ? cause.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    if (/^Win/i.test(navigator.platform)) return 'chat.stt.error_permission_windows';
    if (/^Mac/i.test(navigator.platform)) return 'chat.stt.error_permission_macos';
    return 'chat.stt.error_permission_generic';
  }
  return name === 'NotFoundError' ? 'chat.stt.error_no_mic' : 'chat.stt.error_generic';
}

export function useBotVoice({ t, scopeKey, disabled, onText }: {
  t: T;
  scopeKey: string;
  disabled: boolean;
  onText: (text: string) => void;
}) {
  const lease = useRef<ReturnType<typeof openComposerVoice> | null>(null);
  const commit = useRef(onText);
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [partial, setPartial] = useState('');
  const [feedback, setFeedback] = useState('');

  useLayoutEffect(() => { commit.current = onText; }, [onText]);
  const cancelLease = useCallback(() => {
    const current = lease.current;
    lease.current = null;
    current?.cancel();
  }, []);
  const cancel = useCallback(() => {
    cancelLease();
    setPhase('idle');
    setPartial('');
    setFeedback('');
  }, [cancelLease]);

  useLayoutEffect(() => {
    cancel();
    return cancelLease;
  }, [cancel, cancelLease, disabled, scopeKey]);

  const stop = useCallback(() => {
    if (!lease.current) return;
    setPhase('stopping');
    void lease.current.stop();
  }, []);

  useLayoutEffect(() => {
    if (phase !== 'starting' && phase !== 'active') return;
    const endCapture = phase === 'starting' ? cancel : stop;
    const stopWhenHidden = () => { if (document.hidden) endCapture(); };
    const unsubscribe = window.cogseed?.onPushEvent?.('window:hidden', endCapture);
    document.addEventListener('visibilitychange', stopWhenHidden);
    stopWhenHidden();
    return () => {
      unsubscribe?.();
      document.removeEventListener('visibilitychange', stopWhenHidden);
    };
  }, [phase, cancel, stop]);

  useEffect(() => {
    if (feedback !== 'chat.stt.empty') return;
    const timer = window.setTimeout(() => setFeedback(''), 4000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const toggle = useCallback(() => {
    if (disabled || phase === 'starting' || phase === 'stopping' || document.hidden) return;
    if (lease.current) return stop();
    setPartial('');
    setFeedback('');
    setPhase('starting');
    const active = openComposerVoice({
      onPartial: text => { if (lease.current === active) setPartial(text); },
      onFinal: text => {
        if (lease.current !== active) return;
        lease.current = null;
        setPartial('');
        setPhase('idle');
        if (text.trim()) commit.current(text);
        else setFeedback('chat.stt.empty');
      },
      onError: (cause, stage) => {
        if (lease.current !== active) return;
        lease.current = null;
        setPartial('');
        setPhase('idle');
        setFeedback(voiceErrorKey(cause, stage));
      },
    });
    lease.current = active;
    void active.ready.then(() => {
      if (lease.current === active) setPhase('active');
    });
  }, [disabled, phase, stop]);

  return {
    toggle, cancel, partial, phase,
    feedback: feedback ? t(feedback) : '',
    isError: Boolean(feedback && feedback !== 'chat.stt.empty'),
    clearFeedback: () => setFeedback(''),
    active: phase === 'active',
    busy: phase === 'starting' || phase === 'stopping',
  };
}
