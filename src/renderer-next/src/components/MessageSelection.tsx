import { useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import type { useI18n } from '../i18n';
import type { LibraryDraftTarget } from './Composer';
import { ContactsDialog } from './ContactsDialog';
import { Button, Field } from './SharedFormControls';
import { renderMarkdown } from './markdown';

type T = ReturnType<typeof useI18n>['t'];
type Selection = { text: string; scope: string; sameWorkspace: boolean };

export function useMessageSelection(scope: string, target: RefObject<LibraryDraftTarget | null>, t: T, targetSpaceId: string | null) {
  const [selection, select] = useState<Selection>();
  useLayoutEffect(() => { select(undefined); }, [scope]);

  function open(event: MouseEvent<HTMLDivElement>) {
    const range = window.getSelection();
    const body = event.target instanceof Element ? event.target.closest('.thread-message .message-body') : null;
    if (!body || !event.currentTarget.contains(body) || !range || range.isCollapsed
      || !body.contains(range.anchorNode) || !body.contains(range.focusNode)) return;
    const text = range.toString();
    if (!text.trim()) return;
    event.preventDefault();
    const row = body.closest<HTMLElement>('[data-thread-item-key]');
    select({ text, scope, sameWorkspace: row?.dataset.spaceId === (targetSpaceId ?? '')
      && row.dataset.messageKind === 'message' && row.dataset.spaceScope !== 'legacy-unscoped' });
  }

  return { open, dialog: selection?.scope === scope
    ? <SelectionEditor text={selection.text} target={selection.sameWorkspace ? target : undefined} t={t} close={() => select(undefined)} /> : null };
}

function SelectionEditor({ text, target, t, close }: {
  text: string; target?: RefObject<LibraryDraftTarget | null>; t: T; close: () => void;
}) {
  const [mode, setMode] = useState<'choose' | 'edit' | 'preview'>('choose');
  const [draft, setDraft] = useState(text);
  const [discard, setDiscard] = useState(false);
  const [failure, setFailure] = useState('');
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const dismiss = () => draft === text ? close() : setDiscard(true);
  const title = t('chat.md_drawer.scratch_title');
  async function copy() {
    try {
      await navigator.clipboard.writeText(draft);
      if (mounted.current && mode === 'choose') close();
    } catch { if (mounted.current) setFailure('chat.copy_failed'); }
  }
  if (discard) return <ContactsDialog alert title={title} initialFocus="[data-scratch-keep]"
    onClose={() => setDiscard(false)} footer={<>
      <Button label={t('common.cancel')} attrs={{ 'data-scratch-keep': '' }} onClick={() => setDiscard(false)} />
      <Button role="danger" label={t('common.confirm')} attrs={{ 'data-scratch-discard': '' }} onClick={close} />
    </>}>{t('chat.md_drawer.close_confirm')}</ContactsDialog>;

  return <ContactsDialog title={title} initialFocus={mode === 'choose' ? '[data-scratch-copy]'
    : mode === 'edit' ? '#scratch-draft' : '[data-scratch-preview]'} onClose={dismiss} footer={<>
    <Button label={t('common.cancel')} attrs={{ 'data-scratch-cancel': '' }} onClick={dismiss} />
    <Button label={t('chat.menu.copy')} attrs={{ 'data-scratch-copy': '' }} onClick={() => void copy()} />
    {mode === 'choose' ? <Button role="primary" label={t('chat.menu.scratch_edit')}
      attrs={{ 'data-scratch-edit': '' }} onClick={() => setMode('edit')} /> : <>
      <Button label={mode === 'edit' ? t('contexts.editor.tb.preview') : t('common.edit')}
        attrs={{ 'data-scratch-preview': '' }} onClick={() => setMode(mode === 'preview' ? 'edit' : 'preview')} />
      <Button label={t('chat.md_drawer.send_to_chat')} role="primary" disabled={!draft.trim()}
        attrs={{ 'data-scratch-append': '' }} onClick={() => {
          if (target?.current?.append(draft)) close();
          else setFailure('rendererNext.draftUnavailable');
        }} />
    </>}
  </>}>
    {mode === 'edit' ? <Field id="scratch-draft" kind="textarea" ariaLabel={title} value={draft}
      attrs={{ rows: 8 }} onChange={value => { setDraft(value); setFailure(''); }} />
      : mode === 'preview' ? <div className="scratch-preview" dangerouslySetInnerHTML={{ __html: renderMarkdown(draft) }} />
      : <p className="scratch-preview">{text}</p>}
    {failure && <p role="alert">{t(failure)}</p>}
  </ContactsDialog>;
}
