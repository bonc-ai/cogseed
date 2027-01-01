import { useRef } from 'react';

/** One identity per confirmed edit in this dialog. */
export function useCreationRequest() {
  const last = useRef<{ key: string; id: string } | null>(null);
  return (input: unknown) => {
    const key = JSON.stringify(input);
    if (last.current?.key !== key) last.current = { key, id: crypto.randomUUID() };
    return last.current.id;
  };
}
