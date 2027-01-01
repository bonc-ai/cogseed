import { useEffect, useMemo, useRef, useState } from 'react';
import { exportQuizMarkdown, exportQuizPdf, loadQuizProgress, quizHint, quizMarkdown,
  quizStorageKey, saveQuizProgress, scoreQuiz, sendQuizFeedback,
  type QuizDraftState, type QuizHint, type QuizQuestion } from '../api/kbQuizFlow';
import { openKbFile } from '../api/kb';
import type { KbLibraryScope } from '../api/kbCommon';
import type { useI18n } from '../i18n';
import { Checkbox, SharedButton, SharedField } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
type Props = {
  t: T; scope: KbLibraryScope; accountKey: string; fingerprint: string; quizKey: string;
  regenerate?: () => void; attachmentOnly?: boolean; questions: QuizQuestion[]; onSource: (path: string) => void; onClose: () => void;
};

function htmlEscape(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] || char));
}

export function KnowledgeQuizDialog({ regenerate, attachmentOnly, t, scope, accountKey, fingerprint, quizKey, questions: initialQuestions, onSource, onClose }: Props) {
  const scopeKey = [accountKey, scope.kind, scope.spaceId ?? '', scope.dir].join(':');
  const [state, setState] = useState<QuizDraftState>(() => loadQuizProgress(
    quizStorageKey({ accountKey, scope, quizKey }), {
      scopeKey, quizKey, answers: {}, skipped: {}, selfMark: {}, index: 0, instant: false, phase: 'answering',
    }));
  const [allQuestions, setQuestions] = useState(initialQuestions);
  const [revision, setRevision] = useState<QuizQuestion | null>(null);
  const subset = allQuestions.filter(q => state.practice?.includes(q.id));
  const questions = subset.length ? subset : allQuestions;
  const [hint, setHint] = useState<QuizHint | null>(null);
  const [hintState, setHintState] = useState<'idle' | 'loading' | 'error' | 'empty'>('idle');
  const [sourceState, setSourceState] = useState<'idle' | 'loading' | 'missing' | 'changed' | 'error'>('idle');
  const [actionError, setActionError] = useState('');
  const hydrated = useRef(false);
  const hintRequest = useRef(0);
  const index = Math.min(state.index, Math.max(0, questions.length - 1));
  const current = questions[index];
  const summary = useMemo(() => scoreQuiz(questions, state), [questions, state]);

  useEffect(() => {
    // The restored snapshot is already authoritative; never echo it back before
    // the user takes an action (empty generated quizzes would erase progress).
    if (!hydrated.current) { hydrated.current = true; return; }
    saveQuizProgress(quizStorageKey({ accountKey, scope, quizKey }), state);
  }, [accountKey, quizKey, scope.kind, scope.spaceId, scope.dir, state]);

  const update = (patch: Partial<QuizDraftState>) => {
    const next = { ...state, ...patch };
    saveQuizProgress(quizStorageKey({ accountKey, scope, quizKey }), next);
    setState(next);
  };
  useEffect(() => {
    hintRequest.current++;
    setHint(null); setHintState('idle'); setSourceState('idle'); setActionError('');
  }, [current.id, state.phase]);
  const restart = (practice?: number[]) => update({ practice, phase: 'answering', index: 0,
    answers: {}, skipped: {}, selfMark: {} });
  const answer = (value: string) => update({ skipped: { ...state.skipped, [current.id]: false },
    selfMark: Object.fromEntries(Object.entries(state.selfMark).filter(([id]) => Number(id) !== current.id)),
    answers: { ...state.answers, [current.id]: value } });
  const markSkipped = () => next({ skipped: { ...state.skipped, [current.id]: true } });
  const selfMark = (mark: 'right' | 'wrong') => update({ skipped:{...state.skipped,[current.id]:false}, selfMark: { ...state.selfMark, [current.id]: mark } });
  const next = (patch: Partial<QuizDraftState> = {}) => index + 1 >= questions.length
    ? update({ ...patch, phase: 'results', index: questions.length - 1 })
    : update({ ...patch, index: index + 1, phase: 'answering' });

  const requestHint = async (level: 1 | 2) => {
    const token = ++hintRequest.current;
    setHintState('loading'); setHint(null); setActionError('');
    try {
      const result = await quizHint(scope, { question: current, fingerprint, level });
      if (token !== hintRequest.current) return;
      setHint({ level, text: result.hint, snippet: result.snippet, source: result.source, reason: result.reason });
      setHintState(result.source === 'degraded' || result.covered === false ? 'empty' : 'idle');
    } catch {
      if (token === hintRequest.current) setHintState('error');
    }
  };
  const openOriginal = async () => {
    if (!current.source) return;
    setSourceState('loading'); setActionError('');
    try {
      const result = await openKbFile(current.source, scope.kind === 'workspace' && scope.spaceId ? scope.spaceId : undefined);
      if (!result.ok) { setSourceState('missing'); return; }
      const actual = result.relPath || result.path || current.source;
      if (actual !== current.source) { setSourceState('missing'); return; }
      if (hint?.snippet && result.content && !result.content.includes(hint.snippet.trim().slice(0, 40))) {
        setSourceState('changed');
        return;
      }
      setSourceState('idle');
      onSource(current.source);
    } catch { setSourceState('error'); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(quizMarkdown(t('kb.workbench.quiz_title', '测验'), questions, state)); }
    catch { setActionError(t('rendererNext.kb.copyFailed', '复制失败')); }
  };
  const download = async (kind: 'markdown' | 'pdf') => {
    setActionError('');
    try {
      const title = t('kb.workbench.quiz_title', '测验');
      const result = kind === 'markdown'
        ? await exportQuizMarkdown(quizMarkdown(title, questions, state), title)
        : await exportQuizPdf(`<html><body><pre>${htmlEscape(quizMarkdown(title, questions, state))}</pre></body></html>`, title);
      if (!result.ok && !result.canceled) setActionError(t('rendererNext.kb.exportFailed', '导出失败'));
    } catch { setActionError(t('rendererNext.kb.exportFailed', '导出失败')); }
  };
  const feedback = async (verdict: 'good' | 'bad') => {
    try { await sendQuizFeedback({ fingerprint, question: current, verdict, status: summary.items[index].status }); }
    catch { setActionError(t('rendererNext.kb.feedbackFailed', '反馈提交失败')); }
  };
  const singleStatus = current.type === 'single' && (state.instant || state.phase === 'results') && state.answers[current.id]
    ? summary.items[index].status : null;
  return <section data-kb-quiz-result-card><div data-kb-quiz-flow key={current.id} tabIndex={0} onKeyDown={event => {
    if (revision || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || state.phase === 'results') return;
    const optionIndex = ['a', 'b', 'c', 'd'].indexOf(event.key.toLowerCase());
    if (optionIndex >= 0 && current.type === 'single' && optionIndex < current.options.length) {
      event.preventDefault(); answer(current.options[optionIndex]);
    }
  }}>
    {state.phase === 'answering' && current && <>
      <header><strong>{t('rendererNext.kb.quizProgress', '第 {current}/{total} 题', { current: index + 1, total: questions.length })}</strong>
        <label className="kb-quiz-actions">{t('rendererNext.kb.quizInstant')}<Checkbox id="kb-quiz-instant" label={t('rendererNext.kb.quizInstant', '即时判分')} value={state.instant}
          onChange={value => update({ instant: value })} /></label>
      </header>
      <progress max={questions.length} value={index + 1} />
      {revision ? <div className="study-revision">
        <small>{t('kb.quiz.edit_note')}</small>
        <SharedField id="quiz-stem" kind="textarea" ariaLabel={t('kb.quiz.edit_title')} value={revision.question}
          onChange={question => setRevision({...revision,question})} />
        <SharedField id="quiz-answer" kind={revision.type === 'single' ? 'select' : 'textarea'}
          options={revision.options.map(value => ({value,label:value}))}
          ariaLabel={t('kb.quiz.correct_answer')} value={revision.answer}
          onChange={answer => setRevision({...revision,answer})} />
        <SharedField id="quiz-explain" kind="textarea" value={revision.explain} ariaLabel={t('kb.quiz.explain')}
          onChange={explain => setRevision({...revision,explain})} />
        <SharedButton role="ghost" label={t('kb.quiz.edit_cancel')} onClick={() => setRevision(null)} />
        <SharedButton role="primary" label={t('kb.quiz.edit_save')}
          disabled={!revision.question.trim() || !revision.answer.trim() || !revision.explain.trim()}
          onClick={() => {
            setQuestions(items => items.map(q => q.id === revision.id ? revision : q));
            setRevision(null);
          }} />
      </div> : <>
      <h3>{current.question}</h3>
      {current.type === 'single'
        ? <ol data-kb-quiz-options>{current.options.slice(0, 4).map((option, optionIndex) => <li key={option}>
          <SharedButton role={state.answers[current.id] === option ? 'primary' : 'secondary'}
            label={`${String.fromCharCode(65 + optionIndex)}. ${option}`}
            attrs={{ 'data-kb-quiz-option': option }} onClick={() => answer(option)} />
        </li>)}</ol>
        : <SharedField id={'kb-quiz-answer-' + current.id} kind="textarea" value={state.answers[current.id] || ''}
          ariaLabel={current.question} onChange={answer} />}
      {singleStatus && <p>{current.explain}</p>}
      {singleStatus && <p role="status">{singleStatus === 'right'
        ? t('rendererNext.kb.correct', '回答正确') : t('rendererNext.kb.incorrect', '回答有误')}</p>}
      {current.type === 'short' && state.answers[current.id]?.trim() && <div className="kb-quiz-actions" data-kb-quiz-self>
        <p>{t('kb.quiz.reference')} · {current.answer}</p>
        <small>{t('kb.quiz.short_self_mark')}</small>
        <SharedButton role={state.selfMark[current.id] === 'right' ? 'primary' : 'secondary'} size="sm" label={t('rendererNext.kb.correct', '回答正确')}
          attrs={{ 'data-kb-quiz-right': true }} onClick={() => selfMark('right')} />
        <SharedButton role={state.selfMark[current.id] === 'wrong' ? 'primary' : 'secondary'} size="sm" label={t('rendererNext.kb.incorrect', '回答有误')}
          attrs={{ 'data-kb-quiz-wrong': true }} onClick={() => selfMark('wrong')} />
      </div>}
      <div className="kb-quiz-actions">
        <SharedButton role="ghost" size="sm" label={t('kb.quiz.edit')} onClick={() => setRevision(current)} />
        {attachmentOnly && current.hint && <details><summary>{t('kb.quiz.hint')}</summary>{current.hint}</details>}
        {attachmentOnly && current.excerpt && <details><summary>{t('kb.quiz.original')} · {current.file}</summary>
          <blockquote>{current.excerpt}</blockquote></details>}
        {!attachmentOnly && <><SharedButton role="ghost" size="sm" label={t('kb.quiz.hint', '提示')} disabled={hintState === 'loading'}
          attrs={{ 'data-kb-quiz-hint': '1' }} onClick={() => void requestHint(1)} />
        <SharedButton role="ghost" size="sm" label={t('kb.quiz.original', '原文片段')} disabled={hintState === 'loading'}
          attrs={{ 'data-kb-quiz-hint': '2' }} onClick={() => void requestHint(2)} /></>}
        {current.source && <SharedButton role="ghost" size="sm" label={t('kb.quiz.view_source', '查看来源')}
          attrs={{ 'data-kb-quiz-source': true }} onClick={() => void openOriginal()} />}
        <SharedButton role="ghost" size="sm" label={t('kb.quiz.good', '优质')} onClick={() => void feedback('good')} />
        <SharedButton role="ghost" size="sm" label={t('kb.quiz.bad', '劣质')} onClick={() => void feedback('bad')} />
        <SharedButton role="ghost" size="sm" label={t('kb.quiz.skip', '跳过')} attrs={{ 'data-kb-quiz-skip': true }} onClick={markSkipped} />
      </div>
      {hintState === 'loading' && <p role="status">{t('rendererNext.kb.quizHintLoading', '正在生成提示…')}</p>}
      {hintState === 'error' && <p role="alert">{t('rendererNext.kb.quizHintFailed', '提示生成失败')}</p>}
      {hintState === 'empty' && <p role="status">{t('rendererNext.kb.quizHintEmpty', '材料中没有直接相关的提示。')}</p>}
      {hint && <section data-kb-quiz-hint-result>
        <strong>{hint.level === 1 ? t('kb.quiz.hint', '提示') : t('kb.quiz.original', '原文片段')}</strong>
        <blockquote>{hint.text ?? hint.snippet ?? ''}</blockquote>
      </section>}
      {sourceState !== 'idle' && <p role={sourceState === 'loading' ? 'status' : 'alert'} data-kb-quiz-source-status={sourceState}>
        {sourceState === 'loading' ? t('rendererNext.kb.opening', '正在读取原文…')
          : sourceState === 'missing' ? t('kb.workbench.qa_source_missing', '没在当前知识库里找到来源文档：{name}', { name: current.source ?? '' })
            : sourceState === 'changed' ? t('rendererNext.kb.sourceChanged', '原文已更改，请刷新索引后重新提问。')
              : t('rendererNext.kb.treeFailed', '读取目录失败')}
      </p>}
      <div className="kb-quiz-actions">
        <SharedButton role="ghost" label={t('common.back', '返回')} disabled={index === 0} onClick={() => update({ index: index - 1 })} />
        <SharedButton role="primary" label={index + 1 === questions.length ? t('kb.quiz.view_results', '查看结果') : t('rendererNext.kb.quizNext', '下一题')}
          attrs={{ 'data-kb-quiz-next': true }} disabled={!state.answers[current.id]?.trim() || (current.type === 'short' && !state.selfMark[current.id])}
          onClick={() => next()} />
      </div></>}
    </>}
    {state.phase === 'results' && <section data-kb-quiz-results>
      <h3>{t('rendererNext.kb.quizScore', '答对 {right} · 答错 {wrong} · 跳过 {skipped}', { right: summary.right, wrong: summary.wrong, skipped: summary.skipped })}</h3>
      <strong>{t('kb.quiz.score', undefined, {right: summary.right, total: summary.total})} · {summary.percent}%</strong>
      <details><summary>{t('kb.quiz.menu_mode')}</summary><ol>{questions.map((item, itemIndex) => <li key={item.id}>
        <p>{item.question}</p>
        <p>{t('kb.quiz.your_answer')} · {state.skipped[item.id] ? t('kb.quiz.mark_skipped') : state.answers[item.id]}</p>
        <p>{t('kb.quiz.correct_answer', '正确答案')} · {item.answer}</p>
        <p>{item.explain}</p>
        <p data-kb-quiz-status={summary.items[itemIndex].status}>{summary.items[itemIndex].status === 'right'
          ? t('rendererNext.kb.correct', '回答正确') : summary.items[itemIndex].status === 'wrong'
            ? t('rendererNext.kb.incorrect', '回答有误') : t('rendererNext.kb.skipped', '已跳过')}</p>
      </li>)}</ol></details>
      <div className="kb-quiz-actions">
        {summary.wrong + summary.skipped > 0 && <SharedButton role="secondary"
          label={t('kb.quiz.practice_wrong', undefined, { count: summary.wrong + summary.skipped })}
          onClick={() => restart(summary.items.filter(x => x.status !== 'right').map(x => x.id))} />}
        {summary.skipped > 0 && <SharedButton role="secondary"
          label={t('kb.quiz.back_skipped', undefined, {count: summary.skipped})}
          onClick={() => restart(summary.items.filter(x => x.status === 'skipped').map(x => x.id))} />}
        {regenerate && <SharedButton role="secondary" label={t('kb.quiz.regenerate')}
          onClick={() => {onClose(); regenerate();}} />}
        <SharedButton role="primary" label={t('kb.quiz.retest')} onClick={() => restart()} />
      </div>
    </section>}
    <div className="kb-quiz-actions">
      {state.phase === 'results' && <SharedButton role="secondary" label={t('rendererNext.kb.quizAgain', '继续作答')} onClick={() => update({ phase: 'answering' })} />}
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.exportMarkdown', '导出 Markdown')} onClick={() => void download('markdown')} />
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.exportPdf', '导出 PDF')} onClick={() => void download('pdf')} />
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.copy', '复制')} onClick={() => void copy()} />
      <SharedButton role="ghost" size="sm" label={t('common.close', '关闭')} attrs={{ 'data-kb-workflow-close': true }} onClick={onClose} />
    </div>
    {actionError && <p role="alert">{actionError}</p>}
  </div></section>;
}
