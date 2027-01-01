import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Glyph } from './Icon';
import { controlAttrs } from './SharedFormControls';

type Choice<T extends string> = {
  value: T; label: string; count?: number | string; attrs?: Record<string, string>; disabled?: boolean;
};
type Choices<T extends string> = {
  label: string;
  value: T;
  items: Choice<T>[];
  className?: string;
  onChange: (value: T) => void;
};

export function SharedPageTitle({ title, className }: { title: string; className?: string }) {
  if (!title.trim()) throw new TypeError('Page header requires a title');
  return <div className={className}><header className="ui-page-header">
    <div className="ui-page-header__body"><div className="ui-page-header__title-row">
      <h1 className="ui-page-header__title">{title.trim()}</h1>
    </div></div>
  </header></div>;
}

export function SharedModuleHeader({
  title, titleId, tabs, actions, className,
}: {
  title: string;
  titleId?: string;
  tabs?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  const label = title.trim();
  if (!label) throw new TypeError('Module header requires a title');
  return <header className={['module-header', className].filter(Boolean).join(' ')}>
    <h1 id={titleId} className="sr-only">{label}</h1>
    {tabs && <div className="module-header__tabs">{tabs}</div>}
    {actions && <div className="module-header__actions">{actions}</div>}
  </header>;
}

export function SharedEmptyState({ title, icon, status }: { title: string; icon?: string; status?: Record<string, string> }) {
  if (!title.trim()) throw new TypeError('Empty state requires a title');
  const kind = icon ? 'explained' : 'quiet';
  return <div {...status}><section className={`ui-empty-state ui-empty-state--${kind}`} data-empty-kind={kind}>
    {icon && <div className="ui-empty-state__icon" aria-hidden="true"><Glyph name={icon} /></div>}
    <h3 className="ui-empty-state__title">{title.trim()}</h3>
  </section></div>;
}

function checkItems<T extends string>(label: string, items: Choice<T>[]) {
  if (!label.trim() || !items.length || items.some(item => !item.label.trim())) {
    throw new TypeError('Navigation requires an accessible label and visible choices');
  }
}

export function SharedTabs<T extends string>({ label, value, items, className, onChange, onReselect, vertical, hostClassName }: Choices<T> & {
  onReselect?: (value: T) => void;
  vertical?: boolean; hostClassName?: string;
}) {
  checkItems(label, items);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const group = list.current;
    if (group?.contains(document.activeElement)) group.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  }, [value]);
  function navigate(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled):not([aria-disabled="true"])') ?? []);
    const index = buttons.indexOf(event.currentTarget);
    if (index < 0) return;
    const keys: Record<string, number> = {
      Home: 0, End: buttons.length - 1, Enter: index, ' ': index,
      [vertical ? 'ArrowDown' : 'ArrowRight']: (index + 1) % buttons.length,
      [vertical ? 'ArrowUp' : 'ArrowLeft']: (index + buttons.length - 1) % buttons.length,
    };
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    const next = buttons[keys[event.key]];
    next.focus();
    next.click();
  }
  return <div className={hostClassName}><div ref={list} className={['ui-tabs', className].filter(Boolean).join(' ')}
    role="tablist" aria-label={label} aria-orientation={vertical ? 'vertical' : 'horizontal'} data-ui-tabs="" data-ui-tabs-value={value}>
    {items.map(item => {
      const selected = item.value === value;
      return <button key={item.value} {...controlAttrs(item.attrs)} type="button" data-ui-tab={item.value}
        className={selected ? 'ui-tab is-active' : 'ui-tab'} role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1}
        disabled={item.disabled} onKeyDown={navigate} onClick={event => {
          if (item.attrs?.['aria-disabled'] === 'true') return;
          event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          if (selected) onReselect?.(item.value);
          else onChange(item.value);
        }}>
        <span className="ui-tab__label">{item.label}</span>
        {item.count != null && item.count !== '' && <span className="ui-tab__count">{item.count}</span>}
      </button>;
    })}
  </div></div>;
}

export function SharedSegments<T extends string>({ label, value, items, className, onChange }: Choices<T>) {
  checkItems(label, items);
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const group = host.current;
    if (group?.contains(document.activeElement)) group.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
  }, [value]);
  return <div ref={host}><div className={['ui-segmented-control', className].filter(Boolean).join(' ')} role="group" aria-label={label}>
    {items.map(item => <button key={item.value} {...controlAttrs(item.attrs)} data-react-segment={item.value}
      type="button" aria-pressed={item.value === value} disabled={item.disabled} onClick={() => onChange(item.value)}>
      <span className="ui-segmented-control__label">{item.label}</span>
      {item.count != null && item.count !== '' && <span className="ui-segmented-control__count">{item.count}</span>}
    </button>)}
  </div></div>;
}

export function Badge({ label, attrs }: { label: string; attrs?: Record<string, string> }) {
  if (!label.trim()) throw new TypeError('Badge requires visible text');
  return <span className="ui-badge ui-badge--neutral" {...controlAttrs(attrs)}>{label}</span>;
}

export function StatusPill({ tone, label, check }: {
  tone: 'success' | 'attention' | 'critical' | 'neutral'; label: string; check?: boolean;
}) {
  if (!label.trim()) throw new TypeError('Status requires visible text');
  return <span role="status" className={`ui-status-pill ui-status-pill--${tone}`}>
    {check && <Glyph name="check" className="ui-status-pill__icon" />}<span>{label}</span>
  </span>;
}
