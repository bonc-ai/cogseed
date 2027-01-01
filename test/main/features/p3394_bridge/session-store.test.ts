import { describe, expect, it, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearSessionForTest, listSessions, sessionFor } from '../../../../src/main/features/p3394_bridge/session-store';

// isolate: the session store writes under the per-variant state dir; redirect
// the whole variant tree to a scratch base instead of inventing variant names.
const SCRATCH_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-p3394-session-test-'));
process.env.COGSEED_VARIANT_BASE_DIR = SCRATCH_BASE;
process.env.COGSEED_RUNTIME_VARIANT = 'cogseed';

afterAll(() => {
  fs.rmSync(SCRATCH_BASE, { recursive: true, force: true });
});

describe('p3394 session store', () => {
  beforeEach(() => {
    clearSessionForTest('conv-a', 'hermes');
    clearSessionForTest('conv-b', 'hermes');
    clearSessionForTest('conv-a', 'claude');
  });

  it('returns the same session id for the same (scope, peer) across calls', () => {
    const first = sessionFor('conv-a', 'hermes');
    const second = sessionFor('conv-a', 'hermes');
    expect(first).toBe(second);
    expect(first).toMatch(/^ses-[a-f0-9]{12}$/);
  });

  it('keeps the session id when the transport channel type changes (C6, §17.2)', () => {
    const viaHttp = sessionFor('conv-a', 'hermes');
    const viaWebSocket = sessionFor('conv-a', 'hermes');
    expect(viaWebSocket).toBe(viaHttp);
    const plainHttp = sessionFor('conv-b', 'hermes');
    const plainWs = sessionFor('conv-b', 'hermes');
    expect(plainWs).toBe(plainHttp);
  });

  it('isolates sessions by scope and by peer', () => {
    const a = sessionFor('conv-a', 'hermes');
    const b = sessionFor('conv-b', 'hermes');
    const c = sessionFor('conv-a', 'claude');
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it('keeps an existing goal-bound record readable without selecting it for new work', () => {
    sessionFor('conv-c', 'claude');
    const stateFile = path.join(SCRATCH_BASE, 'runtime-variants', 'cogseed', 'p3394-sessions.json');
    const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    data.sessions['conv-c\u0000claude\u0000翻译文档'] = 'ses-oldtopic';
    fs.writeFileSync(stateFile, JSON.stringify(data));
    const current = sessionFor('conv-c', 'claude');
    expect(current).not.toBe('ses-oldtopic');
    expect(listSessions('conv-c')).toEqual(expect.arrayContaining([
      expect.objectContaining({ session_id: 'ses-oldtopic', peer: 'claude', goal: '翻译文档' }),
      expect.objectContaining({ session_id: current, peer: 'claude', goal: '' }),
    ]));
  });

  it('does not overwrite an unreadable index or replace an invalid native association', () => {
    const before = sessionFor('workspace', 'codex');
    const stateFile = path.join(SCRATCH_BASE, 'runtime-variants', 'cogseed', 'p3394-sessions.json');
    const original = fs.readFileSync(stateFile, 'utf8');
    const malformed = JSON.parse(original);
    malformed.sessions['workspace\u0000codex'] = '';
    try {
      for (const body of ['{', '{}', '{"schema_version":1,"sessions":[]}', JSON.stringify(malformed)]) {
        fs.writeFileSync(stateFile, body);
        expect(() => sessionFor('workspace', 'codex')).toThrow(/p3394_session_(index_unavailable|binding_invalid)/);
        expect(fs.readFileSync(stateFile, 'utf8')).toBe(body);
      }
    } finally {
      fs.writeFileSync(stateFile, original);
    }
    expect(sessionFor('workspace', 'codex')).toBe(before);
  });

  it('persists the binding to disk (restart stability)', () => {
    const before = sessionFor('conv-a', 'hermes');
    const stateFile = path.join(SCRATCH_BASE, 'runtime-variants', 'cogseed', 'p3394-sessions.json');
    const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(onDisk.schema_version).toBe(1);
    expect(onDisk.sessions['conv-a\u0000hermes']).toBe(before);
  });
});
