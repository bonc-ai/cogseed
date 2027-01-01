import { useCallback, useEffect, useMemo, useRef } from 'react';

/**
 * Lightweight cancellation guard for async requests tied to component lifetime
 * and account switches. Replaces repeated mounted/request/accountGeneration refs.
 */
export function useLatestRequest(accountGeneration: { current: number }) {
  const mounted = useRef(true);
  const seq = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      seq.current += 1;
    };
  }, []);

  const begin = useCallback(() => {
    const token = ++seq.current;
    const account = accountGeneration.current;
    return () => mounted.current && seq.current === token && accountGeneration.current === account;
  }, [accountGeneration]);

  const invalidate = useCallback(() => {
    seq.current += 1;
  }, []);

  const isAlive = useCallback((account: number) => (
    mounted.current && accountGeneration.current === account
  ), [accountGeneration]);

  return useMemo(() => ({ begin, invalidate, isAlive }), [begin, invalidate, isAlive]);
}
