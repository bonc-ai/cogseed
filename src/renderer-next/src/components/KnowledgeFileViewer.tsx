import { useMemo, useState, type ReactNode } from 'react';
import { downloadKbFile, openKbExternal, type KbOpenResult } from '../api/kb';
import { makeKbLibraryScope, type KbLibraryScope } from '../api/kbCommon';
import type { useI18n } from '../i18n';
import { noteMarkup } from './knowledgeDocumentMarkup';
import { SharedButton } from './SharedFormControls';
import { Icon } from './Icon';
import { KnowledgeViewerOverlay } from './KnowledgeViewerOverlay';
import { isKnowledgeSourcePath, KnowledgeSourceViewer } from './KnowledgeSourceViewer';
import { KnowledgeGlossaryManager } from './KnowledgeGlossaryManager';
import { KnowledgeMeetingRefs } from './KnowledgeMeetingRefs';
import { KnowledgeTranscriptCorrection } from './KnowledgeTranscriptCorrection';

export type KnowledgeViewer = { path: string; result: KbOpenResult; state: 'loading' | 'ready' | 'error'; error?: string; snippet?: string };
type T = ReturnType<typeof useI18n>['t'];

function centerCitation(target: HTMLElement | null) {
  target?.scrollIntoView({ block: 'center' });
}

function Preview({ result, path, source, snippet, t }: {
  snippet?: string;
  result: Extract<KbOpenResult, { ok: true }>; path: string; source: boolean; t: T;
}) {
  const { kind, name, spaceId, content } = result;
  const rel = path.split('/').map(encodeURIComponent).join('/');
  const url = spaceId ? `kb-file://space/${encodeURIComponent(spaceId)}/${rel}` : `kb-file://kb/${rel}`;
  const markup = useMemo(() => content && /\.(md|markdown)$/i.test(path)
    ? noteMarkup(content, 'preview') : undefined, [path, content]);
  if (kind === 'pdf') return <iframe title={name} src={url + '#toolbar=1&navpanes=0'} />;
  if (kind === 'image') return <img src={url} alt={name} />;
  if (kind === 'media') return result.audio ? <audio controls src={url} /> : <video controls src={url} />;
  const html = kind === 'office' ? result.html : /\.html?$/i.test(name) ? content : undefined;
  if (html && !source) {
    // Display local formatting without enabling scripts, remote resources or parent-page access.
    const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">`;
    return <iframe title={name} sandbox="" srcDoc={policy + html} />;
  }
  if (content && snippet && (source || !markup)) {
    const start = content.indexOf(snippet);
    // Only jump to a unique verbatim passage, never guess between duplicates.
    if (start >= 0 && start === content.lastIndexOf(snippet)) {
      return <pre data-kb-viewer-content>{content.slice(0, start)}<mark ref={centerCitation}>{snippet}</mark>{content.slice(start + snippet.length)}</pre>;
    }
  }
  if (markup && !source) return <div className="markdown-body" data-kb-viewer-content dangerouslySetInnerHTML={{ __html: markup }} />;
  if (content !== undefined) return <pre data-kb-viewer-content>{content || t('kb.workbench.viewer_empty', '文件内容为空')}</pre>;
  return <p data-kb-viewer-status="unsupported">{t('rendererNext.kb.unsupportedPreview', '暂不支持此文件的预览。')}</p>;
}

export function KnowledgeFileViewer({ t, viewer, spaceId, assistantAction, onClose, onRetry, onSaved }: {
  t: T; viewer: KnowledgeViewer; spaceId?: string; assistantAction?: ReactNode; onClose: () => void; onRetry: () => void; onSaved?: () => void;
}) {
  const { result, path, state } = viewer;
  const [source, setSource] = useState(!!viewer.snippet && result.ok && result.content !== undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [glossaryOpen, setGlossaryOpen] = useState(false);
  const name = result.ok ? result.name : path.split('/').pop();
  const isSourceViewer = isKnowledgeSourcePath(path);
  const isExternal = !spaceId && (path === 'external' || path.startsWith('external/'));
  const scope: KbLibraryScope = makeKbLibraryScope({ spaceId, dir: path, isExternal });
  const isTranscript = !isExternal && /\.(md|markdown|txt)$/i.test(path);
  // Some supported text files are executable in their system association.
  const canOpenExternally = /\.(?:md|markdown|txt|csv|tsv|json|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|bmp|avif|mp3|m4a|wav|aac|ogg|flac|mp4|mov|webm|mkv|avi)$/i.test(path);
  const run = async (download: boolean) => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      if (download) {
        const receipt = await downloadKbFile(path, spaceId);
        if (!receipt.canceled) setMessage(t('kb.workbench.viewer_downloaded', '已下载到本地'));
      } else await openKbExternal(path, spaceId);
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally { setBusy(false); }
  };
  const sourceToggle = result.ok && result.content !== undefined && /\.(md|markdown|html?)$/i.test(path) &&
    <SharedButton role="ghost" attrs={{ 'data-kb-viewer-toggle': true }}
      label={source ? t('rendererNext.kb.viewPreview', '查看预览') : t('rendererNext.kb.viewSource', '查看源码')}
      onClick={() => setSource(value => !value)} />;
  const actions = <>
    {assistantAction}
    {!isSourceViewer && sourceToggle}
    <SharedButton iconOnly icon="download" disabled={busy} attrs={{ 'data-kb-download': true }}
      label={t('kb.workbench.viewer_download', '下载')} onClick={() => void run(true)} />
    {canOpenExternally && <SharedButton iconOnly icon="external" disabled={busy} attrs={{ 'data-kb-open-external': true }}
      label={t('kb.workbench.viewer_external_tip', '用本机默认应用打开')} onClick={() => void run(false)} />}
  </>;
  const companionSide = isTranscript && state === 'ready' && result.ok && result.content !== undefined && <>
    <KnowledgeTranscriptCorrection t={t} scope={scope} docId={path} displayPath={path} text={result.content}
      onSaved={() => onSaved?.()} onManageGlossary={() => setGlossaryOpen(true)} />
    <KnowledgeMeetingRefs t={t} docId={path} title={name || path} />
  </>;
  const glossaryManager = !isExternal && <KnowledgeGlossaryManager t={t} scope={scope} open={glossaryOpen}
    onClose={() => setGlossaryOpen(false)} onChanged={() => onSaved?.()} />;

  if (isSourceViewer) {
    return <KnowledgeSourceViewer t={t} path={path} result={result} state={state} error={viewer.error}
      canOpenExternally={canOpenExternally} actions={actions} side={companionSide} overlays={glossaryManager}
      snippet={viewer.snippet} notice={message} onClose={onClose} onRetry={onRetry} />;
  }
  return <KnowledgeViewerOverlay t={t} path={path} title={name || ''} actions={actions} onClose={onClose}>
    {message && <p role="status">{message}</p>}
    <div className="kb-viewer-body">
      {state === 'loading' && <div className="state-row" role="status"><Icon name="loader" />{t('rendererNext.kb.opening', '正在读取原文…')}</div>}
      {state === 'error' && <div role="alert" data-kb-viewer-status="error">
        {viewer.error !== 'too_large' ? viewer.error : canOpenExternally
          ? t('rendererNext.kb.tooLarge', '文件过大，请用本机应用打开。')
          : t('rendererNext.kb.unsupportedPreview', '此文件类型尚未接入预览。')}
        <SharedButton role="ghost" label={t('rendererNext.retry', '重试')} onClick={onRetry} />
      </div>}
      {state === 'ready' && result.ok && <Preview t={t} result={result} path={path} source={source} snippet={viewer.snippet} />}
    </div>
  </KnowledgeViewerOverlay>;
}
