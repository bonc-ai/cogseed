import { pickKbQaAttachments, type KbQaAttachment } from '../api/kbQaAgent';
import { SharedButton } from './SharedFormControls';
import type { useI18n } from '../i18n';

type T = ReturnType<typeof useI18n>['t'];
export const KB_QA_ATTACHMENT_LIMIT = 5;

export function KnowledgeQaAttachments({ t, attachments, busy, onChange, compact = false }: {
  t: T; attachments: KbQaAttachment[]; busy: boolean; onChange: (value: KbQaAttachment[]) => void; compact?: boolean;
}) {
  const full = attachments.length >= KB_QA_ATTACHMENT_LIMIT;
  return <div data-kb-qa-attachments aria-live="polite">
    <div className="kb-attachment-tools">
      <SharedButton icon="paperclip" role="ghost" size="sm" iconOnly={compact}
        label={t('rendererNext.kb.qaAttach', '附件 ({count}/5)', { count: attachments.length })}
        disabled={busy || full} onClick={() => void pickKbQaAttachments(attachments.length).then(rows => rows.length && onChange([...attachments, ...rows]))} />
    </div>
    {attachments.length > 0 && <ul>{attachments.map((item, index) => <li key={item.path}>
      <span>{item.name}</span>
      <SharedButton iconOnly icon="x" role="ghost" size="sm" disabled={busy}
        label={t('rendererNext.kb.qaRemoveAttachment', '移除附件 {name}', { name: item.name })}
        attrs={{ 'data-kb-qa-attachment-remove': item.path }} onClick={() => onChange(attachments.filter((_, current) => current !== index))} />
    </li>)}</ul>}
    {full && <p role="status">{t('rendererNext.kb.qaAttachmentLimit', '最多只能添加 5 个附件。')}</p>}
  </div>;
}
