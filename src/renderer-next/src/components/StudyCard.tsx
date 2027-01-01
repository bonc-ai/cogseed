import './study-card.css';
import { ContactsDialog } from "./ContactsDialog";
import { mindmapSvg } from "../api/kbMindmap";
import { quizIdentity, loadQuizProgress, quizStorageKey, type QuizQuestion, type QuizDraftState } from "../api/kbQuizFlow";
import { useState } from 'react';
import type { Study } from './studyResult';
import { folded, KnowledgeMindmapDialog } from './KnowledgeMindmapDialog';
import { KnowledgeQuizDialog } from './KnowledgeQuizDialog';
import { SharedButton } from './SharedFormControls';
import type { useI18n } from '../i18n';

export function StudyCard({
  data,
  spaceId,
  t,
  accountKey,
  identity, files, regenerate,
}: {
  data: Study;
  spaceId?: string | null;
  t: ReturnType<typeof useI18n>['t'];
  accountKey: string;
  identity: string; files?: string[]; regenerate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const scope = { kind: spaceId ? ('workspace' as const) : ('personal' as const), spaceId: spaceId ?? null, dir: '' };
  const root = data.kind === 'study-map' ? {
    label: data.title, children: data.branches.map(b => ({
      label: b.label, children: b.points.map(point => typeof point === 'string'
        ? {label:point,children:[]} : {label:point.label,children:point.points.map(label => ({label,children:[]}))}),
    })),
  } : null;
  const questions: QuizQuestion[] = data.kind === 'study-quiz' ? data.questions.map((q, index) => ({
    ...q, id: index + 1, type: q.type ?? 'single', options: q.options ?? [],
    answer: q.type === 'short' ? q.answer : q.options[q.correct],
  })) : [];
  const { fingerprint } = quizIdentity(scope, questions);
  const quizKey = identity + '-' + fingerprint;
  const progress = root ? null : loadQuizProgress(quizStorageKey({accountKey, scope, quizKey}), {
    scopeKey: [accountKey,scope.kind,scope.spaceId ?? '',scope.dir].join(':'), quizKey,
    answers:{}, skipped:{}, selfMark:{}, index:0, instant:false, phase:'answering',
  } as QuizDraftState);
  const title = root?.label ?? t('kb.quiz.card_title');
  const close = () => setOpen(false);
  const done = progress && Object.keys(progress.answers).filter(id => !progress.skipped[Number(id)]).length;
  const short = questions.filter(q => q.type === 'short').length;
  return <section className="study-card">
    <div><strong>{title}</strong>
      {!root && <small>{t('kb.quiz.card_mix',undefined,{s:questions.length-short,q:short})} · {done}/{progress?.practice?.length || questions.length}</small>}
      <SharedButton role="secondary" icon={root ? 'brain-circuit' : 'clipboard-list'}
        label={root ? t('libraryBot.openMap') : t(progress?.phase === 'results' ? 'kb.quiz.see_results'
          : done || progress?.index ? 'kb.quiz.close_confirm_keep' : 'kb.quiz.start')}
        attrs={{'data-study-open':true}} onClick={() => setOpen(true)} />
    </div>
    {files?.length ? <details><summary>{t('kb.quiz.view_sources', undefined, {count:files.length})}</summary>
      {files.map((file,i) => <p key={i}>{file}</p>)}</details> : null}
    {root && <div aria-hidden="true" className="study-thumb"
      dangerouslySetInnerHTML={{__html:mindmapSvg(root,'mind',folded(root))}} />}
    {open && <ContactsDialog title={title} initialFocus="[data-dialog-close]" closeLabel={t('common.close')}
      onClose={close} footer={null}>
      {root ? <KnowledgeMindmapDialog t={t} scope={scope} root={root}
        focusedDoc={'conversation-' + encodeURIComponent(identity)}
        onClose={close} onSource={() => {}} onDirty={() => {}} />
        : <KnowledgeQuizDialog attachmentOnly regenerate={regenerate} t={t} questions={questions} fingerprint={fingerprint}
          quizKey={quizKey} scope={scope} accountKey={accountKey} onClose={close} onSource={() => {}} />}
    </ContactsDialog>}
  </section>;
}
