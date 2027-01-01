import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export type DirectoryAction = { label: string; run: () => void };
export function useDirectoryMenu() {
  const [menu, setMenu] = useState<{ x: number; y: number; actions: DirectoryAction[] }>();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(undefined);
    const pointer = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('pointerdown', pointer);
    document.addEventListener('keydown', key);
    ref.current?.querySelector('button')?.focus();
    return () => { document.removeEventListener('pointerdown', pointer); document.removeEventListener('keydown', key); };
  }, [menu]);
  function open(event: MouseEvent, actions: DirectoryAction[]) {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: Math.max(8, Math.min(event.clientX, window.innerWidth - 190)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - actions.length * 36 - 20)), actions });
  }
  const popup: ReactNode = menu && createPortal(<div ref={ref} className="directory-context-menu" role="menu"
    style={{ left: menu.x, top: menu.y }}>
    {menu.actions.map(action => <button key={action.label} type="button" role="menuitem" onClick={() => {
      setMenu(undefined); action.run();
    }}>{action.label}</button>)}
  </div>, document.body);
  return { open, popup };
}
