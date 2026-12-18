import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import type { PersonalBotShellOutputInput } from '../../../shared/personal-bot-shell-output-contract';
import { readComposerShellOutput } from '../api/composer';

type Submission = Omit<PersonalBotShellOutputInput, 'cursor'>;
type Preview = { stdout: string; stderr: string; gap: boolean; truncated: boolean };
const MAX_SCOPES = 32;
const MAX_PREVIEW_LENGTH = 32768;
const EMPTY_PREVIEW: Preview = { stdout: '', stderr: '', gap: false, truncated: false };
const submissions = new Map<string, Submission>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function rememberComposerShellOutput(scope: string, submission?: Submission): void {
  submissions.delete(scope);
  if (submission) submissions.set(scope, submission);
  if (submissions.size > MAX_SCOPES) submissions.delete(submissions.keys().next().value!);
  for (const listener of listeners) listener();
}

export function clearComposerShellOutput(): void {
  submissions.clear();
  for (const listener of listeners) listener();
}

export function useComposerShellOutput(scope: string, visible: boolean, generation: { current: number }): Preview {
  const submission = useSyncExternalStore(subscribe, () => submissions.get(scope));
  const [preview, setPreview] = useState(EMPTY_PREVIEW);
  useLayoutEffect(() => {
    setPreview(EMPTY_PREVIEW);
    if (!submission || !visible) return;
    const source: Submission = submission;
    const account = generation.current;
    let connected = true;
    let cursor: PersonalBotShellOutputInput['cursor'];
    let timer: number | undefined;
    let interval = 350;
    let unresolvedReads = 0;
    const current = () => connected && generation.current === account && submissions.get(scope) === submission;

    async function read(): Promise<void> {
      try {
        const result = await readComposerShellOutput({ ...source, cursor });
        if (!current()) return;
        cursor = result.cursor ?? undefined;
        if (result.frames.length || result.gap || result.truncated) {
          setPreview(previous => {
            const next = { ...(result.gap ? EMPTY_PREVIEW : previous), gap: previous.gap || result.gap };
            for (const frame of result.frames) {
              const text = next[frame.stream] + frame.text;
              next[frame.stream] = text.slice(-MAX_PREVIEW_LENGTH);
              next.truncated ||= text.length > MAX_PREVIEW_LENGTH;
            }
            next.truncated ||= result.truncated;
            return next;
          });
        }
        if (result.state === 'finished') return;
        unresolvedReads = result.state === 'pending' ? unresolvedReads + 1 : 0;
        interval = result.frames.length ? 350 : Math.min(2000, interval * 2);
      } catch {
        if (!current()) return;
        setPreview(EMPTY_PREVIEW);
        cursor = undefined;
        unresolvedReads += 1;
        interval = Math.min(2000, interval * 2);
      }
      if (unresolvedReads < 20) timer = window.setTimeout(() => { void read(); }, interval);
    }

    void read();
    return () => {
      connected = false;
      window.clearTimeout(timer);
    };
  }, [generation, scope, submission, visible]);
  return preview;
}
