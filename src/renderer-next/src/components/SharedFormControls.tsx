import type { KeyboardEvent, MouseEvent, Ref } from 'react';
import { Glyph } from './Icon';

type Attrs = Record<string, string | number | boolean | undefined>;
const fieldNames: Record<string, string> = {
  name: 'name', autocomplete: 'autoComplete', inputmode: 'inputMode', min: 'min', max: 'max',
  minlength: 'minLength', maxlength: 'maxLength', rows: 'rows', spellcheck: 'spellCheck', step: 'step',
};

export function controlAttrs(attrs?: Attrs, kind: 'button' | 'field' | 'tab' = 'tab') {
  const clean: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value == null || value === false) continue;
    const safe = /^(id|title|aria-[a-z-]+|data-[a-z0-9-]+)$/.test(key) || (key === 'role' && kind === 'button');
    const prop = safe ? key : kind === 'field' && Object.hasOwn(fieldNames, key) ? fieldNames[key] : null;
    if (prop) clean[prop] = value === true ? '' : value;
  }
  return clean;
}

type ButtonOptions = {
  label: string;
  role?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  icon?: string;
  iconEnd?: string;
  disabled?: boolean;
  loading?: boolean;
  className?: string;
  attrs?: Attrs;
  pressed?: boolean;
  iconOnly?: boolean;
  title?: string | false;
  hidden?: boolean;
  submitForm?: string;
  leading?: React.ReactNode;
  buttonRef?: Ref<HTMLButtonElement>;
  busy?: boolean;
  style?: React.CSSProperties;
};

export function Button({ label, role = 'secondary', size = 'md', icon, iconEnd, disabled, loading, attrs,
  className, pressed, iconOnly, title, onClick, hidden, submitForm, leading, buttonRef, busy, style }: ButtonOptions & { onClick?: () => void }) {
  if (!label.trim() || (iconOnly && !icon)) throw new TypeError('Button requires a label and icon-only controls need an icon');
  const blocked = disabled || loading;
  const classes = iconOnly
    ? ['ui-icon-button', `ui-icon-button--${size}`, role === 'danger' && 'ui-icon-button--danger']
    : ['btn', 'ui-button', `ui-button--${role}`, `ui-button--${size}`];
  return <button style={style} ref={buttonRef} type={submitForm ? 'submit' : 'button'} form={submitForm} hidden={hidden} {...controlAttrs(attrs, 'button')}
    {...(iconOnly && { 'aria-label': label, title: title === false ? undefined : title || label })}
    {...(pressed !== undefined && { 'aria-pressed': pressed })}
    className={[...classes, loading && 'is-loading', blocked && 'is-disabled', className].filter(Boolean).join(' ')}
    disabled={blocked} aria-busy={loading || busy || undefined} onClick={onClick}>
    {leading}
    {icon && !loading && <Glyph name={icon} className={iconOnly ? undefined : 'ui-button__icon'} />}
    {!iconOnly && <span className="ui-button__label">{label.trim()}</span>}
    {iconEnd && !loading && !iconOnly && <Glyph name={iconEnd} className="ui-button__icon" />}
  </button>;
}

export function SharedButton({ onClick, onDoubleClick, hostRef, ...options }: ButtonOptions & {
  onClick: (event: MouseEvent<HTMLSpanElement>) => void;
  onDoubleClick?: () => void;
  hostRef?: Ref<HTMLSpanElement>;
}) {
  const enabled = (event: MouseEvent) => event.target instanceof Element && event.target.closest('button:not(:disabled)');
  return <span ref={hostRef} className="react-shared-button"
    onClick={event => { if (enabled(event)) onClick(event); }}
    onDoubleClick={event => { if (enabled(event)) onDoubleClick?.(); }}>
    <Button {...options} />
  </span>;
}

type FieldOptions = {
  kind?: 'textarea' | 'select';
  id: string;
  type?: 'text' | 'search' | 'time' | 'url' | 'password' | 'number';
  disabled?: boolean;
  required?: boolean;
  readOnly?: boolean;
  className?: string;
  placeholder?: string;
  attrs?: Attrs;
  options?: { value: string; label: string; disabled?: boolean }[];
  ariaLabel?: string;
};

type Binding<T> = { value: T; onChange: (value: T) => void; defaultValue?: never }
  | { defaultValue?: T; value?: never; onChange?: never };

export function Field({ kind, id, type = 'text', disabled, required, readOnly, className, placeholder, attrs, options,
  ariaLabel, value, defaultValue, onChange }: FieldOptions & Binding<string>) {
  if (!id.trim() || (kind === 'select' && !ariaLabel?.trim())) throw new TypeError('Field needs an id and selects need a label');
  const base = kind === 'select' ? 'ui-native-select' : 'form-input ui-control ' + (kind === 'textarea' ? 'ui-textarea' : 'ui-input');
  const props = {
    ...controlAttrs(attrs, 'field'), ...(ariaLabel && { 'aria-label': ariaLabel }), id, disabled, required,
    className: [base, className].filter(Boolean).join(' '), value, defaultValue,
  };
  if (kind === 'select') return <select {...props} onChange={event => onChange?.(event.currentTarget.value)}>
    {options?.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
  </select>;
  const onInput = (event: React.FormEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange?.(event.currentTarget.value);
  return kind === 'textarea' ? <textarea {...props} readOnly={readOnly} placeholder={placeholder} onInput={onInput} />
    : <input {...props} readOnly={readOnly} type={type} placeholder={placeholder} onInput={onInput} />;
}

export function SharedField({ onKeyDown, ...props }: FieldOptions & {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
}) {
  return <span className="react-shared-field" onKeyDown={onKeyDown}><Field {...props} /></span>;
}

export function Checkbox({ id, label, disabled, name, optionValue, attrs, value, defaultValue, onChange }: {
  id: string; label: string; disabled?: boolean; name?: string; optionValue?: string; attrs?: Attrs;
} & Binding<boolean>) {
  if (!id.trim() || !label.trim()) throw new TypeError('Checkbox requires an id and accessible label');
  return <input {...controlAttrs(attrs, 'field')} className="ui-checkbox" id={id} type="checkbox"
    aria-label={label} name={name} value={optionValue} disabled={disabled} checked={value}
    defaultChecked={defaultValue} onChange={event => onChange?.(event.currentTarget.checked)} />;
}

export function Switch({ label, checked, disabled, className, attrs, onChange }: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  className?: string;
  attrs?: Attrs;
  onChange: (checked: boolean) => void;
}) {
  if (!label.trim()) throw new TypeError('Switch requires an accessible label');
  return <button {...controlAttrs(attrs, 'button')} type="button" role="switch" aria-label={label}
    aria-checked={checked} disabled={disabled}
    className={['ui-switch', checked && 'is-on', className].filter(Boolean).join(' ')}
    onClick={() => onChange(!checked)}>
    <span className="ui-switch__knob" aria-hidden="true" />
  </button>;
}
