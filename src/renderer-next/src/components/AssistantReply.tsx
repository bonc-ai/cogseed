import { CodeText, ReplyBody as RichText } from './ReplyBody';
import { forwardSummary } from './forwardSummary';
import { Fragment, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { invokeContract } from '../api/bridge';
import { assistantReplyBlocks, fileSourceCandidate, type ReplyCode } from './assistantProse';
import { Button, SharedButton } from './SharedFormControls';
import { useI18n } from '../i18n';
import { replyLinks, type ReplyOutputs } from './ThreadOutputLink';
import { useArtifactActions } from './BotDetailArtifacts';

type Props = {
  t: ReturnType<typeof useI18n>['t'];
  text: string;
  live?: boolean;
  summaryRequest?: string;
  outputs?: ReplyOutputs;
  renderText?: (value: string) => ReactNode;
};

const isNumeric = (value: string) => /^[+−-]?[¥￥$€]?[\d,]+(?:\.\d+)?(?:%|元)?$/.test(value);

function SummaryReply({ summary }: { summary: NonNullable<ReturnType<typeof forwardSummary>> }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<'done' | 'failed'>();
  async function copy() {
    try {
      await navigator.clipboard.writeText(summary.text);
      setStatus('done');
    } catch { setStatus('failed'); }
  }
  return <>
    <div className="message-body" data-summary-body>{summary.text}</div>
    <div className="reply-code-actions">
      <SharedButton role="ghost" label={t('rendererNext.reply.copySummary')} attrs={{ 'data-copy-summary': true }} onClick={() => void copy()} />
      {status && <span role="status">{t(status === 'done' ? 'chat.copy_done' : 'chat.copy_failed')}</span>}
      <details data-summary-check>
        <summary>{t('rendererNext.reply.length', undefined, { count: String(summary.count) })}</summary>
        {t('rendererNext.reply.countRule')}
      </details>
      {summary.limit && summary.count > summary.limit && <span role="status">
        {t('rendererNext.reply.tooLong', undefined, { limit: String(summary.limit) })}
      </span>}
    </div>
  </>;
}

function SourceBlock({ block, t }: { block: ReplyCode; t: Props['t'] }) {
  const [expanded, setExpanded] = useState(false);
  const [feedback, setFeedback] = useState('');
  const id = useId();
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 2200);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(block.source);
      setFeedback('devtools.copied');
    } catch { setFeedback('chat.copy_failed'); }
  }
  const language = block.language.toUpperCase();
  const count = block.source ? block.source.split('\n').length : 0;
  const summary = t(block.pending ? 'rendererNext.reply.generating' : 'rendererNext.reply.source', undefined, { language, count }).trim();
  return <div className="reply-code" data-reply-code={block.language}>
    <div className="reply-code-bar">
      <Button role="ghost" size="sm" icon={expanded ? 'chevron-down' : 'chevron-right'} label={summary}
        attrs={{ 'aria-expanded': String(expanded), 'aria-controls': id }} onClick={() => setExpanded(value => !value)} />
      <span role={feedback ? 'status' : undefined} aria-live="polite">
        <Button role="ghost" size="sm" icon="copy" label={t(feedback || 'chat.menu.copy')} disabled={!block.source || block.pending}
          attrs={{ 'data-reply-copy': '' }} onClick={() => void copy()} />
      </span>
    </div>
    <pre id={id} hidden={!expanded} tabIndex={0}>{expanded && <CodeText value={block.source} />}</pre>
  </div>;
}

const matchSource = { channel: 'personal_bot.artifact_action', result: z.object({ matches: z.boolean() }) };

function DeliveredReply({ outputs, blocks, t, renderText }: {
  outputs: ReplyOutputs; blocks: ReturnType<typeof assistantReplyBlocks>; t: Props['t']; renderText: NonNullable<Props['renderText']>;
}) {
  const { assistantId, conversationId, sourceId, spaceId } = outputs.origin;
  const { account, rows, request } = outputs;
  const actions = useArtifactActions({ assistantId, sourceId, spaceId, accountGeneration: account, t });
  const { receipt, previewDialog } = actions;
  const failed = receipt?.type === 'error' ? receipt : undefined;
  const candidate = fileSourceCandidate(blocks, request);
  const [verified, setVerified] = useState<{ id: string; sourceId: string; block: ReplyCode }>();
  const row = rows.length === 1 ? rows[0] : undefined;
  const id = row?.kind === 'web' || row?.copyableText ? row.id : undefined;
  useEffect(() => {
    if (!candidate || !id) return;
    const generation = account.current;
    let active = true;
    void invokeContract(matchSource, { assistantId, spaceId, cid: conversationId, sourceId, id,
      action: 'matchesSource', source: candidate.source }).catch(() => ({ matches: false })).then(result => {
      if (active && account.current === generation) setVerified(result.matches ? { id, sourceId, block: candidate } : undefined);
    });
    return () => { active = false; };
  }, [account, assistantId, candidate, conversationId, failed, id, sourceId, spaceId]);
  const duplicate = verified && verified.id === id && verified.sourceId === sourceId && verified.block === candidate;
  return <>
    <ReplyBody blocks={blocks} omitted={duplicate ? candidate : undefined} t={t} renderText={renderText} delivery={{ outputs, actions }} />
    {receipt && <small className="thread-output-receipt" role={failed ? 'alert' : 'status'}>{receipt.message}</small>}
    {previewDialog}
  </>;
}

export function AssistantReply({ text, t, summaryRequest, outputs, live = false, renderText = value => value }: Props) {
  const blocks = useMemo(() => text ? assistantReplyBlocks(text, live, true) : [], [text, live]);
  if (outputs && !live) return <DeliveredReply outputs={outputs} blocks={blocks} t={t} renderText={renderText} />;
  const summary = live ? undefined : forwardSummary(summaryRequest, text);
  if (summary) return <SummaryReply key={summary.text} summary={summary} />;
  return text && <ReplyBody blocks={blocks} t={t} live={live} renderText={renderText} />;
}

function ReplyBody({ blocks, t, live, renderText, delivery, omitted }: {
  blocks: ReturnType<typeof assistantReplyBlocks>; t: Props['t']; live?: boolean;
  renderText: NonNullable<Props['renderText']>; omitted?: ReplyCode;
  delivery?: { outputs: ReplyOutputs; actions: ReturnType<typeof useArtifactActions> };
}) {
  // Resolve filenames before rendering inline Markdown. remaining() must see
  // every link already emitted, including filenames surrounded by backticks.
  const rich = (value: string) => <RichText value={value} renderText={renderText} />;
  const links = delivery && replyLinks(delivery.outputs, t, rich, delivery.actions);
  const body = blocks.some(block => block !== omitted) && <div className="message-body" data-thread-live-reply={live || undefined}>
    {blocks.map((block, index) => {
      if (block === omitted) return index > 0 && index < blocks.length - 1 ? <br key={index} /> : null;
      if (block.kind === 'code') return <SourceBlock key={index} block={block} t={t} />;
      if (block.kind === 'text') return <Fragment key={index}>{(links?.text ?? rich)(block.text)}</Fragment>;
      return <div className="reply-table" key={index}>
        <table>
          {block.caption && <caption>{renderText(block.caption)}</caption>}
          {block.headers && <thead><tr>{block.headers.map((value, col) =>
            <th key={col} scope="col" data-numeric={block.rows.length > 0 && block.rows.every(row => isNumeric(row[col])) || undefined}>
              {renderText(value)}
            </th>)}</tr></thead>}
          <tbody>{block.rows.map((row, r) => <tr key={r}>{row.map((value, col) =>
            <td key={col} data-numeric={isNumeric(value) || undefined}>
              {renderText(value)}
            </td>)}</tr>)}</tbody>
        </table>
      </div>;
    })}
  </div>;
  const remaining = links?.remaining();
  return <>{body}{remaining && remaining.length > 0 && <div className="thread-output-list">{remaining}</div>}</>;
}
