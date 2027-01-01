import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { KbOpenResult } from '../api/kb';
import type { useI18n } from '../i18n';
import { noteMarkup } from './knowledgeDocumentMarkup';
import { SharedButton } from './SharedFormControls';
import { SharedSegments } from './SharedPageParts';
import { Icon } from './Icon';

export type KnowledgeSourceViewerState = 'loading' | 'ready' | 'error';
type T = ReturnType<typeof useI18n>['t'];
type ReaderScale = 's' | 'm' | 'l';
const READER_SCALES: ReaderScale[] = ['s', 'm', 'l'];
const READER_SCALE_KEY = 'cogseed.readerScale';
const SOURCE_PATH = /\.(?:md|markdown|txt|csv|tsv|json|log)$/i;

/** Markdown and textual sources use the legacy reader; layout-bearing files do not. */
export function isKnowledgeSourcePath(path: string): boolean {
  return SOURCE_PATH.test(path);
}

export function resolveReaderScale(value: unknown): ReaderScale {
  return READER_SCALES.includes(value as ReaderScale) ? value as ReaderScale : 'm';
}

export function readReaderScale(storage?: Pick<Storage, 'getItem'>): ReaderScale {
  try { return resolveReaderScale((storage ?? window.localStorage).getItem(READER_SCALE_KEY)); }
  catch { return 'm'; }
}

export function writeReaderScale(value: ReaderScale, storage?: Pick<Storage, 'setItem'>) {
  const safe = resolveReaderScale(value);
  try { (storage ?? window.localStorage).setItem(READER_SCALE_KEY, safe); } catch { /* preferences are non-fatal */ }
  return safe;
}

function centerCitation(target: HTMLElement | null) {
  target?.scrollIntoView({ block: 'center' });
}

function normalized(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

type TextSpan = { node: Text; start: number; end: number; from: number; to: number };

/** Map the normalized rendered text back to DOM offsets so a validated citation can be marked. */
function textSpans(host: HTMLElement): { text: string; spans: TextSpan[] } {
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  const spans: TextSpan[] = [];
  let text = '';
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const value = node.textContent ?? '';
    let at = 0;
    while (at < value.length) {
      while (at < value.length && /\s/.test(value[at])) at += 1;
      if (at >= value.length) break;
      if (text && !text.endsWith(' ')) text += ' ';
      const start = at;
      const from = text.length;
      while (at < value.length && !/\s/.test(value[at])) { text += value[at]; at += 1; }
      spans.push({ node, start, end: at, from, to: text.length });
    }
  }
  return { text, spans };
}

/** Exact rendered-text marking first; a whole block is the safe fallback for split markdown shapes. */
function markRenderedCitation(host: HTMLElement | null, snippet?: string) {
  if (!host || !snippet?.trim()) return;
  host.querySelectorAll('mark[data-kb-source-citation], [data-kb-source-citation-block]').forEach(node => {
    if (node instanceof HTMLElement) node.replaceWith(...node.childNodes);
    else node.remove();
  });
  const needle = normalized(snippet);
  const { text, spans } = textSpans(host);
  let start = text.indexOf(needle);
  if (start >= 0 && start !== text.lastIndexOf(needle)) return;
  if (start >= 0) {
    const end = start + needle.length;
    const first = spans.find(span => span.to > start)!;
    const last = [...spans].reverse().find(span => span.from < end)!;
    const range = document.createRange();
    range.setStart(first.node, first.start + (start - first.from));
    range.setEnd(last.node, last.start + (end - last.from));
    const mark = document.createElement('mark');
    mark.dataset.kbSourceCitation = '';
    mark.append(range.extractContents());
    range.insertNode(mark);
    return;
  }
  const loose = needle.replace(/[#>*`~_[\]()!|-]/g, '').replace(/\s+/g, ' ').trim();
  if (!loose) return;
  for (const node of host.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6,p,li,td,th,pre,blockquote')) {
    if (normalized(node.textContent || '').includes(loose)) node.dataset.kbSourceCitationBlock = '';
  }
}

function SourceBody({ content, markup, snippet, source, isEmptyLabel, unsupportedLabel }: {
  content?: string; markup?: string; snippet?: string; source: boolean; isEmptyLabel: string; unsupportedLabel: string;
}) {
  const renderedRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!source) markRenderedCitation(renderedRef.current, snippet);
  }, [markup, snippet, source]);
  if (content === undefined) return <p data-kb-viewer-status="unsupported">{unsupportedLabel}</p>;
  if (content && snippet && (source || !markup)) {
    const start = content.indexOf(snippet);
    // Only a unique verbatim passage is unambiguous enough to highlight.
    if (start >= 0 && start === content.lastIndexOf(snippet)) {
      return <pre data-kb-viewer-content>{content.slice(0, start)}
        <mark ref={centerCitation}>{snippet}</mark>{content.slice(start + snippet.length)}</pre>;
    }
  }
  if (markup && !source) return <div ref={renderedRef} className="markdown-body"
    data-kb-viewer-content dangerouslySetInnerHTML={{ __html: markup }} />;
  return <pre data-kb-viewer-content>{content || isEmptyLabel}</pre>;
}

export function KnowledgeSourceViewer({ t, path, result, state, error, canOpenExternally, actions,
  side, overlays, snippet, notice, onClose, onRetry }: {
  t: T; path: string; result: KbOpenResult; state: KnowledgeSourceViewerState; error?: string;
  canOpenExternally: boolean; actions?: ReactNode; side?: ReactNode; overlays?: ReactNode; snippet?: string; notice?: string;
  onClose: () => void; onRetry: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const closeViewer = () => {
    dialog.current?.close();
    onClose();
  };
  const [source, setSource] = useState(Boolean(snippet && result.ok && result.content !== undefined));
  const [scale, setScale] = useState(readReaderScale);
  const content = state === 'ready' && result.ok ? result.content : undefined;
  const isMarkdown = /\.(md|markdown)$/i.test(path);
  const markup = useMemo(() => {
    if (typeof document === 'undefined' || !content || !isMarkdown || source) return undefined;
    return noteMarkup(content, 'preview');
  }, [content, isMarkdown, source]);
  const wordCount = content === undefined ? null : Array.from(content.trim()).length;
  const sourceToggle = isMarkdown && content !== undefined && <SharedButton role="ghost"
    attrs={{ 'data-kb-viewer-toggle': true }}
    label={source ? t('rendererNext.kb.viewPreview', '查看预览') : t('rendererNext.kb.viewSource', '查看源码')}
    onClick={() => setSource(value => !value)} />;

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const previous = document.activeElement;
    node.showModal();
    node.querySelector<HTMLElement>('[data-kb-viewer-close]')?.focus();
    return () => {
      node.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => { writeReaderScale(scale); }, [scale]);
  return createPortal(<dialog ref={dialog} className="ui-modal kb-source-modal" role="dialog" tabIndex={-1} aria-modal="true"
    aria-labelledby={titleId} aria-describedby={descriptionId} data-kb-viewer
    data-kb-viewer-path={path} data-kb-viewer-scale={scale}
    onCancel={event => { event.preventDefault(); closeViewer(); }}>
      <header className="ui-modal__header kb-source-head">
        <div className="ui-modal__heading kb-source-heading">
          <h2 className="ui-modal__title" id={titleId}>{t('kb.viewer.title', '原文查看器')}</h2>
          <p className="ui-modal__description" id={descriptionId}>
            {t('kb.viewer.description', '查看知识库原文，并定位到引用片段。')}
          </p>
        </div>
        <SharedButton iconOnly icon="x" label={t('common.close', '关闭')}
          attrs={{ 'data-kb-viewer-close': true }} onClick={closeViewer} />
      </header>
      {notice && <p className="kb-source-notice" role="status">{notice}</p>}
      <div className="kb-source-toolbar">
        <div className="kb-source-meta">
          <span className="kb-source-path" title={path} data-kb-viewer-file-path={path}>{path}</span>
          {wordCount !== null && <span data-kb-viewer-word-count={wordCount}>
            {t('kb.viewer.word_count', '共 {count} 字', { count: wordCount })}
          </span>}
        </div>
        <div className="kb-source-tools">
          {sourceToggle}
          <SharedSegments label={t('kb.viewer.font_size', '字号')} value={scale} className="kb-source-scale"
            onChange={value => setScale(value)} items={READER_SCALES.map(value => ({
              value, label: t(`kb.viewer.scale_${value}`, value === 's' ? '小' : value === 'm' ? '中' : '大'),
              attrs: { 'data-kb-viewer-scale-option': value },
            }))} />
          {actions && <div className="kb-source-actions" aria-label={t('rendererNext.kb.viewerActions', '查看动作')}>{actions}</div>}
        </div>
      </div>
      <div className="kb-source-layout">
        <div className="kb-source-body" data-kb-source-body>
          {state === 'loading' && <div className="state-row" role="status"><Icon name="loader" />{t('rendererNext.kb.opening', '正在读取原文…')}</div>}
          {state === 'error' && <div role="alert" data-kb-viewer-status="error">
            {error !== 'too_large' ? error : canOpenExternally
              ? t('rendererNext.kb.tooLarge', '文件过大，请用本机应用打开。')
              : t('rendererNext.kb.unsupportedPreview', '此文件类型尚未接入预览。')}
            <SharedButton role="ghost" label={t('rendererNext.retry', '重试')} onClick={onRetry} />
          </div>}
          {state === 'ready' && result.ok && <SourceBody content={content} markup={markup}
            snippet={snippet} source={source} unsupportedLabel={t('rendererNext.kb.unsupportedPreview', '暂不支持此文件的预览。')}
            isEmptyLabel={t('kb.workbench.viewer_empty', '文件内容为空')} />}
        </div>
        {side && <aside className="kb-viewer-side">{side}</aside>}
      </div>
      {overlays}
    </dialog>, document.body);
}
