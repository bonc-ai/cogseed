import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { readThreadPage, type ThreadFilter, type ThreadItem } from '../api/directory';

const BOTTOM_MARGIN = 40;
const MAX_READ_AHEAD = 3;
type Position = { key: string; offset: number } | 'bottom';
type Page = { items: ThreadItem[]; nextCursor: string | null };
type View = Page & {
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string;
  paging: 'idle' | 'loading' | 'error';
  refresh: 'idle' | 'error' | 'disconnected';
};
type Reading = {
  account: number;
  view: View;
  queue: Promise<void>;
  paging: boolean;
  refreshQueued: boolean;
  follow: boolean;
};
const EMPTY: View = { status: 'idle', error: '', items: [], nextCursor: null, paging: 'idle', refresh: 'idle' };

function nearBottom(element: HTMLDivElement) {
  return element.scrollHeight - element.clientHeight - element.scrollTop <= BOTTOM_MARGIN;
}

function visiblePosition(element: HTMLDivElement): Position {
  if (nearBottom(element)) return 'bottom';
  const top = element.getBoundingClientRect().top;
  const row = Array.from(element.querySelectorAll<HTMLElement>('[data-thread-item-key]'))
    .find(item => item.getBoundingClientRect().bottom > top);
  return row ? { key: row.dataset.threadItemKey!, offset: row.getBoundingClientRect().top - top } : 'bottom';
}

function restorePosition(element: HTMLDivElement, position: Position) {
  if (position === 'bottom') {
    element.scrollTop = element.scrollHeight;
    return;
  }
  const row = element.querySelector<HTMLElement>(`[data-thread-item-key="${CSS.escape(position.key)}"]`);
  if (row) element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - position.offset;
}

function appendPage(items: ThreadItem[], older: ThreadItem[]) {
  const known = new Set(items.map(item => item.key));
  return [...items, ...older.filter(item => !known.has(item.key))];
}

function sourceKey({ origin }: ThreadItem) {
  return JSON.stringify([origin.projectId, origin.conversationId]);
}

// The host posts a commander sidecar for pinned knowledge. Its transport
// fallback is not an answer. Never identify a card by matching user prose.
export function isProjectionSidecar(message: Record<string, unknown>): boolean {
  const card = message.recall_projection_card as { presentation?: unknown; projectionId?: unknown } | undefined;
  return message.from === 'commander' && message.role !== 'user'
    && card?.presentation === 'sidecar' && typeof card.projectionId === 'string' && !!card.projectionId.trim();
}

// Deduplicate original locators within this message only. Two outputs can
// share a basename. The detail panel still owns all validated file actions.
export function messageFileNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const paths = value.filter((path): path is string => typeof path === 'string');
  return [...new Set(paths)].map(path => {
    const folder = path.match(/^folder:folder-[A-Za-z0-9_-]{8,80}:(.+)$/);
    return folder ? folder[1] + '/' : path.split(/[\\/]/).at(-1) ?? '';
  }).filter(Boolean);
}

export function threadMessageText(message: Record<string, unknown>): string {
  if (isProjectionSidecar(message)) return '';
  for (const key of ['text', 'content', 'message']) {
    if (typeof message[key] === 'string' && message[key].trim()) return message[key] as string;
  }
  return '';
}

function isVisibleMessage(item: ThreadItem): boolean {
  if (item.kind === 'message' && isProjectionSidecar(item.message)) {
    const { recall_citations, cognition_save_receipts, form, kstar_envelope_confirm } = item.message;
    return Boolean(form || kstar_envelope_confirm || [recall_citations, cognition_save_receipts].some(rows => Array.isArray(rows) && rows.length));
  }
  // The group host writes a separate run summary after the answer. Keep its
  // identity in the page merge, but show execution state in the task panel.
  return item.kind !== 'message' || !item.message.run_summary || Boolean(threadMessageText(item.message));
}

/** The desktop service returns newest-first pages. Keep its signed cursors opaque. */
export function useBotTimeline(assistantId: string | null, filter: ThreadFilter, sourceId: string | undefined,
  active: boolean, accountGeneration: { current: number }, anchorId?: string) {
  const history = useRef<HTMLDivElement>(null);
  const reading = useRef<Reading | null>(null);
  const [view, setView] = useState(EMPTY);
  const [newMessages, setNewMessages] = useState(false);
  const positions = useRef(new Map<string, Position>());
  const nextPosition = useRef<Position | undefined>(undefined);
  const viewport = useRef({ width: 0, height: 0 });
  const scope = active && assistantId ? JSON.stringify([assistantId, filter, sourceId]) : undefined;

  const read = useCallback((cursor?: string) => readThreadPage(assistantId!, filter, cursor, sourceId), [assistantId, filter, sourceId]);
  const isCurrent = useCallback((session: Reading) => session === reading.current && session.account === accountGeneration.current,
    [accountGeneration]);
  const publish = useCallback((session: Reading, change: Partial<View>) => {
    if (!isCurrent(session)) return;
    session.view = { ...session.view, ...change };
    setView(session.view);
  }, [isCurrent]);

  const restore = useCallback(() => {
    const element = history.current;
    const position = nextPosition.current;
    if (!element?.clientHeight || !position) return;
    nextPosition.current = undefined;
    restorePosition(element, position);
    if (scope) positions.current.set(scope, position);
  }, [scope]);
  useLayoutEffect(restore, [restore, view.items]);
  useLayoutEffect(() => {
    const element = history.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      viewport.current = { width: element.clientWidth, height: element.clientHeight };
      // Match the composer to the message width on systems with classic scrollbars.
      element.parentElement?.style.setProperty('--thread-scrollbar-inset', `${(element.offsetWidth - element.clientWidth) / 2}px`);
      if (scope && reading.current?.view.status === 'ready') {
        nextPosition.current ??= positions.current.get(scope);
      }
      restore();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [restore, scope]);

  const reset = useCallback(() => {
    if (!scope) return;
    const saved = positions.current.get(scope);
    const locate = (items: ThreadItem[]) => saved && saved !== 'bottom'
      ? items.find(item => item.key === saved.key)
      : !saved && anchorId ? items.find(item => item.origin.conversationId === anchorId && isVisibleMessage(item)
        && (item.kind !== 'message' || !(item.message.dispatch || item.message.system_kind)
          || Boolean(item.message.form || threadMessageText(item.message)))) : undefined;
    const session: Reading = { account: accountGeneration.current, view: EMPTY, queue: Promise.resolve(),
      paging: false, refreshQueued: false, follow: false };
    reading.current = session;
    nextPosition.current = undefined;
    setNewMessages(false);
    publish(session, { status: 'loading' });
    session.queue = (async () => {
      try {
        let page = await read();
        for (let pages = 1; saved !== 'bottom' && (saved || anchorId) && page.nextCursor && pages < MAX_READ_AHEAD
          && !locate(page.items); pages++) {
          if (!isCurrent(session)) return;
          const older = await read(page.nextCursor);
          page = { items: appendPage(page.items, older.items), nextCursor: older.nextCursor };
        }
        if (!isCurrent(session)) return;
        const anchor = locate(page.items);
        nextPosition.current = anchor ? saved ?? { key: anchor.key, offset: 0 } : 'bottom';
        publish(session, { ...page, status: 'ready' });
      } catch (error) {
        publish(session, { status: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    })();
  }, [accountGeneration, anchorId, isCurrent, scope, publish, read]);

  useLayoutEffect(() => {
    if (scope) reset();
    else {
      nextPosition.current = undefined;
      setView(EMPTY);
      setNewMessages(false);
    }
    return () => { reading.current = null; };
  }, [scope, reset]);

  const rememberPosition = useCallback(() => {
    const element = history.current;
    if (!scope || !element?.clientHeight || reading.current?.view.status !== 'ready') return;
    // A resize can clamp scrollTop before the observer restores the reading
    // position. That intermediate offset is not a scroll by the reader.
    if (viewport.current.width !== element.clientWidth || viewport.current.height !== element.clientHeight) return;
    const position = visiblePosition(element);
    if (position === 'bottom') setNewMessages(false);
    positions.current.set(scope, position);
  }, [scope]);

  const jumpToLatest = useCallback(() => {
    if (!scope) return;
    positions.current.set(scope, 'bottom');
    if (reading.current?.view.refresh === 'disconnected') {
      reset();
      return;
    }
    nextPosition.current = 'bottom';
    restore();
    setNewMessages(false);
  }, [scope, reset, restore]);

  const followTimelineContent = useCallback(() => {
    if (!scope || reading.current?.view.status !== 'ready') return;
    if ((positions.current.get(scope) ?? 'bottom') !== 'bottom') return;
    nextPosition.current ??= 'bottom';
    restore();
  }, [restore, scope]);

  const loadEarlier = useCallback(() => {
    const session = reading.current;
    if (!session || session.paging || !session.view.nextCursor) return;
    session.paging = true;
    publish(session, { paging: 'loading' });
    session.queue = session.queue.then(async () => {
      try {
        const { items, nextCursor } = session.view;
        if (!isCurrent(session) || !nextCursor) return;
        const page = await read(nextCursor);
        if (!isCurrent(session)) return;
        const element = history.current;
        nextPosition.current = element?.clientHeight ? visiblePosition(element) : positions.current.get(scope ?? '');
        publish(session, { items: appendPage(items, page.items), nextCursor: page.nextCursor, paging: 'idle' });
      } catch {
        publish(session, { paging: 'error' });
      } finally {
        session.paging = false;
        if (session.view.paging === 'loading') publish(session, { paging: 'idle' });
      }
    });
  }, [isCurrent, publish, read, scope]);

  const refresh = useCallback((follow = false) => {
    const session = reading.current;
    if (!session) return;
    session.follow ||= follow;
    if (session.refreshQueued) return;
    session.refreshQueued = true;
    session.queue = session.queue.then(async () => {
      session.refreshQueued = false;
      if (!isCurrent(session) || session.view.status !== 'ready') return;
      const { items, nextCursor } = session.view;
      const priorIndexes = new Map(items.map((item, index) => [item.key, index]));
      let matched = -1;
      try {
        let page = await read();
        const findOverlap = (rows: ThreadItem[]) => {
          for (const row of rows) matched = Math.max(matched, priorIndexes.get(row.key) ?? -1);
        };
        findOverlap(page.items);
        for (let pages = 1; matched < 0 && items.length && page.nextCursor && pages < MAX_READ_AHEAD; pages++) {
          if (!isCurrent(session)) return;
          const older = await read(page.nextCursor);
          findOverlap(older.items);
          page = { items: appendPage(page.items, older.items), nextCursor: older.nextCursor };
        }
        if (!isCurrent(session)) return;
        if (items.length && matched < 0 && page.nextCursor) {
          publish(session, { refresh: 'disconnected' });
          return;
        }
        // If the refreshed cursor reached the end, it is authoritative for the
        // entire history, including messages and sources that were removed.
        const unavailable = new Set(page.items.filter(item => item.kind === 'unavailable').map(sourceKey));
        const older = matched >= 0 && page.nextCursor
          ? items.slice(matched + 1).filter(item => !unavailable.has(sourceKey(item))) : [];
        const element = history.current;
        const prior = element?.clientHeight ? visiblePosition(element) : positions.current.get(scope ?? '') ?? 'bottom';
        nextPosition.current = session.follow ? 'bottom' : prior;
        session.follow = false;
        const latestMessage = page.items.find(isVisibleMessage);
        const latestChanged = latestMessage && !priorIndexes.has(latestMessage.key);
        if (latestChanged && nextPosition.current !== 'bottom') setNewMessages(true);
        publish(session, {
          items: appendPage(page.items, older),
          nextCursor: older.length ? nextCursor : page.nextCursor,
          refresh: 'idle',
        });
      } catch {
        publish(session, { refresh: 'error' });
      }
    });
  }, [isCurrent, publish, read, scope]);

  const messages = useMemo(() => view.items.filter(isVisibleMessage), [view.items]);
  return { history, view, messages, newMessages, rememberPosition, loadEarlier, refresh, reset, jumpToLatest, followTimelineContent };
}
