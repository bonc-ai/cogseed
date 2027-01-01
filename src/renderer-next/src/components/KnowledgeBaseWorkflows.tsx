import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  generateMindmap, generateQuiz, generateSummary, type LibraryAnswerEvent,
  type Evidence,
} from '../api/kbWorkflows';
import type { KbQaCitation } from '../api/kbQaAgent';
import type { KbAccountGeneration, KbLibraryScope } from '../api/kbCommon';
import type { KbNode } from '../api/kb';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { documentButton } from './documentControls';
import { noteMarkup } from './knowledgeDocumentMarkup';
import { Checkbox, SharedButton, SharedField } from './SharedFormControls';
import { KnowledgeQaPanel } from './KnowledgeQaPanel';
import { KnowledgeQuizDialog } from './KnowledgeQuizDialog';
import { KnowledgeMindmapDialog } from './KnowledgeMindmapDialog';
import { quizIdentity } from '../api/kbQuizFlow';

type T = ReturnType<typeof useI18n>['t'];
type Workflow = 'summary' | 'quiz' | 'mindmap' | 'qa';
type Result =
  | { kind: 'summary'; value: Awaited<ReturnType<typeof generateSummary>> }
  | { kind: 'quiz'; value: Awaited<ReturnType<typeof generateQuiz>> }
  | { kind: 'mindmap'; value: Awaited<ReturnType<typeof generateMindmap>> };

// Reserve only the exact ranges attested by Main. Render and sanitize the
// whole document once, then insert shared controls into visible text nodes.
function answerMarkup(answer: LibraryAnswerEvent, t: T) {
  const { text, citations } = answer;
  if (!citations?.length) return noteMarkup(text, 'preview');
  const marker = 'KBCITE' + crypto.randomUUID().replaceAll('-', '');
  let cursor = 0;
  let prepared = '';
  citations.forEach(({ start, end }, index) => {
    prepared += text.slice(cursor, start) + marker + index + 'END';
    cursor = end;
  });
  const template = document.createElement('template');
  template.innerHTML = noteMarkup(prepared + text.slice(cursor), 'preview');
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) if (walker.currentNode.nodeValue?.includes(marker)) nodes.push(walker.currentNode as Text);
  const pattern = new RegExp(marker + '(\\d+)END', 'g');
  for (const node of nodes) {
    const fragment = document.createDocumentFragment();
    cursor = 0;
    for (const match of node.data.matchAll(pattern)) {
      const { start, end, ref } = citations[Number(match[1])];
      fragment.append(node.data.slice(cursor, match.index));
      if (node.parentElement?.closest('a,pre')) {
        fragment.append(text.slice(start, end));
      } else {
        const button = document.createElement('template');
        button.innerHTML = documentButton({
          label: t('rendererNext.kb.chunk', '片段 {n}', { n: ref.chunkIdx }),
          title: ref.path, role: 'ghost', size: 'sm',
          attrs: { 'data-kb-workflow-citation': ref.path, 'data-kb-chunk': ref.chunkIdx,
            'data-kb-occurrence': match[1], 'aria-label': ref.path + '#chunk ' + ref.chunkIdx },
        });
        fragment.append(button.content);
      }
      cursor = match.index + match[0].length;
    }
    fragment.append(node.data.slice(cursor));
    node.replaceWith(fragment);
  }
  return template.innerHTML;
}

function Answer({ answer, t, onSource, checkSource }: {
  answer: LibraryAnswerEvent;
  t: T;
  onSource: (path: string, citation?: Evidence) => void;
  checkSource: (ref: Evidence) => Promise<'changed' | 'missing' | 'ready'>;
}) {
  const html = useMemo(() => answerMarkup(answer, t), [answer, t]);
  const [selected, setSelected] = useState<Evidence>();
  const [state, setState] = useState<'loading' | 'changed' | 'missing' | 'ready' | 'error'>('loading');
  const excerpt = useRef<HTMLElement>(null);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);

  const inspect = async (ref: Evidence, jump = false) => {
    const id = ++request.current;
    setSelected(ref);
    setState('loading');
    try {
      const status = await checkSource(ref);
      if (request.current !== id) return;
      setState(status);
      if (status === 'ready' && jump) onSource(ref.path, ref);
    } catch {
      if (request.current === id) setState('error');
    }
  };

  useEffect(() => { if (selected) excerpt.current?.focus(); }, [selected]);
  return <>
    <div className="kb-workflow-answer markdown-body" dangerouslySetInnerHTML={{ __html: html }}
      onClick={event => {
        const button = (event.target as Element).closest<HTMLButtonElement>('button[data-kb-occurrence]');
        const ref = button && answer.citations?.[Number(button.dataset.kbOccurrence)]?.ref;
        if (ref) void inspect(ref);
      }} />
    {!!answer.materials?.length && <div data-kb-retrieved>
      <p>{answer.overview ? t('kb.workbench.qa_sources', '资料来源 · {count}', { count: answer.materials.length })
        : t('rendererNext.kb.retrieved', '检索到的资料（回答未标注引用）')}</p>
      {answer.materials.map((ref, index) => <SharedButton key={index} role="ghost"
        label={answer.overview ? ref.path : ref.path + ' · ' + t('rendererNext.kb.chunk', '片段 {n}', { n: ref.chunkIdx })}
        onClick={() => answer.overview ? onSource(ref.path) : void inspect(ref)} />)}
    </div>}
    {selected && <section ref={excerpt} tabIndex={-1} data-kb-excerpt aria-live="polite">
      <strong>{selected.path} · {t('rendererNext.kb.chunk', '片段 {n}', { n: selected.chunkIdx })}</strong>
      <blockquote>{selected.snippet}</blockquote>
      {state === 'loading' && <p role="status">{t('rendererNext.kb.opening', '正在读取原文…')}</p>}
      {state === 'missing' && <p role="alert">{t('kb.workbench.qa_source_missing', '没在当前知识库里找到来源文档：{name}', { name: selected.path })}</p>}
      {state === 'changed' && <p role="alert">{t('rendererNext.kb.sourceChanged', '原文已更改，请刷新索引后重新提问。')}</p>}
      {state === 'error' && <p role="alert">{t('rendererNext.kb.treeFailed', '读取目录失败')}</p>}
      <SharedButton label={t('kb.workbench.qa_jump_source', '跳转到原文')} disabled={state !== 'ready'}
        attrs={{ 'data-kb-jump-source': true }} onClick={() => void inspect(selected, true)} />
    </section>}
  </>;
}

export function KnowledgeBaseWorkflows({ t, scope, accountGeneration, accountKey, documents, checked, focusedDoc, autoMindmap, useDock, assistantView, onWorkflow, onSource, checkSource, qaCheckSource, qaOnSource }: {
  t: T;
  scope: KbLibraryScope;
  accountGeneration: KbAccountGeneration;
  accountKey: string;
  documents: KbNode[];
  checked: string[];
  focusedDoc?: string;
  autoMindmap?: { token: number; paths: string[] } | null;
  useDock?: boolean;
  assistantView?: 'qa' | 'analysis' | 'quiz' | 'mindmap' | null;
  onWorkflow?: (view: 'qa' | 'analysis' | 'quiz' | 'mindmap', paths?: string[]) => void;
  onSource: (path: string, citation?: Evidence) => void;
  checkSource: (ref: Evidence) => Promise<'changed' | 'missing' | 'ready'>;
  qaCheckSource: (citation: KbQaCitation) => Promise<'changed' | 'missing' | 'ready'>;
  qaOnSource: (path: string, citation?: KbQaCitation) => void;
}) {
  const [view, setView] = useState<Workflow | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [mindmapDirty, setMindmapDirty] = useState(false);
  const [confirmMindmapClose, setConfirmMindmapClose] = useState(false);
  const [error, setError] = useState('');
  const revision = useRef(0);
  useEffect(() => {
    if (!autoMindmap?.paths.length) return;
    void generate('mindmap', autoMindmap.paths);
  }, [autoMindmap?.token]);
  const close = () => {
    if (view === 'mindmap' && mindmapDirty) {
      setConfirmMindmapClose(true);
      return;
    }
    revision.current += 1;
    setMindmapDirty(false);
    setConfirmMindmapClose(false);
    setView(null);
    setBusy(false);
    setError('');
    setResult(null);
    setSelected([]);
  };
  const labels: Record<Workflow, string> = {
    summary: t('kb.workbench.analysis_generate', '生成 AI 解析'),
    quiz: t('kb.workbench.gen_quiz', '生成测验'),
    mindmap: t('kb.workbench.gen_mindmap', '生成脑图'),
    qa: t('kb.workbench.qa_hint_title', '基于知识库问答'),
  };
  const generationFailed = t('rendererNext.kb.generationFailed', '生成失败，请检查当前库的索引和模型连接后重试。');

  const generate = async (kind: Exclude<Workflow, 'qa'>, paths?: string[]) => {
    const token = ++revision.current;
    setView(kind);
    if (kind === 'mindmap') setSelected(paths ?? []);
    setResult(null);
    setError('');
    setBusy(true);
    try {
      let next: Result;
      if (kind === 'summary') next = { kind, value: await generateSummary(scope) };
      else if (kind === 'quiz') next = { kind, value: await generateQuiz(scope) };
      else {
        const selection = paths?.length === 1 ? { doc: paths[0] } : paths?.length ? { docs: paths } : undefined;
        const value = await generateMindmap(scope, selection);
        if (paths && (value.scope !== (paths.length === 1 ? 'doc' : 'docs') ||
          value.files.length !== paths.length || !paths.every(path => value.files.some(file => file.normalize() === path.normalize())))) {
          throw new Error(t('rendererNext.kb.selectionMismatch', '所选资料与实际读取的资料不一致，请刷新索引后重试。'));
        }
        next = { kind, value };
      }
      if (revision.current !== token) return;
      if (next.value.source === 'degraded') {
        const reason = next.value.reason;
        const empty = reason === 'empty' || (next.kind === 'summary' && !next.value.docs.length);
        setError(empty ? t('rendererNext.kb.noReady', '当前目录没有可用的索引，请导入资料或等待索引完成。')
          : reason === 'timeout' ? t('rendererNext.kb.timeout', '生成超时，请稍后重试。')
          : reason === 'unparsable' ? t('kb.workbench.quiz_fail_unparsable', '未能生成有效题目，请重试。')
          : generationFailed);
        if (next.kind === 'summary' && next.value.docs.length) setResult(next);
      } else setResult(next);
    } catch (cause) {
      if (revision.current === token) setError(cause instanceof Error ? cause.message : generationFailed);
    } finally {
      if (revision.current === token) setBusy(false);
    }
  };

  let content: ReactNode = null;
  if (view === 'qa') {
    content = <KnowledgeQaPanel key={accountKey + ':' + scope.kind + ':' + (scope.spaceId ?? '') + ':' + scope.dir}
      t={t} scope={scope} accountGeneration={accountGeneration} accountKey={accountKey}
      onSource={(path, citation) => { close(); qaOnSource(path, citation); }} checkSource={qaCheckSource} />;
  } else if (result?.kind === 'summary') {
    content = <>{result.value.source !== 'degraded' && <p>{result.value.oneLiner}</p>}<ul>{result.value.docs.map(doc => <li key={doc.file}>
      <SharedButton role="ghost" label={doc.name.trim() || doc.file} onClick={() => { close(); onSource(doc.file); }} />
      <p>{doc.text}</p>
    </li>)}</ul></>;
  } else if (result?.kind === 'quiz') {
    content = <KnowledgeQuizDialog t={t} scope={scope} accountKey={accountKey}
      fingerprint={quizIdentity(scope, result.value.questions).fingerprint}
      quizKey={quizIdentity(scope, result.value.questions).quizKey}
      questions={result.value.questions} onSource={path => { close(); onSource(path); }} onClose={close} />;
  } else if (result?.kind === 'mindmap') {
    content = <KnowledgeMindmapDialog t={t} scope={scope} focusedDoc={focusedDoc} root={result.value.root}
      onDirty={setMindmapDirty} onSource={path => { close(); onSource(path); }} onClose={close} />;
  } else if (view === 'mindmap' && !busy) {
    content = <div data-kb-mindmap-selection>{documents.map((file, index) =>
      <div key={file.path} data-kb-workflow-document={file.path}>
        <span><Checkbox id={'kb-workflow-doc-' + index} label={file.path} value={selected.includes(file.path)}
          disabled={selected.length >= 10 && !selected.includes(file.path)}
          onChange={checked => setSelected(prior => checked ? [...prior, file.path] : prior.filter(path => path !== file.path))} /></span>
        <label htmlFor={'kb-workflow-doc-' + index}>{file.path}</label>
      </div>)}
    </div>;
  }

  return <>
    <div className="kb-toolbar" data-kb-workflows>
      <SharedButton role="ghost" icon="message-square" label={t('rendererNext.kb.ask', '提问')}
        attrs={{ 'data-kb-workflow': 'qa', title: labels.qa, 'aria-current': assistantView === 'qa' ? 'true' : undefined }}
        onClick={() => useDock && onWorkflow ? onWorkflow('qa') : setView('qa')} />
      <SharedButton role="ghost" icon="sparkles" label={t('rendererNext.kb.analyze', 'AI 解析')}
        attrs={{ 'data-kb-workflow': 'summary', title: labels.summary, 'aria-current': assistantView === 'analysis' ? 'true' : undefined }}
        onClick={() => useDock && onWorkflow ? onWorkflow('analysis') : void generate('summary')} />
      <SharedButton role="ghost" icon="clipboard-list" label={t('kb.workbench.quiz_title', '测验')}
        attrs={{ 'data-kb-workflow': 'quiz', title: labels.quiz, 'aria-current': assistantView === 'quiz' ? 'true' : undefined }}
        onClick={() => useDock && onWorkflow ? onWorkflow('quiz') : void generate('quiz')} />
      <SharedButton role="ghost" icon="brain-circuit"
        label={t('kb.workbench.untitled_mindmap', '脑图') + (checked.length ? ` (${checked.length})` : '')}
        attrs={{ 'data-kb-workflow': 'mindmap', title: labels.mindmap, 'aria-current': assistantView === 'mindmap' ? 'true' : undefined }}
        onClick={() => {
          if (useDock && onWorkflow) return onWorkflow('mindmap', checked.length ? checked : undefined);
          if (checked.length) return void generate('mindmap', checked);
          return documents.length >= 2 ? setView('mindmap') : void generate('mindmap');
        }} />
      {focusedDoc && <SharedButton role="ghost" label={t('rendererNext.kb.docMap', '本文脑图')}
        attrs={{ 'data-kb-workflow': 'document-mindmap' }} onClick={() => {
          if (useDock && onWorkflow) return onWorkflow('mindmap', [focusedDoc]);
          return void generate('mindmap', [focusedDoc]);
        }} />}
    </div>
    {!useDock && view && <ContactsDialog title={labels[view]} initialFocus={view === 'qa' ? '#kb-workflow-question' : '[data-kb-workflow-close]'} onClose={close} footer={<>
      <SharedButton role="ghost" label={t('common.close', '关闭')} attrs={{ 'data-kb-workflow-close': true }} onClick={close} />
      {error && (view === 'quiz' || view === 'summary') && <SharedButton role="primary" label={t('rendererNext.retry', '重试')}
        onClick={() => void generate(view)} />}
      {view === 'mindmap' && !result && <>
        <SharedButton role="secondary" label={scope.dir ? t('rendererNext.kb.dirMap', '生成目录脑图') : t('rendererNext.kb.mindmapLibrary', '生成全库脑图')}
          disabled={busy} onClick={() => void generate('mindmap')} />
        <SharedButton role="primary" label={labels.mindmap}
          attrs={{ 'data-kb-workflow-run': true }} disabled={busy || !selected.length}
          onClick={() => void generate('mindmap', selected)} />
      </>}
    </>}>
      <div data-kb-workflow-result={view}>
        {busy && <p role="status">{t('chat.stream.current_generating', '正在生成…')}</p>}
        {error && <p role="alert">{error}</p>}
        {content}
      </div>
    </ContactsDialog>}
    {confirmMindmapClose && <ContactsDialog alert title={t('rendererNext.kb.mindmapUnsavedTitle', '未保存的脑图')}
      description={t('rendererNext.kb.mindmapUnsavedConfirm', '脑图尚未保存，确定关闭？')}
      initialFocus="[data-kb-mindmap-cancel-close]" onClose={() => setConfirmMindmapClose(false)}
      footer={<>
        <SharedButton role="secondary" label={t('common.cancel', '取消')} attrs={{ 'data-kb-mindmap-cancel-close': true }}
          onClick={() => setConfirmMindmapClose(false)} />
        <SharedButton role="danger" label={t('rendererNext.kb.discardClose', '放弃并关闭')}
          attrs={{ 'data-kb-mindmap-discard-close': true }} onClick={() => {
            revision.current += 1;
            setMindmapDirty(false);
            setConfirmMindmapClose(false);
            setView(null);
            setBusy(false);
            setError('');
            setResult(null);
            setSelected([]);
          }} />
      </>}>
      <p>{t('rendererNext.kb.unsaved', '未保存')}</p>
    </ContactsDialog>}
  </>;
}
