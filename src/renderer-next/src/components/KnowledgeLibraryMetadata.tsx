import { useEffect, useRef, useState } from 'react';
import { readLibraryMeta, saveLibraryMeta, type LibraryMeta } from '../api/kbWorkflows';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { imageData } from './knowledgeDocumentMarkup';
import { Icon } from './Icon';
import { SharedButton, SharedField } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];

export function LibraryCoverFields({ t, value, onChange, disabled, onError, descriptionPlaceholder, coverFirst = false, variant = 'inline' }: {
  t: T; value: LibraryMeta; onChange: (value: LibraryMeta) => void; disabled: boolean; onError: (text: string) => void;
  descriptionPlaceholder?: string; coverFirst?: boolean; variant?: 'inline' | 'tile';
}) {
  const file = useRef<HTMLInputElement>(null);
  const latest = useRef(value);
  latest.current = value;
  const image = value.cover && imageData.test(value.cover)
    ? <img className={variant === 'tile' ? 'kb-library-cover-preview-image' : 'kb-library-cover'} src={value.cover} alt="" />
    : null;
  const fileInput = <input hidden ref={file} type="file" accept="image/png,image/jpeg,image/gif,image/webp"
    onChange={event => {
      onError('');
      const image = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      if (!image) return;
      if (image.size > 3 * 1024 * 1024) {
        onError(t('kb.workbench.cover_too_large', '封面图片过大，请选择 3MB 以内的图片'));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (!file.current?.isConnected) return;
        const cover = String(reader.result ?? '');
        if (!imageData.test(cover)) onError(t('rendererNext.kb.coverInvalid', '无法读取这张封面图片。'));
        else onChange({ ...latest.current, cover });
      };
      reader.onerror = () => onError(t('rendererNext.kb.coverInvalid', '无法读取这张封面图片。'));
      reader.readAsDataURL(image);
    }} />;
  const removeCover = value.cover && <SharedButton role="ghost" label={t('rendererNext.kb.removeCover', '移除封面')}
    disabled={disabled} onClick={() => onChange({ ...value, cover: '' })} />;

  if (variant === 'tile') {
    return <>
      <div className="kb-library-field">
        <span className="kb-library-field-label" id="kb-library-cover-label">{t('kb.workbench.field_cover', '封面')}</span>
        <div className="kb-library-cover-control">
          <div className="kb-library-cover-picker">
            <div className="kb-library-cover-preview" data-kb-library-cover-preview>
              {image || <span className="kb-library-cover-icon"><Icon name="folder" /></span>}
            </div>
            <SharedButton iconOnly icon="edit-pencil" className="kb-library-cover-edit"
              label={t('kb.workbench.cover_upload', '上传或更换知识库封面')} disabled={disabled}
              attrs={{ 'data-kb-library-cover': true }} onClick={() => file.current?.click()} />
            {fileInput}
          </div>
          {removeCover}
        </div>
      </div>
      <div className="kb-library-field">
        <label className="kb-library-field-label" htmlFor="kb-library-description">{t('kb.workbench.field_desc', '描述')}</label>
        <SharedField id="kb-library-description" ariaLabel={t('kb.workbench.field_desc', '描述')} kind="textarea"
          attrs={{ maxlength: 500, 'data-kb-library-description': true }} value={value.description || ''}
          onChange={description => onChange({ ...value, description })} disabled={disabled} placeholder={descriptionPlaceholder} />
      </div>
    </>;
  }

  const description = <>
    <label htmlFor="kb-library-description">{t('kb.workbench.field_desc', '描述')}</label>
    <SharedField id="kb-library-description" ariaLabel={t('kb.workbench.field_desc', '描述')} kind="textarea"
      attrs={{ maxlength: 500, 'data-kb-library-description': true }} value={value.description || ''}
      onChange={description => onChange({ ...value, description })} disabled={disabled} placeholder={descriptionPlaceholder} />
  </>;
  const cover = <>
    {image}
    <SharedButton role="secondary" icon="image" label={t('kb.workbench.cover_upload', '上传或更换知识库封面')} disabled={disabled}
      attrs={{ 'data-kb-library-cover': true }} onClick={() => file.current?.click()} />
    {removeCover}
    {fileInput}
  </>;
  return <>{coverFirst ? <>{cover}{description}</> : <>{description}{cover}</>}</>;
}

export function KnowledgeLibraryMetadata({ t, name, open, onClose, onSaved }: {
  t: T; name?: string; open: boolean; onClose: () => void; onSaved?: (value: LibraryMeta) => void;
}) {
  const [meta, setMeta] = useState<LibraryMeta | null>(null);
  const [draft, setDraft] = useState<LibraryMeta | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const requestScope = useRef<symbol | null>(null);
  useEffect(() => {
    const request = Symbol(name);
    requestScope.current = request;
    setMeta(null);
    setDraft(null);
    setError('');
    setBusy(false);
    if (!name) return;
    void readLibraryMeta(name).then(value => {
      if (requestScope.current === request) setMeta(value);
    }).catch(cause => { if (requestScope.current === request) setError(String(cause)); });
    return () => { requestScope.current = null; };
  }, [name]);
  useEffect(() => {
    if (open && meta) setDraft({ ...meta });
    if (!open) setDraft(null);
  }, [meta, open]);

  const submit = async () => {
    const request = requestScope.current;
    if (!name || !draft || busy || !request) return;
    setBusy(true);
    setError('');
    try {
      await saveLibraryMeta(name, draft);
      const refreshed = await readLibraryMeta(name);
      if (requestScope.current === request) {
        setMeta(refreshed);
        setDraft(refreshed);
        onSaved?.(refreshed);
        onClose();
      }
    } catch (cause) {
      if (requestScope.current === request) setError(String(cause));
    } finally {
      if (requestScope.current === request) setBusy(false);
    }
  };
  const edit = t('rendererNext.kb.editLibrary', '编辑知识库信息');
  if (!name || !open || !draft) return null;
  return <ContactsDialog title={edit} initialFocus="#kb-library-description"
    onClose={() => { if (!busy) onClose(); }}
    footer={<>
      <SharedButton role="ghost" label={t('common.cancel', '取消')} disabled={busy} onClick={onClose} />
      <SharedButton role="primary" label={t('common.save', '保存')} attrs={{ 'data-kb-library-save': true }}
        disabled={busy} onClick={() => void submit()} />
    </>}>
    <LibraryCoverFields t={t} value={draft} disabled={busy} onChange={setDraft} onError={setError} />
    {error && <p role="alert">{error}</p>}
  </ContactsDialog>;
}
