import { useEffect, useRef, useState, type ReactNode } from 'react';
import { askAgentLibrary, type KbQaAgentEvent, type KbQaAttachment, type KbQaCitation } from '../api/kbQaAgent';
import { appendKbQaExchange, getKbQaSession, clearKbQaSessionMessages, createKbQaSession, deleteKbQaSession,
  listKbQaSessions, renameKbQaSession, type KbQaSession } from '../api/kbQaSessions';
import type { KbLibraryScope, KbAccountGeneration } from '../api/kbCommon';
import type { useI18n } from '../i18n';
import { KnowledgeQaAttachments, KB_QA_ATTACHMENT_LIMIT } from './KnowledgeQaAttachments';
import { KnowledgeQaModelPicker, readKbQaModelPreference } from './KnowledgeQaModelPicker';
import { noteMarkup } from './knowledgeDocumentMarkup';
import { Icon } from './Icon';
import { SharedButton, SharedField } from './SharedFormControls';

type T = ReturnType<typeof useI18n>['t'];
type Stream = ReturnType<typeof askAgentLibrary>;
type Message = KbQaSession['messages'][number];
type SessionSummary = Omit<KbQaSession, 'messages'> & { messageCount: number };
function toSummary(session: KbQaSession): SessionSummary { const { messages, ...rest } = session; return { ...rest, messageCount: messages.length }; }

function CitationRow({ citation, t, onInspect }: { citation: KbQaCitation; t: T; onInspect: (citation: KbQaCitation) => void }) {
  if (!citation.path) return <li><span>{citation.title}</span><small>{citation.kind}</small></li>;
  return <li>
    <SharedButton role="ghost" size="sm"
      label={citation.title + ' · ' + t('rendererNext.kb.chunk', '片段 {n}', { n: citation.chunkIdx ?? 0 })}
      attrs={{ 'data-kb-qa-citation': citation.path, 'data-kb-chunk': citation.chunkIdx ?? 0 }}
      onClick={() => onInspect(citation)} />
  </li>;
}

export function KnowledgeQaPanel({ t, scope, accountGeneration, accountKey, analysis, onSource, checkSource }: {
  t: T; scope: KbLibraryScope; accountGeneration: KbAccountGeneration; accountKey: string;
  analysis?: ReactNode;
  onSource: (path: string, citation?: KbQaCitation) => void;
  checkSource: (citation: KbQaCitation) => Promise<'changed' | 'missing' | 'ready'>;
}) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [active, setActive] = useState<KbQaSession | null>(null);
  const [historyState, setHistoryState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [messages, setMessages] = useState<Message[]>([]);
  const [question, setQuestion] = useState('');
  const [attachments, setAttachments] = useState<KbQaAttachment[]>([]);
  const [streamText, setStreamText] = useState('');
  const [citations, setCitations] = useState<KbQaCitation[]>([]);
  const [context, setContext] = useState<{ kb: number; ontology: number; kstar: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [selectedSource, setSelectedSource] = useState<KbQaCitation | null>(null);
  const [sourceState, setSourceState] = useState<'loading' | 'changed' | 'missing' | 'ready' | 'error'>('loading');
  const sourceExcerpt = useRef<HTMLElement>(null);
  const [renaming, setRenaming] = useState('');
  const [renameValue, setRenameValue] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [model, setModel] = useState(() => readKbQaModelPreference(accountKey));
  const account = accountGeneration.current;
  const generation = useRef(0);
  const activeStream = useRef<Stream | null>(null);
  const listGeneration = useRef(0);
  const sourceRequest = useRef(0);
  const current = () => accountGeneration.current === account;
  useEffect(() => { setModel(readKbQaModelPreference(accountKey)); }, [accountKey]);
  useEffect(() => () => {
    generation.current += 1;
    activeStream.current?.cancel();
  }, []);
  useEffect(() => {
    const token = ++listGeneration.current;
    setSessions([]);
    setActive(null);
    setMessages([]);
    setStreamText('');
    setCitations([]);
    setContext(null);
    setError('');
    setQuestion('');
    setAttachments([]);
    setHistoryState('loading');
    listKbQaSessions(scope).then(rows => {
      if (!current() || listGeneration.current !== token) return;
      setSessions(rows);
      setHistoryState('ready');
    }).catch(() => { if (current() && listGeneration.current === token) setHistoryState('error'); });
    return () => { generation.current += 1; activeStream.current?.cancel(); activeStream.current = null; };
  }, [scope.kind, scope.spaceId, scope.dir, account]);
  const openSession = (session: KbQaSession) => {
    generation.current += 1;
    activeStream.current?.cancel();
    activeStream.current = null;
    setBusy(false);
    setActive(session);
    setMessages(session.messages);
    setStreamText('');
    setCitations([]);
    setContext(null);
    setError('');
    setQuestion('');
    setAttachments([]);
  };
  const inspectSource = async (citation: KbQaCitation) => {
    const token = ++sourceRequest.current;
    setSelectedSource(citation);
    setSourceState('loading');
    try {
      const state = await checkSource(citation);
      if (current() && sourceRequest.current === token) setSourceState(state);
    } catch {
      if (current() && sourceRequest.current === token) setSourceState('error');
    }
  };
  const newSession = async () => {
    try {
      const session = await createKbQaSession(scope, question.trim());
      if (!current()) return;
      setSessions(prior => [toSummary(session), ...prior.filter(item => item.id !== session.id)]);
      openSession(session);
    } catch { setError(t('rendererNext.kb.qaSessionsFailed', '问答会话保存失败')); }
  };
  const send = () => {
    const prompt = question.trim();
    if (!prompt || busy) return;
    const token = ++generation.current;
    const accountNow = accountGeneration.current;
    const isCurrent = () => generation.current === token && accountGeneration.current === accountNow;
    const userMessage: Message = { id: 'pending-user-' + token, role: 'user', content: prompt,
      at: new Date().toISOString(), attachments: attachments.map(({ name, size }) => ({ name, size })) };
    setMessages(prior => [...prior, userMessage]);
    setStreamText(''); setCitations([]); setContext(null); setError(''); setBusy(true);
    const history = messages.slice(-12).map(({ role, content }) => ({ role, content }));
    const selectedAttachments = attachments;
    setAttachments([]);
    try {
      const handle = askAgentLibrary(scope, { question: prompt, history, attachments: selectedAttachments, model }, event => {
        if (!isCurrent()) return;
        const typed = event as KbQaAgentEvent;
        if (typed.type === 'context') setContext({ kb: typed.kb, ontology: typed.ontology, kstar: typed.kstar });
        else if (typed.type === 'delta') setStreamText(prior => prior + typed.text);
        else if (typed.type === 'final') {
          setStreamText(typed.text);
          setCitations(typed.citations);
          setMessages(prior => [...prior, { id: 'pending-answer-' + token, role: 'assistant', content: typed.text,
            at: new Date().toISOString(), citations: typed.citations }]);
          if (active?.id && typed.text) void appendKbQaExchange(active.id, {
            question: prompt, answer: typed.text,
            questionAttachments: userMessage.attachments,
            citations: typed.citations,
          }, scope).then(session => { if (isCurrent() && session) { setMessages(session.messages); setActive(session); setStreamText(''); setCitations([]); } })
            .catch(() => { if (isCurrent()) setError(t('rendererNext.kb.qaSessionsFailed', '问答会话保存失败')); });
        } else setError(typed.text || t('rendererNext.kb.generationFailed', '生成失败，请检查当前库的索引和模型连接后重试。'));
      });
      activeStream.current = handle;
      void handle.promise.catch(cause => { if (isCurrent()) setError(cause instanceof Error ? cause.message : t('rendererNext.kb.generationFailed', '生成失败，请检查当前库的索引和模型连接后重试。')); })
        .finally(() => { if (isCurrent()) { activeStream.current = null; setBusy(false); } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('rendererNext.kb.generationFailed', '生成失败，请检查当前库的索引和模型连接后重试。'));
      setBusy(false);
    }
  };
  const saveRename = async () => {
    const id = renaming;
    if (!id || !renameValue.trim()) return;
    try {
      const session = await renameKbQaSession(id, renameValue.trim(), scope);
      if (!current() || !session) return;
      setSessions(prior => prior.map(item => item.id === id ? { ...item, title: session.title, updatedAt: session.updatedAt } : item));
      setActive(prior => prior?.id === id ? { ...prior, title: session.title } : prior);
      setRenaming('');
    } catch { setError(t('rendererNext.kb.qaSessionsFailed', '问答会话保存失败')); }
  };
  const remove = async (id: string) => {
    try {
      if (!await deleteKbQaSession(id, scope)) return;
      if (!current()) return;
      setSessions(prior => prior.filter(item => item.id !== id));
      if (active?.id === id) { setActive(null); setMessages([]); setStreamText(''); setCitations([]); }
    } catch { setError(t('rendererNext.kb.qaSessionsFailed', '问答会话保存失败')); }
  };
  const clearCurrent = async () => {
    if (!active) return;
    try {
      const session = await clearKbQaSessionMessages(active.id, scope);
      if (current() && session) { setActive(session); setMessages([]); }
    } catch { setError(t('rendererNext.kb.qaSessionsFailed', '问答会话保存失败')); }
  };
  return <div className="kb-qa-panel" data-kb-qa-panel>
    <div className="kb-qa-sidebar">
      <div className="kb-qa-session-head" data-kb-qa-session-head>
        <time className="kb-qa-date" data-kb-qa-date dateTime={new Date().toISOString()}>
          {new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}
        </time>
        <div className="kb-qa-session-actions">
          <SharedButton iconOnly icon="plus" role="ghost" size="sm"
            label={t('kb.workbench.qa_new_session', '新建对话')} title={false} disabled={busy}
            attrs={{ 'data-kb-qa-new': true, 'aria-label': t('kb.workbench.qa_new_session', '新建对话') }}
            onClick={() => void newSession()} />
          <SharedButton iconOnly icon="history" role="ghost" size="sm" pressed={historyOpen}
            label={t('kb.workbench.qa_history', '会话历史')} title={false}
            attrs={{ 'data-kb-qa-history-toggle': true, 'aria-label': t('kb.workbench.qa_history', '会话历史'),
              'aria-expanded': historyOpen ? 'true' : 'false', 'aria-controls': 'kb-qa-history-panel' }}
            onClick={() => setHistoryOpen(value => !value)} />
          <SharedButton iconOnly icon="x" role="ghost" size="sm" title={false}
            label={t('rendererNext.kb.qaClear', '清空当前对话')} disabled={busy || !active || !messages.length}
            attrs={{ 'data-kb-qa-clear': true, 'aria-label': t('rendererNext.kb.qaClear', '清空当前对话') }}
            onClick={() => void clearCurrent()} />
        </div>
      </div>
      <div id="kb-qa-history-panel" hidden={!historyOpen}>
        <div role="status" aria-live="polite">
          {historyState === 'loading' && <p>{t('rendererNext.kb.qaSessionsLoading', '正在读取问答历史…')}</p>}
          {historyState === 'error' && <p role="alert">{t('rendererNext.kb.qaSessionsFailed', '问答会话保存失败')}</p>}
        </div>
        <ul className="kb-qa-sessions" data-kb-qa-sessions>{sessions.map(item => <li className="kb-qa-session-row" key={item.id} data-kb-qa-session={item.id}>
        {renaming === item.id ? <>
          <SharedField id={'kb-qa-rename-' + item.id} value={renameValue} ariaLabel={t('rendererNext.kb.rename', '重命名')}
            onChange={setRenameValue} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) void saveRename(); }} />
          <SharedButton role="primary" size="sm" label={t('common.save', '保存')} onClick={() => void saveRename()} />
        </> : <>
          <SharedButton role="ghost" label={item.title + ' · ' + t('rendererNext.kb.qaMessageCount', '{count} 条', { count: item.messageCount })}
            onClick={() => void getKbQaSession(item.id, scope).then(session => { if (current() && session) openSession(session); })} />
          <SharedButton iconOnly icon="pencil" role="ghost" size="sm" label={t('rendererNext.kb.rename', '重命名')}
            onClick={() => { setRenaming(item.id); setRenameValue(item.title); }} />
          <SharedButton iconOnly icon="trash" role="ghost" size="sm" label={t('rendererNext.kb.delete', '删除')}
            attrs={{ 'data-kb-qa-session-delete': item.id }} onClick={() => void remove(item.id)} />
        </>}
      </li>)}</ul>
      </div>
    </div>
    <div className="kb-qa-main" aria-label={active?.title || t('kb.workbench.qa_new_session', '新建对话')}>
      <div className="kb-qa-messages" data-kb-qa-messages>
        {messages.map(message => <article key={message.id} data-kb-qa-role={message.role}>
          <p className={message.role === 'user' ? 'kb-qa-user' : 'markdown-body'}
            dangerouslySetInnerHTML={message.role === 'assistant' ? { __html: noteMarkup(message.content, 'preview') } : undefined}>
            {message.role === 'user' ? message.content : undefined}
          </p>
          {!!message.attachments?.length && <small>{message.attachments.map(item => item.name).join(' · ')}</small>}
          {!!message.citations?.length && <ul className="kb-qa-citations" data-kb-qa-message-citations>{(message.citations as KbQaCitation[]).map((citation, index) =>
            <CitationRow key={index} citation={citation} t={t} onInspect={inspectSource} />)}</ul>}
        </article>)}
        {streamText && <article data-kb-qa-streaming aria-live="polite">
          <div className="markdown-body" dangerouslySetInnerHTML={{ __html: noteMarkup(streamText, 'preview') }} />
          {!!citations.length && <ul className="kb-qa-citations" data-kb-qa-stream-citations>{citations.map((citation, index) =>
            <CitationRow key={index} citation={citation} t={t} onInspect={inspectSource} />)}</ul>}
        </article>}
        {analysis && <div data-kb-analysis-message>{analysis}</div>}
        {!messages.length && !streamText && !analysis && <div className="kb-qa-empty" role="status" data-kb-qa-empty>
          <span className="kb-qa-empty-icon" aria-hidden="true"><Icon name="sparkles" /></span>
          <strong>{t('kb.workbench.qa_empty_title', '基于知识库问答')}</strong>
          <p>{t('kb.workbench.qa_empty_hint', '提问后回答只引用库内资料并标注锚点')}</p>
        </div>}
        {selectedSource && <section ref={sourceExcerpt} tabIndex={-1} data-kb-excerpt aria-live="polite">
          <strong>{selectedSource.path} · {t('rendererNext.kb.chunk', '片段 {n}', { n: selectedSource.chunkIdx ?? 0 })}</strong>
          <blockquote>{selectedSource.statement}</blockquote>
          {sourceState === 'loading' && <p role="status">{t('kb.workbench.opening', '正在读取原文…')}</p>}
          {sourceState === 'missing' && <p role="alert">{t('kb.workbench.qa_source_missing', '没在当前知识库里找到来源文档：{name}', { name: selectedSource.path ?? '' })}</p>}
          {sourceState === 'changed' && <p role="alert">{t('rendererNext.kb.sourceChanged', '原文已更改，请刷新索引后重新提问。')}</p>}
          {sourceState === 'error' && <p role="alert">{t('rendererNext.kb.treeFailed', '读取目录失败')}</p>}
          <SharedButton label={t('kb.workbench.qa_jump_source', '跳转到原文')} disabled={sourceState !== 'ready'}
            attrs={{ 'data-kb-jump-source': true }} onClick={() => selectedSource.path && onSource(selectedSource.path, selectedSource)} />
        </section>}
      </div>
      <div className="kb-qa-composer" data-kb-qa-composer>
        <KnowledgeQaModelPicker t={t} accountKey={accountKey} value={model} onChange={setModel} />
        <div className="kb-qa-composer-input">
          <SharedField id="kb-workflow-question" kind="textarea" value={question} onChange={setQuestion}
            placeholder={t('kb.workbench.qa_placeholder', '基于知识库提问')} disabled={busy}
            attrs={{ 'data-kb-workflow-question': true, 'aria-label': t('kb.workbench.qa_hint_title', '基于知识库问答'), rows: 3 }}
            onKeyDown={event => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                event.preventDefault(); send();
              }
            }} />
          <div className="kb-qa-composer-side">
            <KnowledgeQaAttachments t={t} attachments={attachments} busy={busy} onChange={setAttachments} compact />
            <SharedButton role="primary" iconOnly icon="send" label={t('chat.send_title', '发送')}
              attrs={{ 'data-kb-workflow-run': true }} disabled={busy || !question.trim()} onClick={send} />
          </div>
        </div>
      </div>
      <p className="kb-qa-disclaimer" data-kb-qa-disclaimer>
        {t('rendererNext.kb.assistantDisclaimer', '内容由 AI 生成仅供参考 · 引用均已核验锚点')}
      </p>
      {error && <p role="alert">{error}</p>}
    </div>
  </div>;
}

export { KB_QA_ATTACHMENT_LIMIT };
