import { useState } from 'react';
import type { LibraryMeta } from '../api/kbWorkflows';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { LibraryCoverFields } from './KnowledgeLibraryMetadata';
import { SharedButton, SharedField } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
export type LibraryCreateKind = 'personal' | 'workspace';
export type LibraryCreateInput = { name: string } & LibraryMeta;

export function KnowledgeLibraryCreateDialog({ t, kind, busy, error, onClose, onSubmit }: {
  t: T; kind: LibraryCreateKind; busy: boolean; error: string;
  onClose: () => void; onSubmit: (input: LibraryCreateInput) => void;
}) {
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<LibraryMeta>({});
  const [coverError, setCoverError] = useState('');
  const personal = kind === 'personal';
  const title = personal
    ? t('kb.workbench.create_personal', '新建个人知识库')
    : t('kb.workbench.create_workspace', '新建工作空间知识库');
  const descriptionPlaceholder = personal
    ? t('kb.workbench.create_personal_desc_placeholder', '为你的个人知识库填写描述')
    : t('kb.workbench.create_workspace_desc_placeholder', '为你的工作空间知识库填写描述');
  const namePlaceholder = t('kb.workbench.field_name_placeholder', '请输入知识库名称');
  const submit = () => onSubmit({ name: name.trim(), ...draft });
  return <ContactsDialog
    title={title}
    closeLabel={t('common.close', '关闭')}
    initialFocus="#kb-library-name"
    onClose={onClose}
    footer={<>
      <SharedButton role="secondary" attrs={{ 'data-kb-create-cancel': true }} disabled={busy}
        onClick={onClose} label={t('kb.workbench.cancel', '取消')} />
      <SharedButton role="primary" attrs={{ 'data-kb-create-confirm': true }}
        disabled={busy || !name.trim()} onClick={submit}
        label={busy ? t('rendererNext.kb.working', '正在处理…') : t('kb.workbench.confirm', '确定')} />
    </>}>
    <div className="kb-library-create" data-kb-create-library-dialog={kind}
      data-kb-create-shared-library-dialog={kind === 'workspace' ? 'true' : undefined}>
      <div className="kb-library-field">
        <label className="kb-library-field-label" htmlFor="kb-library-name">
          {t('kb.workbench.field_name', '名称')} <span className="kb-library-required" aria-hidden="true">*</span>
        </label>
        <SharedField id="kb-library-name" required attrs={{ 'data-kb-library-name': true, autocomplete: 'off', spellcheck: 'false' }}
          value={name} onChange={setName} disabled={busy} placeholder={namePlaceholder}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && name.trim() && !busy) submit();
          }} />
      </div>
      <LibraryCoverFields t={t} value={draft} onChange={setDraft} disabled={busy}
        onError={setCoverError} descriptionPlaceholder={descriptionPlaceholder} coverFirst variant="tile" />
      {(error || coverError) && <p className="plugin-install-error kb-library-create-error" role="alert" data-kb-create-error>{error || coverError}</p>}
    </div>
  </ContactsDialog>;
}
