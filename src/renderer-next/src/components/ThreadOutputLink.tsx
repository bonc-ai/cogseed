import { Fragment, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { isBrowserOutput, type ThreadOutput } from '../../../shared/personal-bot-thread-contract';
import type { ThreadItem } from '../api/directory';
import type { useI18n } from '../i18n';
import type { useArtifactActions } from './BotDetailArtifacts';
import { Button } from './SharedFormControls';

export type ReplyOutputs = {
  rows: ThreadOutput[];
  origin: ThreadItem['origin'];
  account: { current: number };
  request?: string;
};
type Labels = ReturnType<typeof useI18n>['t'];
type MenuAnchor = { button: HTMLButtonElement; pointer?: { left: number; top: number } };
type Actions = ReturnType<typeof useArtifactActions>;

function OutputLink({ row, label, cid, t, actions }: {
  row: ThreadOutput; label: string; cid: string; t: Labels; actions: Actions;
}) {
  const { act, busy, previewDialog } = actions;
  const link = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const actionsLabel = `${t('chat.more_actions')} · ${label}`;
  const browser = isBrowserOutput(row);
  const primary = browser ? 'browser' : row.previewable ? 'preview' : undefined;
  const openLabel = browser ? 'rendererNext.browser.open' : 'rendererNext.reply.openDefault';

  useLayoutEffect(() => {
    if (busy || previewDialog || !trigger.current) return;
    if (document.activeElement === document.body) trigger.current.focus({ preventScroll: true });
    trigger.current = null;
  }, [busy, previewDialog]);

  useLayoutEffect(() => {
    const menu = panel.current;
    if (!menu || !anchor) return;
    anchor.button.focus({ preventScroll: true });
    menu.showPopover();
    const position = () => {
      const bounds = anchor.button.getBoundingClientRect();
      if (!bounds.width || bounds.top >= innerHeight || bounds.bottom <= 0) { setAnchor(null); return; }
      const left = Math.min(anchor.pointer?.left ?? bounds.left, innerWidth - menu.offsetWidth - 8);
      const below = anchor.pointer?.top ?? bounds.bottom + 4;
      const above = (anchor.pointer?.top ?? bounds.top - 4) - menu.offsetHeight;
      const top = below + menu.offsetHeight + 8 <= innerHeight ? below : above;
      menu.style.left = `${Math.max(8, left)}px`;
      menu.style.top = `${Math.max(8, Math.min(top, innerHeight - menu.offsetHeight - 8))}px`;
    };
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && (menu.contains(event.target) || more.current?.contains(event.target))) return;
      setAnchor(null);
    };
    const blur = () => setAnchor(null);
    position();
    menu.querySelector('button')?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('blur', blur);
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('blur', blur);
      window.removeEventListener('resize', position);
      document.removeEventListener('scroll', position, true);
      if (menu.matches(':popover-open')) menu.hidePopover();
    };
  }, [anchor]);

  function run(action: Parameters<typeof act>[1]) {
    trigger.current = anchor?.button ?? link.current;
    setAnchor(null);
    void act({ ...row, cid }, action);
  }
  function option(action: Parameters<typeof act>[1], key: string) {
    return <Button role="ghost" size="sm" label={t(key)} attrs={{ role: 'menuitem', 'data-output-action': action }} onClick={() => run(action)} />;
  }
  return <span className="thread-output" data-thread-outputs
    onPointerDown={event => {
      if (event.button !== 2 || !event.currentTarget.contains(event.target as Node) || !link.current || busy) return;
      event.preventDefault();
      setAnchor({ button: link.current, pointer: { left: event.clientX, top: event.clientY } });
    }}
    onKeyDown={event => {
      if (busy || !link.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        setAnchor({ button: event.target === more.current ? more.current : link.current });
      }
    }}
    onContextMenu={event => {
      if (!event.currentTarget.contains(event.target as Node)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy && link.current) setAnchor({ button: link.current,
        pointer: event.clientX || event.clientY ? { left: event.clientX, top: event.clientY } : undefined });
    }}>
    <bdi><Button buttonRef={link} className="thread-output-link" role="ghost" size="sm" label={label}
      icon="file-text" loading={busy?.id === row.id} disabled={Boolean(busy)} attrs={{ 'data-output-link': '', 'aria-keyshortcuts': 'Shift+F10',
        title: primary ? `${t(primary === 'preview' ? 'rendererNext.reply.previewInside' : openLabel)} · ${row.name}` : actionsLabel }}
      onClick={() => primary ? run(primary) : setAnchor(link.current && { button: link.current })} /></bdi>
    <Button buttonRef={more} role="ghost" iconOnly size="sm" icon="more-horizontal" label={actionsLabel} disabled={Boolean(busy)}
      attrs={{ 'data-output-more': '', 'aria-haspopup': 'menu', 'aria-expanded': String(Boolean(anchor)), 'aria-controls': anchor ? panelId : undefined }}
      onClick={() => setAnchor(!anchor && more.current ? { button: more.current } : null)} />
    {anchor && createPortal(<div ref={panel} id={panelId} popover="manual" className="thread-output-options" role="menu"
      aria-label={actionsLabel}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape' || event.key === 'Tab') {
          if (event.key === 'Escape') event.preventDefault();
          event.stopPropagation();
          setAnchor(null);
          anchor.button.focus({ preventScroll: true });
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          const items = Array.from(event.currentTarget.querySelectorAll('button'));
          const next = items.indexOf(document.activeElement as HTMLButtonElement) + (event.key === 'ArrowDown' ? 1 : -1);
          items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (next + items.length) % items.length]?.focus();
        }
      }}>
      {option(browser ? 'browser' : 'open', openLabel)}
      {row.previewable && option('preview', 'rendererNext.reply.previewInside')}
      <hr />
      {option('download', 'rendererNext.reply.saveAs')}
      {row.kind === 'file' && <>
        {option('copyPath', 'rendererNext.reply.copyPath')}
        {row.copyableText && option('copyContent', 'rendererNext.reply.copyContent')}
        {option('reveal', /Macintosh/.test(navigator.userAgent) ? 'rendererNext.reply.finder' : 'rendererNext.reply.reveal')}
      </>}
    </div>, document.body)}
  </span>;
}

export function replyLinks({ rows, origin }: ReplyOutputs, t: Labels, renderText: (value: string) => ReactNode, actions: Actions) {
  const names = new Map<string, ThreadOutput[]>();
  for (const row of rows) {
    const group = names.get(row.name) ?? [];
    group.push(row);
    names.set(row.name, group);
  }
  const shown = new Set<string>();
  function link(row: ThreadOutput) {
    const group = names.get(row.name)!;
    const label = group.length === 1 ? row.name : `${row.name} (${group.indexOf(row) + 1})`;
    return <OutputLink key={row.id} row={row} label={label} cid={origin.conversationId} t={t} actions={actions} />;
  }
  function text(value: string) {
    const parts: ReactNode[] = [];
    let offset = 0;
    for (const match of value.matchAll(/\[\[ontology:[^\n]*?\]\]|\w+:\/\/\S+|`([^`\n]+)`|[\p{L}\p{N}_.@+%/\\-]+/gu)) {
      const token = match[1] ?? match[0].replace(/\.$/, '');
      const group = names.get(token);
      if (group?.length !== 1 || shown.has(group[0].id) || (!match[1] && !token.includes('.'))) continue;
      const row = group[0];
      if (match.index > offset) parts.push(<Fragment key={`text:${offset}`}>{renderText(value.slice(offset, match.index))}</Fragment>);
      parts.push(link(row));
      shown.add(row.id);
      offset = match.index + (match[1] ? match[0].length : token.length);
    }
    if (!offset) return renderText(value);
    parts.push(<Fragment key={`text:${offset}`}>{renderText(value.slice(offset))}</Fragment>);
    return parts;
  }
  return { text, remaining: () => rows.filter(row => !shown.has(row.id)).map(link) };
}
