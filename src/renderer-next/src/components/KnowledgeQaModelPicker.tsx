import { useEffect, useMemo, useRef, useState } from 'react';
import { listKbQaModels, type KbQaModel } from '../api/kbQaAgent';
import { SharedButton } from './SharedFormControls';
import type { useI18n } from '../i18n';

type T = ReturnType<typeof useI18n>['t'];
const PREFERENCE_KEY = 'kbqa.model';

export function kbQaModelPreferenceKey(accountKey: string): string {
  return `${PREFERENCE_KEY}:${encodeURIComponent(accountKey)}`;
}

export function readKbQaModelPreference(accountKey: string): KbQaModel | null {
  try {
    const raw = JSON.parse(localStorage.getItem(kbQaModelPreferenceKey(accountKey)) || 'null') as KbQaModel | null;
    return raw && typeof raw.provider === 'string' && typeof raw.model === 'string' ? raw : null;
  } catch { return null; }
}

function writeKbQaModelPreference(accountKey: string, value: KbQaModel | null): void {
  localStorage.setItem(kbQaModelPreferenceKey(accountKey), JSON.stringify(value));
}

export function KnowledgeQaModelPicker({ t, accountKey, value, onChange }: {
  t: T; accountKey: string; value: KbQaModel | null; onChange: (value: KbQaModel | null) => void;
}) {
  const [models, setModels] = useState<Array<KbQaModel & { label: string; available: boolean }>>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [open, setOpen] = useState(false);
  const request = useRef(0);
  const host = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = 'kb-qa-model-menu';
  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: PointerEvent) {
      if (host.current?.contains(event.target as Node)) return;
      setOpen(false);
    }
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  }, [open]);
  useEffect(() => {
    const token = ++request.current;
    setState('loading');
    listKbQaModels().then(rows => {
      if (request.current !== token) return;
      setModels(rows);
      setState('ready');
      const preferred = readKbQaModelPreference(accountKey);
      if (preferred && !rows.some(item => item.available &&
        item.provider === preferred.provider && item.model === preferred.model)) {
        writeKbQaModelPreference(accountKey, null);
        onChange(null);
      }
    }).catch(() => { if (request.current === token) setState('error'); });
    return () => { request.current += 1; };
  }, [accountKey, onChange]);
  const selected = value ? models.find(item => item.available &&
    item.provider === value.provider && item.model === value.model)?.label
    || `${value.provider} · ${value.model}` : t('rendererNext.kb.qaDefaultModel', '默认模型');
  const options = useMemo(() => [
    { model: null, label: t('rendererNext.kb.qaDefaultModel', '默认模型'), available: true },
    ...models.map(item => ({
      model: item.available ? { provider: item.provider, model: item.model } : null,
      label: item.available ? item.label : item.label + t('rendererNext.kb.qaModelUnavailable', '（不可用）'),
      available: item.available,
    })),
  ], [models, t]);
  const keyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape' && open) { event.preventDefault(); setOpen(false); return; }
    if (!open || !menu.current) return;
    const items = Array.from(menu.current.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'ArrowDown' ? items[(current + 1) % items.length]
      : event.key === 'ArrowUp' ? items[(current + items.length - 1) % items.length]
        : event.key === 'Home' ? items[0] : event.key === 'End' ? items.at(-1) : undefined;
    if (next) { event.preventDefault(); next.focus(); }
  };
  return <div ref={host} className="kb-qa-model-picker" data-kb-qa-model-picker onKeyDown={keyDown}
    onBlur={event => { if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <SharedButton role="secondary" size="sm" iconEnd="chevron-down" label={selected}
      className="kb-qa-model-trigger" attrs={{ id: 'kb-qa-model', 'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-controls': menuId }}
      onClick={() => { setOpen(value => { const next = !value; if (next) requestAnimationFrame(() => menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()); return next; }); }} />
    <div ref={menu} id={menuId} className="kb-popover-menu kb-qa-model-menu" role="menu"
      aria-label={t('rendererNext.kb.qaModel', '问答模型')} hidden={!open}>
      {options.map(option => <SharedButton key={option.label} role={option.model &&
        option.model.provider === value?.provider && option.model.model === value?.model ? 'primary' : 'ghost'}
        size="sm" label={option.label} disabled={!option.available}
        attrs={{ role: 'menuitem', 'data-kb-qa-model-option': option.model ? `${option.model.provider}:${option.model.model}` : 'default' }}
        onClick={() => { writeKbQaModelPreference(accountKey, option.model); onChange(option.model); setOpen(false); }} />)}
    </div>
    {state === 'loading' && <p role="status">{t('rendererNext.kb.qaModelsLoading', '正在读取模型…')}</p>}
    {state === 'error' && <p role="alert">{t('rendererNext.kb.qaModelsFailed', '模型列表读取失败')}</p>}
  </div>;
}
