import { useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Button, controlAttrs } from './SharedFormControls';

const stack: HTMLElement[] = [];
let previousOverflow = '';
const focusable = 'a[href],button,input,select,textarea,summary,[tabindex]';

// Only the frontmost dialog owns keyboard navigation. The first dialog locks
// scrolling and the last restores the previous inline value.
export function useModal(active: boolean, ref: RefObject<HTMLElement | null>, initialFocus: string, onDismiss: () => void) {
  const dismiss = useRef(onDismiss);
  useLayoutEffect(() => { dismiss.current = onDismiss; });
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!active || !dialog) return;
    const previous = document.activeElement;
    if (!stack.length) {
      previousOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      document.body.classList.add('ui-modal-open');
    }
    stack.push(dialog);
    const items = () => Array.from(dialog.querySelectorAll<HTMLElement>(focusable))
      .filter(node => node.tabIndex >= 0 && !node.matches(':disabled,[aria-hidden=true]') && node.checkVisibility());
    function keydown(event: KeyboardEvent) {
      if (!dialog || stack.at(-1) !== dialog || event.isComposing || event.keyCode === 229) return;
      if (document.getElementById('search-overlay')?.checkVisibility()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        dismiss.current();
      } else if (event.key === 'Tab') {
        const controls = items();
        const first = controls[0] ?? dialog;
        const last = controls.at(-1) ?? dialog;
        const current = document.activeElement;
        if (!controls.includes(current as HTMLElement) || current === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    }
    document.addEventListener('keydown', keydown, true);
    (dialog.querySelector<HTMLElement>(initialFocus) ?? items()[0] ?? dialog).focus();
    return () => {
      document.removeEventListener('keydown', keydown, true);
      const top = stack.at(-1) === dialog;
      stack.splice(stack.indexOf(dialog), 1);
      if (!stack.length) {
        document.body.classList.remove('ui-modal-open');
        document.body.style.overflow = previousOverflow;
      }
      if (top && previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [active, ref, initialFocus]);
}

export function FormModal({ title, description, compact, closeLabel, cancelLabel, submitLabel, submitMarker, busy,
  locked, submitDisabled, feedback, feedbackMarker, initialFocus, onDismiss, onSubmit, children }: {
  title: string; description?: string; compact: boolean; closeLabel: string; cancelLabel: string;
  submitLabel: string; submitMarker: string; busy: boolean; locked: boolean; submitDisabled: boolean;
  feedback: string; feedbackMarker?: string; initialFocus: string;
  onDismiss: () => void; onSubmit: (form: HTMLFormElement) => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLElement>(null);
  const id = useId();
  const close = () => { if (!locked) onDismiss(); };
  useModal(true, dialog, initialFocus, close);
  return createPortal(<div className="ui-modal-overlay" data-ui-modal-root="true">
    <section ref={dialog} className={`ui-modal ui-form-modal ui-modal--${compact ? 'sm' : 'md'}`}
      role="dialog" tabIndex={-1} aria-modal="true" aria-labelledby={id + '-title'}>
      <header className="ui-modal__header">
        <div className="ui-modal__heading">
          <h2 className="ui-modal__title" id={id + '-title'}>{title}</h2>
          {description && <p className="ui-modal__description">{description}</p>}
        </div>
        <Button iconOnly icon="x" label={closeLabel} disabled={locked} hidden={locked}
          attrs={{ 'data-ui-modal-close': 'true' }} onClick={close} />
      </header>
      <div className="ui-modal__body">
        <form className="ui-form" aria-label={title} id={id} aria-busy={busy} onSubmit={event => {
          event.preventDefault();
          event.stopPropagation();
          if (!busy && !submitDisabled) onSubmit(event.currentTarget);
        }}>{children}</form>
        <p className="ui-form-modal__feedback" role="alert" aria-live="polite" hidden={!feedback}
          {...(feedbackMarker && controlAttrs({ [feedbackMarker]: '' }))}>{feedback}</p>
      </div>
      <footer className="ui-modal__footer">
        <Button label={cancelLabel} disabled={locked} hidden={locked} attrs={{ 'data-ui-form-cancel': 'true' }} onClick={close} />
        <Button label={submitLabel} role="primary" submitForm={id} loading={busy} disabled={submitDisabled}
          attrs={{ [submitMarker]: '', 'data-ui-form-submit': 'true' }} />
      </footer>
    </section>
  </div>, document.body);
}
