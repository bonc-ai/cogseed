import { useEffect, useRef, useState } from 'react';
import { readLibraryMeta, saveLibraryMeta, type LibraryMeta } from '../api/kbWorkflows';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { imageData } from './knowledgeDocumentMarkup';
import { Icon } from './Icon';
import { SharedButton, SharedField } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];

export function LibraryCoverFields({ t, value, onChange, disabled, onError }: {
  t: T; value: LibraryMeta; onChange: (value: LibraryMeta) => void; disabled: boolean; onError: (text: string) => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const latest = useRef(value);
  latest.current = value;
  return <>
    <label htmlFor="kb-library-description">{t('kb.workbench.field_desc', '描述')}</label>
    <SharedField id="kb-library-description" ariaLabel={t('kb.workbench.field_desc', '描述')} kind="textarea"
      attrs={{ maxlength: 500, 'data-kb-library-description': true }} value={value.description || ''}
      onChange={description => onChange({ ...value, description })} disabled={disabled} />
    {value.cover && imageData.test(value.cover) && <img className="kb-library-cover" src={value.cover} alt="" />}
    <SharedButton role="secondary" icon="image" label={t('kb.workbench.cover_upload', '上传或更换知识库封面')} disabled={disabled}
      onClick={() => file.current?.click()} />
    {value.cover && <SharedButton role="ghost" label={t('rendererNext.kb.removeCover', '移除封面')}
      disabled={disabled} onClick={() => onChange({ ...value, cover: '' })} />}
    <input hidden ref={file} type="file" accept="image/png,image/jpeg,image/gif,image/webp"
      onChange={event => {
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
      }} />
  </>;
}

export function KnowledgeLibraryMetadata({ t, name, title, category, description }: {
  t: T; name?: string; title: string; category: string; description?: string;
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
        setDraft(null);
      }
    } catch (cause) {
      if (requestScope.current === request) setError(String(cause));
    } finally {
      if (requestScope.current === request) setBusy(false);
    }
  };
  const edit = t('rendererNext.kb.editLibrary', '编辑知识库信息');

  return <div className="kb-library-profile" data-kb-library-profile={name}>
    {meta?.cover && imageData.test(meta.cover)
      ? <img className="kb-library-cover" src={meta.cover} alt="" />
      : <span className="kb-library-cover"><Icon name="folder" /></span>}
    <div className="kb-library-info">
      <div className="kb-current-head">
        <h3 title={title}>{title}</h3>
        <span className="kb-category">{category}</span>
        {name && <SharedButton iconOnly icon="edit-pencil" label={edit} disabled={!meta}
          attrs={{ 'data-kb-library-edit': true }} onClick={() => { setError(''); setDraft({ ...meta }); }} />}
      </div>
      {name && <p title={meta?.description}>{meta?.description || t('kb.workbench.lib_desc_placeholder', '快来填写描述吧~')}</p>}
      {!name && description && <p title={description}>{description}</p>}
      {error && !draft && <p role="alert">{error}</p>}
    </div>
    {draft && <ContactsDialog title={edit} initialFocus="#kb-library-description" onClose={() => { if (!busy) setDraft(null); }}
      footer={<>
        <SharedButton role="ghost" label={t('common.cancel', '取消')} disabled={busy} onClick={() => setDraft(null)} />
        <SharedButton role="primary" label={t('common.save', '保存')} attrs={{ 'data-kb-library-save': true }}
          disabled={busy} onClick={() => void submit()} />
      </>}>
      <LibraryCoverFields t={t} value={draft} disabled={busy} onChange={setDraft} onError={setError} />
      {error && <p role="alert">{error}</p>}
    </ContactsDialog>}
  </div>;
}
