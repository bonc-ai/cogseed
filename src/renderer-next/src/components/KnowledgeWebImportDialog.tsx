import { useState } from 'react';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { SharedButton, SharedField } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];

export function KnowledgeWebImportDialog({ t, busy, error, onClose, onSubmit }: {
  t: T; busy: boolean; error: string; onClose: () => void; onSubmit: (url: string) => void;
}) {
  const [url, setUrl] = useState('');
  const [validation, setValidation] = useState('');
  const submit = () => {
    const value = url.trim();
    if (!/^https?:\/\//i.test(value)) {
      setValidation(t('rendererNext.kb.importWebInvalid', '请输入 http:// 或 https:// 链接'));
      return;
    }
    setValidation('');
    onSubmit(value);
  };
  return <ContactsDialog title={t('rendererNext.kb.importWebTitle', '导入网页')}
    initialFocus="#kb-web-url" onClose={onClose}
    footer={<>
      <SharedButton role="secondary" attrs={{ 'data-kb-web-cancel': true }} disabled={busy}
        onClick={onClose} label={t('common.cancel', '取消')} />
      <SharedButton role="primary" attrs={{ 'data-kb-web-submit': true }} disabled={busy || !url.trim()}
        onClick={submit} label={busy ? t('rendererNext.kb.importWebWorking', '正在抓取网页…') : t('rendererNext.kb.import', '导入')} />
    </>}>
    <div className="kb-dialog-form" data-kb-web-dialog>
      <label htmlFor="kb-web-url">{t('rendererNext.kb.importWeb', '网页链接')}</label>
      <SharedField id="kb-web-url" type="url" attrs={{ 'data-kb-web-url': true, autocomplete: 'off', spellcheck: 'false' }}
        placeholder={t('rendererNext.kb.importWebPlaceholder', 'https://example.com/page')}
        value={url} onChange={value => { setUrl(value); setValidation(''); }} disabled={busy}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) submit();
        }} />
      {(validation || error) && <p className="plugin-install-error" role="alert" data-kb-web-error>{validation || error}</p>}
      {busy && <p role="status" data-kb-web-status>{t('rendererNext.kb.importWebWorking', '正在抓取网页…')}</p>}
    </div>
  </ContactsDialog>;
}
