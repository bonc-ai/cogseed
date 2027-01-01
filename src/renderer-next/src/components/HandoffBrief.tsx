import { useState, type ReactNode } from 'react';
import type { AgentSummary } from '../api/agents';
import type { useI18n } from '../i18n';
import { Avatar, brandAvatar } from './Avatar';
import { Icon } from './Icon';

type Labels = ReturnType<typeof useI18n>['t'];

export type DelegationStatus = 'running' | 'waiting' | 'done' | 'failed';

export interface DelegationCardModel {
  delegationId: string;
  targetId: string;
  targetName: string;
  status: DelegationStatus;
  targetCid?: string;
  targetMessageId?: string;
  note?: string;
}

const BRIEF_SECTION_RE = /^(要办成什么|背景|用户的要求|执行前确认|已完成内容|随附文件|What to deliver|Context|User request|Confirm before acting)\s*[:：]\s*(.*)$/i;

interface ParsedSection {
  label?: string;
  body: string;
}

function parseBriefSections(raw: string): ParsedSection[] {
  const blocks = raw.trim().split(/\n{2,}/);
  const sections: ParsedSection[] = [];
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const firstNewline = trimmed.indexOf('\n');
    const firstLine = firstNewline >= 0 ? trimmed.slice(0, firstNewline) : trimmed;
    const rest = firstNewline >= 0 ? trimmed.slice(firstNewline + 1).trim() : '';
    const match = BRIEF_SECTION_RE.exec(firstLine);
    if (match) {
      const inline = match[2]?.trim() ?? '';
      const combined = [inline, rest].filter(Boolean).join('\n');
      sections.push({ label: match[1], body: combined });
    } else {
      sections.push({ body: trimmed });
    }
  }
  return sections.length ? sections : [{ body: raw.trim() }];
}

// Only shorten the on-screen copy. The original message stays intact for handoffs.
export function FoldHandoff({ text, enabled, children }: { text: string; enabled: boolean; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  if (!enabled) return <>{children}</>;
  const full = text.trim();
  const preview = Array.from(full.split(/\n\s*/).filter(Boolean).slice(0, 3).join('\n\n')).slice(0, 240).join('').trimEnd();
  if (full.replace(/\s/g, '') === preview.replace(/\s/g, '')) return <>{children}</>;
  return <>
    {expanded ? children : <div className="handoff-preview">{preview}…</div>}
    <button type="button" className="hob-brief-toggle" aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}>{expanded ? '收起正文' : '展开全文'}</button>
  </>;
}

export function HandoffBrief({ text, collapsible = true }: { text: string; collapsible?: boolean }) {
  return <div className="hob-brief">
    <FoldHandoff text={text} enabled={collapsible}>
      {parseBriefSections(text).map((section, idx) => (
        <div key={idx} className="hob-brief-section">
          {section.label && <span className="hob-brief-label">{section.label}：</span>}
          <span className="hob-brief-body">{section.body}</span>
        </div>
      ))}
    </FoldHandoff>
  </div>;
}

export function ForwardedBriefCard({
  senderId,
  senderName,
  senderActor,
  text,
  files,
  catalogLoaded,
  t,
  collapsible,
  onJump,
}: {
  senderId: string;
  senderName: string;
  senderActor?: AgentSummary;
  text: string;
  files?: string[];
  catalogLoaded: boolean;
  t: Labels;
  collapsible?: boolean;
  onJump?: () => void;
}) {
  const isMain = senderId === 'commander';
  const fileNames = (files ?? [])
    .map(item => item.split(/[\\/]/).at(-1) ?? '')
    .filter(Boolean);

  return (
    <div className="hob-forwarded-card" data-forwarded-from={senderId}>
      <button
        type="button"
        className="hob-forwarded-badge"
        disabled={!onJump}
        onClick={onJump}
      >
        {isMain ? (
          <img className="hob-forwarded-avatar" src={brandAvatar} alt="" />
        ) : senderActor ? (
          <Avatar identity={senderActor} size={18} catalogLoaded={catalogLoaded} />
        ) : null}
        <span>{t('mainBot.forwarded', undefined, { name: isMain ? 'CogSeed' : senderName })}</span>
      </button>
      <HandoffBrief text={text} collapsible={collapsible} />
      {fileNames.length > 0 && !text.includes('随附文件：') ? (
        <div className="hob-forwarded-files">
          {fileNames.map(name => (
            <span key={name} className="hob-forwarded-file-chip">📄 {name}</span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function DelegationStatusCard({
  card,
  actor,
  catalogLoaded,
  t,
  onOpen,
}: {
  card: DelegationCardModel;
  actor?: AgentSummary;
  catalogLoaded: boolean;
  t: Labels;
  onOpen?: () => void;
}) {
  const statusLabel = card.status === 'running'
    ? t('mainBot.statusRunning', '进行中')
    : card.status === 'waiting'
      ? t('mainBot.statusWaiting', '等你确认')
      : card.status === 'failed'
        ? t('mainBot.statusFailed', '需要关注')
        : t('mainBot.statusDone', '已完成');

  return (
    <div
      className="hob-delegation-card main-bot-delivery"
      data-delegation-id={card.delegationId}
      data-delegation-status={card.status}
      role={onOpen ? 'button' : undefined}
      tabIndex={onOpen ? 0 : undefined}
      title={t('mainBot.openAssistant', undefined, { name: card.targetName })}
      onClick={() => onOpen?.()}
      onKeyDown={event => {
        if (onOpen && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <div className="hob-delegation-left">
        {actor ? (
          <Avatar identity={actor} size={36} catalogLoaded={catalogLoaded} />
        ) : (
          <span className="hob-delegation-fallback-avatar">{card.targetName.slice(0, 1)}</span>
        )}
        <span className="hob-delegation-title">
          {t('mainBot.assignedTo', undefined, { name: card.targetName })}
        </span>
      </div>
      <span className={`hob-status-tag is-${card.status}`}>
        {card.status === 'running' && <span className="hob-status-spinner" aria-hidden="true" />}
        {card.status === 'done' && <span className="hob-status-icon" aria-hidden="true">✓</span>}
        {card.status === 'waiting' && <span className="hob-status-icon" aria-hidden="true">!</span>}
        {card.status === 'failed' && <span className="hob-status-icon" aria-hidden="true">!</span>}
        <span>{statusLabel}</span>
      </span>
    </div>
  );
}

export function MainBotFileCard({
  filePath,
  t,
  onOpen,
  onReveal,
}: {
  filePath: string;
  t: Labels;
  onOpen: () => void;
  onReveal?: () => void;
}) {
  const name = filePath.split(/[\\/]/).at(-1) || filePath;
  return (
    <div className="hob-file-card-wrap">
      <button
        type="button"
        className="hob-file-card"
        title={t('mainBot.openFile', '打开文件')}
        onClick={onOpen}
      >
        <span className="hob-file-icon" aria-hidden="true">
          <Icon name="file-text" />
        </span>
        <span className="hob-file-name">{name}</span>
      </button>
      {onReveal ? (
        <button
          type="button"
          className="hob-file-reveal"
          title={t('mainBot.revealFile', '在文件夹中显示')}
          aria-label={t('mainBot.revealFile', '在文件夹中显示')}
          onClick={onReveal}
        >
          ↗
        </button>
      ) : null}
    </div>
  );
}

export function HandbackNoteLine({
  reason,
  fallbackText,
  t,
  onOpenMainBot,
}: {
  reason?: string;
  fallbackText?: string;
  t: Labels;
  onOpenMainBot: () => void;
}) {
  const label = reason?.trim()
    ? t('mainBot.handedBack', undefined, { reason: reason.trim() })
    : fallbackText?.trim() || t('mainBot.handedBackSimple', '已交回「CogSeed」');

  return (
    <div className="hob-handback-sysnote" data-handback-note="">
      <button type="button" className="hob-handback-link" onClick={onOpenMainBot}>
        <span className="hob-handback-info-icon" aria-hidden="true">ⓘ</span>
        <span>{label}</span>
      </button>
    </div>
  );
}
