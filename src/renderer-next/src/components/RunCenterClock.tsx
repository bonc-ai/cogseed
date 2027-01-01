// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { useMemo, useSyncExternalStore } from 'react';

// One timer per visible renderer. Only the live duration labels subscribe
// to seconds. Relative dates in the ledger and drawer refresh by the minute.
const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;

function tick() {
  now = Date.now();
  for (const update of listeners) update();
}

function syncVisibility() {
  if (timer !== undefined) clearInterval(timer);
  timer = undefined;
  if (listeners.size && document.visibilityState === 'visible') {
    tick();
    timer = setInterval(tick, 1000);
  }
}

function subscribe(update: () => void) {
  listeners.add(update);
  if (listeners.size === 1) {
    document.addEventListener('visibilitychange', syncVisibility);
    syncVisibility();
  }
  return () => {
    listeners.delete(update);
    if (!listeners.size) {
      document.removeEventListener('visibilitychange', syncVisibility);
      syncVisibility();
    }
  };
}

const stopped = () => () => {};
const minute = () => Math.floor(now / 60_000);
const timestamp = () => now;

export function useRunCenterMinute(active: boolean) {
  useSyncExternalStore(active ? subscribe : stopped, minute);
}

export function LiveClock({ startIso }: { startIso?: string }) {
  const start = useMemo(() => startIso ? Date.parse(startIso) : NaN, [startIso]);
  const nowMs = useSyncExternalStore(subscribe, timestamp);
  if (!Number.isFinite(start)) return '';
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${String(min).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  const hr = Math.floor(min / 60);
  return `${hr}:${String(min % 60).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}
