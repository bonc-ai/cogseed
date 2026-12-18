import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

// The anchor retains the accessible name. Only the visual label escapes overflow clipping.
export function Tooltip({ anchor, onDismiss }: { anchor: HTMLElement; onDismiss: () => void }) {
  const bubble = useRef<HTMLDivElement>(null);
  const label = anchor.dataset.uiTooltip?.trim() || anchor.getAttribute('aria-label');
  useLayoutEffect(() => {
    const node = bubble.current;
    if (!node || !anchor.isConnected) { onDismiss(); return; }
    const box = anchor.getBoundingClientRect();
    const tip = node.getBoundingClientRect();
    const gap = 8;
    const left = box.right + gap + tip.width > innerWidth - 4 ? box.left - gap - tip.width : box.right + gap;
    const top = box.top + (box.height - tip.height) / 2;
    const clamp = (n: number, max: number) => Math.round(Math.max(4, Math.min(n, max - 4))) + 'px';
    node.style.left = clamp(left, innerWidth - tip.width);
    node.style.top = clamp(top, innerHeight - tip.height);
    const events = new AbortController();
    const { signal } = events;
    document.addEventListener('scroll', onDismiss, { capture: true, signal });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) onDismiss();
    }, { signal });
    window.addEventListener('resize', onDismiss, { signal });
    window.addEventListener('blur', onDismiss, { signal });
    return () => events.abort();
  }, [anchor, label, onDismiss]);
  return label ? createPortal(<div ref={bubble} className="ui-tooltip" aria-hidden="true">{label}</div>, document.body) : null;
}
