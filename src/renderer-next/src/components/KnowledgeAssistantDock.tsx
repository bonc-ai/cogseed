import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  generateMindmap, generateQuiz, generateSummary, type MindNode,
} from '../api/kbWorkflows';
import { quizIdentity } from '../api/kbQuizFlow';
import type { KbAccountGeneration, KbLibraryScope } from '../api/kbCommon';
import type { KbNode } from '../api/kb';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Checkbox, SharedButton } from './SharedFormControls';
import { KnowledgeQaPanel } from './KnowledgeQaPanel';
import { KnowledgeQuizDialog } from './KnowledgeQuizDialog';
import { KnowledgeMindmapDialog } from './KnowledgeMindmapDialog';
import type { KbQaCitation } from '../api/kbQaAgent';
import type { Evidence } from '../api/kbWorkflows';
import type { WorkbenchBreakpoint } from './KnowledgeWorkbenchShell';

type T = ReturnType<typeof useI18n>['t'];
export type AssistantView = 'qa' | 'analysis' | 'quiz' | 'mindmap';
type Workflow = Exclude<AssistantView, 'qa'>;
type Result =
  | { kind: 'analysis'; value: Awaited<ReturnType<typeof generateSummary>> }
  | { kind: 'quiz'; value: Awaited<ReturnType<typeof generateQuiz>> }
  | { kind: 'mindmap'; value: Awaited<ReturnType<typeof generateMindmap>> };

export function KnowledgeAssistantDock({
  t, scope, accountGeneration, accountKey, documents, contentCount, checked, focusedDoc, libraryName,
  open, view, breakpoint = 'wide', autoMindmap, workflowRequest,
  onOpenChange, onViewChange, onSource, checkSource, qaCheckSource, qaOnSource,
}: {
  t: T;
  scope: KbLibraryScope;
  accountGeneration: KbAccountGeneration;
  accountKey: string;
  documents: KbNode[];
  contentCount?: number;
  checked: string[];
  focusedDoc?: string;
  libraryName: string;
  open: boolean;
  view: AssistantView | null;
  breakpoint?: WorkbenchBreakpoint;
  autoMindmap?: { token: number; paths: string[] } | null;
  workflowRequest?: { token: number; paths?: string[] } | null;
  onOpenChange: (open: boolean) => void;
  onViewChange: (view: AssistantView | null) => void;
  onSource: (path: string, citation?: Evidence) => void;
  checkSource: (ref: Evidence) => Promise<'changed' | 'missing' | 'ready'>;
  qaCheckSource: (citation: KbQaCitation) => Promise<'changed' | 'missing' | 'ready'>;
  qaOnSource: (path: string, citation?: KbQaCitation) => void;
}) {
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [mindmapDirty, setMindmapDirty] = useState(false);
  const revision = useRef(0);
  const autoMindmapToken = useRef<number | null>(null);
  const workflowRequestToken = useRef<number | null>(null);
  const narrow = breakpoint === 'narrow';
  const labels: Record<AssistantView, string> = {
    qa: t('rendererNext.kb.ask', '提问'),
    analysis: t('rendererNext.kb.analyze', 'AI 解析'),
    quiz: t('kb.workbench.quiz_title', '测验'),
    mindmap: t('kb.workbench.untitled_mindmap', '脑图'),
  };

  const generate = useCallback(async (kind: Workflow, paths?: string[]) => {
    const token = ++revision.current;
    setBusy(true); setError(''); setResult(null);
    if (kind === 'mindmap') setSelected(paths ?? []);
    const generationFailed = t('rendererNext.kb.generationFailed', '生成失败，请检查当前库的索引和模型连接后重试。');
    try {
      let next: Result;
      if (kind === 'analysis') next = { kind, value: await generateSummary(scope) };
      else if (kind === 'quiz') next = { kind, value: await generateQuiz(scope) };
      else {
        const selection = paths?.length === 1 ? { doc: paths[0] } : paths?.length ? { docs: paths } : undefined;
        const value = await generateMindmap(scope, selection);
        if (paths && (value.scope !== (paths.length === 1 ? 'doc' : 'docs') ||
          value.files.length !== paths.length ||
          !paths.every(path => value.files.some(file => file.normalize() === path.normalize())))) {
          throw new Error(t('rendererNext.kb.selectionMismatch', '所选资料与实际读取的资料不一致，请刷新索引后重试。'));
        }
        next = { kind, value };
      }
      if (revision.current !== token) return;
      if (next.value.source === 'degraded') {
        const reason = next.value.reason;
        const empty = reason === 'empty' || (next.kind === 'analysis' && !next.value.docs.length);
        setError(empty ? t('rendererNext.kb.noReady', '当前目录没有可用的索引，请导入资料或等待索引完成。')
          : reason === 'timeout' ? t('rendererNext.kb.timeout', '生成超时，请稍后重试。')
            : reason === 'unparsable' ? t('kb.workbench.quiz_fail_unparsable', '未能生成有效题目，请重试。')
              : generationFailed);
        if (next.kind === 'analysis' && next.value.docs.length) setResult(next);
      } else setResult(next);
    } catch (cause) {
      if (revision.current === token) setError(cause instanceof Error ? cause.message : generationFailed);
    } finally {
      if (revision.current === token) setBusy(false);
    }
  }, [accountGeneration, scope.kind, scope.spaceId, scope.dir, t]);

  // Scope or account changes invalidate every derived result immediately; late
  // IPC responses are then dropped by the monotonic revision token.
  useEffect(() => {
    revision.current += 1;
    setBusy(false); setError(''); setResult(null); setSelected([]); setMindmapDirty(false);
  }, [scope.kind, scope.spaceId, scope.dir, accountGeneration.current]);

  useEffect(() => {
    if (!autoMindmap?.paths.length || autoMindmapToken.current === autoMindmap.token) return;
    autoMindmapToken.current = autoMindmap.token;
    void generate('mindmap', autoMindmap.paths);
  }, [autoMindmap?.token, autoMindmap?.paths, generate]);

  useEffect(() => {
    if (!workflowRequest || !view || view === 'qa') return;
    // A stale request must not replay when the legacy card changes the active
    // view; otherwise its direct action and the old toolbar token race.
    if (workflowRequestToken.current === workflowRequest.token) return;
    workflowRequestToken.current = workflowRequest.token;
    if (view === 'mindmap' && !workflowRequest.paths) return;
    void generate(view, workflowRequest.paths);
  }, [generate, view, workflowRequest?.token, workflowRequest?.paths]);

  const cancelWorkflow = () => {
    revision.current += 1;
    setBusy(false); setError('');
  };
  const closeWorkflow = () => {
    if (view === 'mindmap' && mindmapDirty) return;
    revision.current += 1;
    setMindmapDirty(false); setResult(null); setError(''); setSelected([]);
    onViewChange(null);
  };
  // Card actions are explicit user choices. The legacy card never begins a
  // workflow on mount, and changing the view keeps the late-response guards
  // and existing result ownership in generate() intact.
  const startWorkflow = (kind: Workflow, paths?: string[]) => {
    onViewChange(kind);
    void generate(kind, paths);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (narrow && open && event.key === 'Escape') { event.preventDefault(); onOpenChange(false); }
  };
  const analysisSlot = view === 'analysis' && <section className="kb-assistant-card" data-kb-analysis-result
    data-kb-workflow-result="analysis">
    <header><strong>{labels.analysis}</strong>
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.assistantRegenerate', '重新生成')}
        attrs={{ 'data-kb-workflow-regenerate': true }} onClick={() => void generate('analysis')} /></header>
    {busy && <p role="status" data-kb-workflow-progress>
      {t('chat.stream.current_generating', '正在生成…')}
      <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.assistantCancel', '取消')}
        attrs={{ 'data-kb-workflow-cancel': true }} onClick={cancelWorkflow} />
    </p>}
    {error && <p role="alert">{error}</p>}
    {!busy && !result && <SharedButton role="primary" label={t('kb.workbench.analysis_generate', '生成 AI 解析')}
      attrs={{ 'data-kb-workflow-run': true }} onClick={() => void generate('analysis')} />}
    {result?.kind === 'analysis' && <>
      {result.value.source !== 'degraded' && <p>{result.value.oneLiner}</p>}
      <SharedButton role="ghost" size="sm" label={t('common.close', '关闭')}
        attrs={{ 'data-kb-workflow-close': true }} onClick={closeWorkflow} />
      <ul>{result.value.docs.map(doc => <li key={doc.file}>
        <SharedButton role="ghost" label={doc.name.trim() || doc.file} onClick={() => onSource(doc.file)} />
        <p>{doc.text}</p>
      </li>)}</ul>
    </>}
  </section>;
  return <div className={narrow ? 'kb-assistant-dock is-narrow' : 'kb-assistant-dock'}
    data-kb-assistant-dock data-kb-assistant-open={open ? 'true' : 'false'} hidden={!open}
    {...(narrow && open ? { role: 'dialog', 'aria-modal': true, 'aria-label': t('rendererNext.kb.assistantWorkspace', 'AI 工作区'), 'data-kb-assistant-drawer': true, 'data-kb-assistant-escape': true } : {})}
    onKeyDown={onKeyDown} aria-hidden={!open}>
    <header className="kb-assistant-header" data-kb-assistant-header>
      <div className="kb-assistant-title">
        <strong className="kb-assistant-library-chip" data-kb-assistant-library>
          <Icon name="panel" />{libraryName}
        </strong>
        <span className="kb-assistant-local">
          <span className="kb-local-dot" aria-hidden="true" />
          {t('kb.workbench.right_local', '本地推理 · 资料不上云')}
        </span>
      </div>
      <div className="kb-assistant-actions">
        <SharedButton role="ghost" iconOnly icon="x" size="sm"
          label={t('rendererNext.kb.assistantClose', '关闭 AI 解析与问答')} title={false}
          attrs={{ 'data-kb-assistant-close': true, 'aria-label': t('rendererNext.kb.assistantClose', '关闭 AI 解析与问答') }}
          onClick={() => onOpenChange(false)} />
      </div>
    </header>
    <section className="kb-assistant-card kb-assistant-legacy-card" data-kb-assistant-legacy-card
      aria-label={t('kb.workbench.analysis_title', 'AI 解析本知识库')}>
      <header>
        <span className="kb-assistant-card-icon" aria-hidden="true"><Icon name="target" /></span>
        <div className="kb-assistant-legacy-actions">
          <SharedButton role="secondary" size="sm" icon="brain-circuit"
            label={t('kb.workbench.gen_mindmap', '生成脑图')} disabled={busy || !documents.length}
            attrs={{ 'data-kb-assistant-generate': 'mindmap' }}
            onClick={() => startWorkflow('mindmap')} />
          <SharedButton role="secondary" size="sm" icon="clipboard-list"
            label={t('kb.workbench.gen_quiz', '生成测验')} disabled={busy || !documents.length}
            attrs={{ 'data-kb-assistant-generate': 'quiz' }}
            onClick={() => startWorkflow('quiz')} />
        </div>
      </header>
      <p data-kb-assistant-library-summary>
        {t('kb.workbench.right_lib_summary', '当前库：{name} · {count} 个内容', { name: libraryName, count: contentCount ?? documents.length })}
      </p>
      <SharedButton role="primary" size="sm" icon="sparkles"
        label={t('kb.workbench.analysis_generate', '生成 AI 解析')} disabled={busy}
        attrs={{ 'data-kb-assistant-generate': 'analysis' }}
        onClick={() => startWorkflow('analysis')} />
    </section>
    <nav className="kb-assistant-tabs" data-kb-assistant-tabs aria-label={t('rendererNext.kb.assistantViews', '助手视图')}>
      {(['qa', 'analysis', 'quiz', 'mindmap'] as AssistantView[]).map(item => <SharedButton key={item}
        role={view === item ? 'primary' : 'ghost'} size="sm" label={labels[item]}
        attrs={{ 'data-kb-assistant-view': item, 'aria-current': view === item ? 'true' : undefined }}
        onClick={() => onViewChange(item)} />)}
    </nav>
    <div className="kb-assistant-body" data-kb-assistant-body>
      <div className="kb-assistant-view" hidden={view === 'quiz' || view === 'mindmap'}>
        <KnowledgeQaPanel t={t} scope={scope} accountGeneration={accountGeneration} accountKey={accountKey}
          analysis={analysisSlot} onSource={qaOnSource} checkSource={qaCheckSource} />
      </div>
      {view && <div className="kb-assistant-view" data-kb-workflow-result={view}
        hidden={view === 'qa' || view === 'analysis'}>
        {busy && <p role="status" data-kb-workflow-progress>
          {t('chat.stream.current_generating', '正在生成…')}
          <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.assistantCancel', '取消')}
            attrs={{ 'data-kb-workflow-cancel': true }} onClick={cancelWorkflow} />
        </p>}
        {error && <p role="alert">{error}</p>}
        {!busy && !result && view !== 'qa' && <div className="kb-assistant-empty">
          {view === 'analysis' && <SharedButton role="primary" label={t('kb.workbench.analysis_generate', '生成 AI 解析')}
            attrs={{ 'data-kb-workflow-run': true }} onClick={() => void generate('analysis')} />}
          {view === 'quiz' && <SharedButton role="primary" label={t('kb.workbench.gen_quiz', '生成测验')}
            attrs={{ 'data-kb-workflow-run': true }} onClick={() => void generate('quiz')} />}
          {view === 'mindmap' && <div data-kb-mindmap-selection>
            {!documents.length && <p role="status">{t('rendererNext.kb.noReady', '当前目录没有可用的索引，请导入资料或等待索引完成。')}</p>}
            {documents.map((file, index) => <div key={file.path} data-kb-workflow-document={file.path}>
              <Checkbox id={'kb-assistant-doc-' + index} label={file.path} value={selected.includes(file.path)}
                disabled={selected.length >= 10 && !selected.includes(file.path)}
                onChange={value => setSelected(prior => value ? [...prior, file.path] : prior.filter(path => path !== file.path))} />
              <label htmlFor={'kb-assistant-doc-' + index}>{file.path}</label>
            </div>)}
            <div className="kb-assistant-actions">
              <SharedButton role="secondary" label={scope.dir ? t('rendererNext.kb.dirMap', '生成目录脑图') : t('rendererNext.kb.mindmapLibrary', '生成全库脑图')}
                disabled={busy} onClick={() => void generate('mindmap')} />
              <SharedButton role="primary" label={labels.mindmap} attrs={{ 'data-kb-workflow-run': true }}
                disabled={busy || !selected.length} onClick={() => void generate('mindmap', selected)} />
            </div>
          </div>}
        </div>}
        {result?.kind === 'quiz' && (() => {
          const identity = quizIdentity(scope, result.value.questions);
          return <KnowledgeQuizDialog t={t} scope={scope} accountKey={accountKey}
            fingerprint={identity.fingerprint} quizKey={identity.quizKey}
            questions={result.value.questions}
            onSource={path => { closeWorkflow(); onSource(path); }} onClose={closeWorkflow} />;
        })()}
        {result?.kind === 'mindmap' && <KnowledgeMindmapDialog t={t} scope={scope} focusedDoc={focusedDoc}
          root={result.value.root as MindNode} onDirty={setMindmapDirty}
          onSource={path => { closeWorkflow(); onSource(path); }} onClose={closeWorkflow} />}
        {!!result && <SharedButton role="ghost" size="sm" label={t('rendererNext.kb.assistantRegenerate', '重新生成')}
          attrs={{ 'data-kb-workflow-regenerate': true }} onClick={() => result && void generate(result.kind)} />}
      </div>}
    </div>
  </div>;
}
