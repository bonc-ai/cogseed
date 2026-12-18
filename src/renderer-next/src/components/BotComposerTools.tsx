import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  isExternalModelRecipient, listBotComposerModels, openComposerVoice,
  type BotExecutionConfig, type BotModelRecipient,
} from '../api/composerTools';
import { MODEL_ENTRIES_CHANGED } from '../api/desktopSettings';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Field, SharedButton } from './SharedFormControls';
import './bot-composer-tools.css';

export type { BotExecutionConfig } from '../api/composerTools';
type T = ReturnType<typeof useI18n>['t'];
type ModelChoice = Awaited<ReturnType<typeof listBotComposerModels>>[number];
type Option = { value: string; label: string };
const effortLevels = ['off', 'low', 'high'] as const;

function ComposerSelect({ label, value, options, disabled, onChange }: {
  label: string; value: string; options: Option[]; disabled: boolean; onChange: (value: string) => void;
}) {
  const id = useId();
  return <span className="bot-model-select" title={options.find(option => option.value === value)?.label}>
    <span className="bot-model-field"><Field kind="select" id={id} ariaLabel={label} options={options}
      disabled={disabled} value={value} onChange={onChange} /></span>
    <Icon name="chevron-down" />
  </span>;
}

export function modelOptionKey(model: BotExecutionConfig) {
  return JSON.stringify([model.provider ?? null, model.model]);
}

export function useBotModelCatalog(recipient: BotModelRecipient, accountGeneration: { current: number }) {
  const { agent_id } = recipient;
  const { kind, cli, model_args } = recipient.runtime ?? {};
  const account = accountGeneration.current;
  const source = JSON.stringify([account, agent_id, kind, cli, model_args]);
  const external = isExternalModelRecipient(recipient);
  const [loaded, setLoaded] = useState<{ source: string; options: ModelChoice[]; status: 'loading' | 'ready' | 'error' }>();
  const [revision, setRevision] = useState(0);
  const inFlight = useRef<string | null>(null);
  useEffect(() => {
    let alive = true;
    let request = 0;
    const reload = () => {
      const id = ++request;
      inFlight.current = source;
      setLoaded(previous => ({ source, status: 'loading', options: previous?.source === source ? previous.options : [] }));
      const isCurrent = () => alive && id === request && account === accountGeneration.current;
      void listBotComposerModels({ agent_id, runtime: { kind, cli, model_args } }).then(options => {
        if (isCurrent()) {
          inFlight.current = null;
          setLoaded({ source, options, status: 'ready' });
        }
      }, () => {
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
  }, [account, accountGeneration, agent_id, cli, external, kind, model_args, revision, source]);

  const catalog = loaded?.source === source ? loaded : undefined;
  return {
    external, options: catalog?.options ?? [], status: catalog?.status ?? 'loading',
    isPending: () => inFlight.current === source,
    retry: () => setRevision(current => current + 1),
  };
}

export function BotModelPicker({ t, recipient, catalog, disabled, value, onChange }: {
  t: T;
  recipient: BotModelRecipient;
  catalog: ReturnType<typeof useBotModelCatalog>;
  disabled: boolean;
  value: BotExecutionConfig | null;
  onChange: (value: BotExecutionConfig | null) => void;
}) {
  const { external, options, status } = catalog;
  const selectedKey = value ? modelOptionKey(value) : '';
  const selected = options.find(option => modelOptionKey(option) === selectedKey);
  const label = t('composer.model.title', '模型配置');
  const defaultLabel = status === 'loading' ? t('model_chip.loading_models', '加载模型…')
    : status === 'error' ? t('cognition.source_status_failed', '读取失败')
      : external ? (recipient.runtime?.cli ? t('composer.model.cli_current', 'CLI 当前配置') : t('composer.model.managed_by_agent', '由该 Agent 管理'))
        : options.length ? t('agents.exec_default_model', '默认模型')
          : t('model_chip.empty_label', '未配置模型');
  const modelOptions = [
    { value: '', label: defaultLabel },
    ...options.map(option => ({ value: modelOptionKey(option), label: option.label })),
    ...(value && !selected ? [{ value: selectedKey, label: value.model }] : []),
  ];
  const efforts = selected?.reasoning ? effortLevels.filter(level => (
    !selected.reasoningLevels?.length || selected.reasoningLevels.includes(level)
  )) : [];

  return <span className="bot-model-picker" data-bot-model-picker>
    <ComposerSelect label={label} options={modelOptions} value={selectedKey}
      disabled={disabled || status === 'loading' || (!options.length && !value)}
      onChange={key => {
        const next = options.find(option => modelOptionKey(option) === key);
        if (!key) onChange(null);
        else if (next) onChange({ model: next.model, ...(next.provider ? { provider: next.provider } : {}) });
      }} />
    {status === 'error' && <SharedButton role="ghost" label={t('rendererNext.retry', '重试')} onClick={catalog.retry} disabled={disabled} />}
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
  </span>;
}

type VoicePhase = 'idle' | 'starting' | 'active' | 'stopping';

function voiceError(cause: unknown, t: T): string {
  const name = cause instanceof Error ? cause.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    if (/^Win/i.test(navigator.platform)) return t('chat.stt.error_permission_windows');
    if (/^Mac/i.test(navigator.platform)) return t('chat.stt.error_permission_macos');
    return t('chat.stt.error_permission_generic', '无法访问麦克风。');
  }
  if (name === 'NotFoundError') return t('chat.stt.error_no_mic', '未检测到麦克风设备。');
  return t('chat.stt.error_generic', '语音输入失败');
}

export function useBotVoice({ t, scopeKey, disabled, onText }: {
  t: T;
  scopeKey: string;
  disabled: boolean;
  onText: (text: string) => void;
}) {
  const lease = useRef<ReturnType<typeof openComposerVoice> | null>(null);
  const callbacks = useRef({ onText, t });
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [partial, setPartial] = useState('');
  const [error, setError] = useState('');

  useLayoutEffect(() => { callbacks.current = { onText, t }; }, [onText, t]);
  const cancelLease = useCallback(() => {
    const current = lease.current;
    lease.current = null;
    current?.cancel();
  }, []);
  const cancel = useCallback(() => {
    cancelLease();
    setPhase('idle');
    setPartial('');
    setError('');
  }, [cancelLease]);

  useLayoutEffect(() => {
    cancel();
    return cancelLease;
  }, [cancel, cancelLease, disabled, scopeKey]);

  const toggle = useCallback(() => {
    if (disabled || phase === 'starting' || phase === 'stopping') return;
    if (lease.current) {
      setPhase('stopping');
      void lease.current.stop();
      return;
    }
    setPartial('');
    setError('');
    setPhase('starting');
    const active = openComposerVoice({
      onPartial: text => { if (lease.current === active) setPartial(text); },
      onFinal: text => {
        if (lease.current !== active) return;
        lease.current = null;
        setPartial('');
        setPhase('idle');
        if (text.trim()) callbacks.current.onText(text);
      },
      onError: cause => {
        if (lease.current !== active) return;
        lease.current = null;
        setPartial('');
        setPhase('idle');
        setError(voiceError(cause, callbacks.current.t));
      },
    });
    lease.current = active;
    void active.ready.then(() => {
      if (lease.current === active) setPhase('active');
    });
  }, [disabled, phase]);

  return {
    toggle, cancel, partial, error,
    active: phase === 'active',
    busy: phase === 'starting' || phase === 'stopping',
  };
}
