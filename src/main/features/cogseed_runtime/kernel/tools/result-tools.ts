/** Runtime owns admission and a stable ledger; host owns live source authority.
 * Neither opaque refs nor model text grant source access. The shared reader
 * serializes reservations/settlement by this same ledger object across steps.
 */
import { createToolResultReader, rememberResultCursor, TOOL_RESULT_ROUND_MAX_TOKENS, type ResultReadAuthority, type ResultReadLedger, type ResultReadResponse } from '../../../../util/tool-result-reader';
import { resultReadKey } from '../../../../util/tool-result-read-key';
import type { RuntimeResultEvidence, RuntimeResultStep } from './runner';

export function combineResultAuthorities(values: readonly ResultReadAuthority[]): ResultReadAuthority | null {
  if (!values.length) return null;
  const versions = new Set(values.flatMap(v => v.sourceVersion ? [v.sourceVersion] : []));
  if (versions.size > 1) return null;
  return { ...(versions.size ? { sourceVersion: [...versions][0] } : {}),
    sourceStatus: values.some(v => v.sourceStatus === 'incomplete') ? 'incomplete' : values.some(v => v.sourceStatus !== 'complete') ? 'unknown' : 'complete',
    sourceIsError: values.some(v => v.sourceIsError), sourceUnconfirmed: values.some(v => v.sourceUnconfirmed) };
}
export function createRuntimeResultTools(options: { toolResultsDir: string; authorize?: (ref: string, signal?: AbortSignal | null) => Promise<ResultReadAuthority | null> }) {
  const ledger: ResultReadLedger = { epoch: 0, remainingTokens: TOOL_RESULT_ROUND_MAX_TOKENS, readKeys: new Set() };
  let admitted = new Map<string, ResultReadAuthority>();
  let initialized = false;
  let generation = 0;
  const fail = (code: string): ResultReadResponse => ({ content: `[${code}] Result retrieval requires current scoped source evidence.`, isError: true });
  let readTail: Promise<void> = Promise.resolve();
  const tools = {
    beginModelStep(input: RuntimeResultStep): void {
      if (!Number.isSafeInteger(input.epoch) || input.epoch < 0) throw new Error('invalid result epoch');
      generation++;
      if (ledger.epoch !== input.epoch) ledger.readKeys = new Set();
      ledger.epoch = input.epoch; ledger.remainingTokens = TOOL_RESULT_ROUND_MAX_TOKENS;
      const groups = new Map<string, RuntimeResultEvidence[]>();
      for (const e of input.evidence) groups.set(e.ref, [...(groups.get(e.ref) ?? []), e]);
      admitted = new Map([...groups].flatMap(([ref, values]) => { const a = combineResultAuthorities(values); return a ? [[ref, a] as const] : []; }));
      for (const read of input.restoredReads ?? []) {
        const source = admitted.get(read.ref);
        // Missing legacy source version is verified against actual bytes by
        // the reader before dedup. Never fabricate one from path or mtime.
        if (source && read.epoch === ledger.epoch && (!source.sourceVersion || source.sourceVersion === read.sourceVersion)
          && /^[a-f0-9]{64}$/.test(read.sourceVersion)
          && ((read.kind === 'chunk' && Number.isSafeInteger(read.cursor) && read.cursor! >= 0)
            || (read.kind === 'search' && /^[a-f0-9]{64}$/.test(read.queryDigest ?? '')))
          && read.readKey === resultReadKey(read)) {
          ledger.readKeys.add(read.readKey);
          rememberResultCursor(ledger, read);
        }
      }
      initialized = true;
    },
    async read(name: string, input: Record<string, unknown>, signal?: AbortSignal | null): Promise<ResultReadResponse> {
      if (!initialized) return fail('E_RESULT_CONTEXT_REQUIRED');
      const keys = name === 'tool_result_search' ? ['ref', 'query'] : ['ref', 'cursor', 'maxTokens'];
      if (Object.keys(input).some(k => !keys.includes(k)) || typeof input.ref !== 'string'
        || (name === 'tool_result_search' ? typeof input.query !== 'string'
          : !Number.isInteger(input.cursor) || Number(input.cursor) < 0 || (input.maxTokens !== undefined && (!Number.isInteger(input.maxTokens) || Number(input.maxTokens) < 0)))) return fail('E_BAD_INPUT');
      const ref = input.ref.trim();
      const evidence = admitted.get(ref);
      if (!evidence) return fail('E_RESULT_REF_SCOPE');
      const step = generation;
      try {
        if (signal?.aborted || !options.authorize) return fail('E_RESULT_SOURCE_RECHECK_REQUIRED');
        const live = await abortable(options.authorize(ref, signal), signal);
        if (!live || signal?.aborted || generation !== step) return fail('E_RESULT_SOURCE_RECHECK_REQUIRED');
        const authority = combineResultAuthorities([evidence, live]);
        if (!authority) return fail('E_RESULT_SOURCE_CHANGED');
        const reader = createToolResultReader({ toolResultsDir: options.toolResultsDir, ledger, includeSourceState: true,
          authorize: () => generation === step && admitted.has(ref) && !signal?.aborted ? authority : null,
          beforeCommit: async () => {
            const latest = await abortable(options.authorize!(ref, signal), signal);
            if (!latest || signal?.aborted || generation !== step) return false;
            const checked = combineResultAuthorities([evidence, latest]);
            return !!checked && JSON.stringify(checked) === JSON.stringify(authority);
          },
        });
        const result = name === 'tool_result_search'
          ? await reader.search({ ref, query: input.query as string }, signal)
          : await reader.readChunk({ ref, cursor: input.cursor as number, ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens as number } : {}) }, signal);
        return result.isError ? { ...result, content: result.content.replace('E_RESULT_SOURCE_VERSION', 'E_RESULT_SOURCE_CHANGED') } : result;
      } catch { return fail('E_RESULT_SOURCE_RECHECK_REQUIRED'); }
    },
  };
  return { beginModelStep: tools.beginModelStep,
    async run(name: string, input: Record<string, unknown>, signal?: AbortSignal | null): Promise<ResultReadResponse> {
      const acceptedGeneration = generation;
      const previous = readTail;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      readTail = previous.then(() => gate);
      try { await abortable(previous, signal); return generation === acceptedGeneration ? await tools.read(name, input, signal) : fail('E_RESULT_SOURCE_RECHECK_REQUIRED'); }
      catch { return fail('E_RESULT_SOURCE_RECHECK_REQUIRED'); }
      finally { release(); }
    },
  };
}

/** Use the existing call signal, including the loop's per-tool deadline. A
 * missing/hung bridge never forces a read or a new timeout framework. */
async function abortable<T>(pending: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return pending;
  if (signal.aborted) { void pending.catch(() => {}); throw new Error('aborted'); }
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([pending, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}
