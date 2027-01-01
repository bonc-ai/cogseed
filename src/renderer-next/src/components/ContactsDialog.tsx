import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { SharedButton } from './SharedFormControls';

export function ContactsDialog({ title, description, children, footer, onClose, initialFocus, alert = false, closeLabel, busy }: {
  title: string;
  closeLabel?: string;
  busy?: boolean;
  description?: string;
  children: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  initialFocus: string;
  alert?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>(initialFocus)?.focus();
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [initialFocus]);

  return createPortal(
    <dialog ref={dialog} className="contacts-dialog" role={alert ? 'alertdialog' : undefined}
      aria-labelledby={titleId} aria-describedby={description ? descriptionId : undefined}
      data-contacts-dialog data-contacts-dialog-kind={alert ? 'alert' : 'form'}
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <header className="contacts-dialog-head">
        {closeLabel && <SharedButton label={closeLabel} iconOnly icon="x" role="ghost" disabled={busy}
          attrs={{ 'data-dialog-close': '' }} onClick={onClose} />}
        <h2 id={titleId}>{title}</h2>
        {description && <p id={descriptionId}>{description}</p>}
      </header>
      <div className="contacts-dialog-body">{children}</div>
      <footer className="contacts-dialog-actions">{footer}</footer>
    </dialog>,
    document.body,
  );
}
