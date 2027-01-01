import { useRef, useState, type DragEvent, type KeyboardEvent } from 'react';

export function useBotPins(account: string) {
  const key = 'cogseed.bot.pins.v1.' + account;
  const persist = account !== 'pending' && account !== 'unavailable' && Boolean(account);
  const [ids, setIds] = useState<string[]>(() => {
    try {
      const list = persist && JSON.parse(localStorage.getItem(key) || '[]');
      if (Array.isArray(list)) return [...new Set(list.filter((v): v is string => typeof v === 'string'))];
    } catch { /* Session-only preferences. */ }
    return [];
  });
  const source = useRef('');
  const [drag, setDrag] = useState('');
  const [over, setOver] = useState('');
  function finish() {
    source.current = '';
    setDrag('');
    setOver('');
  }
  function move(id: string, pin: boolean, before = '') {
    if (!id || id === before) return;
    const next = ids.filter(x => x !== id);
    const index = next.indexOf(before);
    if (pin) next.splice(index < 0 ? next.length : index, 0, id);
    setIds(next);
    try { if (persist) localStorage.setItem(key, JSON.stringify(next)); } catch { /* Keep in memory. */ }
  }
  function handle(id: string) {
    return {
      draggable: true,
      onDragStart(e: DragEvent) {
        source.current = id;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('application/x-cogseed-bot', id);
        setDrag(id);
      },
      onDragEnd: finish,
      onKeyDown(e: KeyboardEvent) {
        if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
          e.preventDefault();
          move(id, e.key === 'ArrowUp');
        }
      },
    };
  }
  function zone(pin: boolean) {
    const name = pin ? 'pins' : 'list';
    return {
      'data-pin-over': over === name || undefined,
      onDragOver(e: DragEvent) {
        if (!source.current) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setOver(name);
      },
      onDrop(e: DragEvent) {
        if (!source.current) return;
        e.preventDefault();
        const target = (e.target as Element).closest<HTMLElement>('[data-assistant-shell-id]');
        move(source.current, pin, pin ? target?.dataset.assistantShellId : '');
        finish();
      },
    };
  }
  return { ids, move, handle, zone, drag };
}
