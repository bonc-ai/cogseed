import { describe, expect, it } from 'vitest';
import {
  INTERACTIVE_CLI_OUTPUT_LIMIT, applyInteractiveCliEvent, looksLikeInteractiveAuthUrl,
  mergeInteractiveCliSession, removeInteractiveCliSession, shouldRevealForOutput,
  visibleInteractiveCliSessions,
} from '../../src/renderer-next/src/components/interactiveCliState';
import type { InteractiveCliSessionView } from '../../src/renderer-next/src/api/interactiveCli';

function event(type: string, extra: Record<string, unknown> = {}) {
  return { type, session_id: 'cli-1', status: 'running', ...extra };
}

describe('React interactive CLI push state', () => {
  it('keeps ordinary output hidden and reveals a session when input is needed', () => {
    let state = applyInteractiveCliEvent({}, event('output', { text: 'installing' }));
    expect(visibleInteractiveCliSessions(state)).toEqual([]);
    expect(state['cli-1'].view.output).toBe('installing');
    state = applyInteractiveCliEvent(state, event('waiting_input', { prompt_kind: 'auth_code', sensitive_hint: true }));
    expect(visibleInteractiveCliSessions(state).map(entry => entry.view.session_id)).toEqual(['cli-1']);
    expect(state['cli-1'].view.prompt_kind).toBe('auth_code');
    expect(state['cli-1'].sensitive).toBe(true);
    state = applyInteractiveCliEvent(state, event('output', { text: ' more' }));
    expect(state['cli-1'].view.output).toBe('installing more');
    expect(state['cli-1'].visible).toBe(true);
    expect(visibleInteractiveCliSessions(state)).toHaveLength(1);
  });

  it('reveals an OAuth browser prompt but not ordinary output with a link', () => {
    const auth = 'https://accounts.google.com/o/oauth2/auth?client_id=x';
    expect(looksLikeInteractiveAuthUrl(auth)).toBe(true);
    expect(looksLikeInteractiveAuthUrl('https://example.com/usage')).toBe(false);
    expect(shouldRevealForOutput('Please open this URL to complete sign-in', [auth])).toBe(true);
    expect(shouldRevealForOutput('Read more', [auth])).toBe(false);
    let state = applyInteractiveCliEvent({}, event('output', { text: 'Please visit this link to authorize', urls: [auth] }));
    expect(visibleInteractiveCliSessions(state)).toHaveLength(1);
    state = applyInteractiveCliEvent({}, event('output', { text: 'Read more', urls: ['https://example.com/usage'] }));
    expect(visibleInteractiveCliSessions(state)).toHaveLength(0);
  });

  it('caps accumulated output at the old 64 KiB window and keeps the tail', () => {
    let state = {};
    const a = 'a'.repeat(INTERACTIVE_CLI_OUTPUT_LIMIT - 3);
    state = applyInteractiveCliEvent(state, event('output', { text: a }));
    state = applyInteractiveCliEvent(state, event('output', { text: 'XYZ' }));
    expect(state['cli-1'].view.output.length).toBe(INTERACTIVE_CLI_OUTPUT_LIMIT);
    expect(state['cli-1'].view.output.endsWith('XYZ')).toBe(true);
    expect(state['cli-1'].view.output.startsWith('a')).toBe(true);
  });

  it('records terminal states and ignores malformed push payloads', () => {
    let state = applyInteractiveCliEvent({}, event('output', { text: 'x' }));
    state = applyInteractiveCliEvent(state, event('exited'));
    expect(state['cli-1'].view.status).toBe('exited');
    expect(state['cli-1'].visible).toBe(false);
    const same = applyInteractiveCliEvent(state, null);
    expect(same).toBe(state);
    const invalid = applyInteractiveCliEvent(state, { type: 'output', session_id: '' });
    expect(invalid).toBe(state);
  });

  it('preserves a revealed session when a full session snapshot is merged and removes it explicitly', () => {
    const view: InteractiveCliSessionView = {
      session_id: 'cli-2', command: 'codex login', cwd: '/tmp', status: 'running',
      created_at: '', updated_at: '', output: 'waiting', urls: [], prompt_kind: 'secret', sensitive_hint: true,
    };
    let state = mergeInteractiveCliSession({}, view, false);
    expect(state['cli-2'].visible).toBe(false);
    expect(state['cli-2'].sensitive).toBe(true);
    state = mergeInteractiveCliSession(state, { ...view, status: 'exited' }, false);
    expect(state['cli-2'].view.status).toBe('exited');
    state = removeInteractiveCliSession(state, 'cli-2');
    expect(state).toEqual({});
    expect(removeInteractiveCliSession(state, 'missing')).toBe(state);
  });
});
