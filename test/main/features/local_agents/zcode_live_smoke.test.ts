/**
 * ZCode REAL end-to-end smoke test (opt-in / gated).
 *
 * This is NOT a mocked unit test. It drives the new zcode backend through
 * production code against the REAL ZCode install on this machine:
 *
 *   1. detectOne('zcode') → real bundle discovery + `--version` probe.
 *   2. zcodeBackend.run() → REAL spawn of zcode.cjs in headless
 *      stream-json mode, real NDJSON parse, capturing the live sessionId /
 *      streamed text / usage.
 *   3. A second run with resumeSessionId → REAL `--resume <id>` turn proving
 *      the session binding survives across dispatches.
 *
 * It is gated behind COGSEED_ZCODE_LIVE=1 so the normal suite never spends
 * credits or touches the real install. Run with:
 *
 *   COGSEED_ZCODE_LIVE=1 npm run test:js -- \
 *     test/main/features/local_agents/zcode_live_smoke.test.ts
 *
 * HOME: the suite redirects HOME to a throwaway dir (test/setup-env.ts), but
 * this smoke is about the REAL install — the backend resolves ZCode's personal
 * provider config under HOME. So the suite points HOME back at the machine's
 * real home for its duration (or at COGSEED_ZCODE_HOME when a restricted sandbox
 * needs a writable stand-in with the same `.zcode/v2/provider_config.json`).
 * No ZCODE_* variables are set here: resolving them is exactly what the
 * backend must do on its own.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';

const LIVE = process.env.COGSEED_ZCODE_LIVE === '1';
const d = LIVE ? describe : describe.skip;

/** `os.userInfo()` reads the passwd entry, not the (redirected) `$HOME`. */
const REAL_HOME = process.env.COGSEED_ZCODE_HOME || os.userInfo().homedir;

const CODEWORD = 'blue-falcon-' + String(process.pid).slice(-4);

d('ZCode live smoke — real discovery and backend dispatch', () => {
  let previousHome: string | undefined;
  beforeAll(() => {
    previousHome = process.env.HOME;
    process.env.HOME = REAL_HOME;
  });
  afterAll(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  it('detects the real zcode install from the app bundle', async () => {
    const { detectOne } = await import('../../../../src/main/features/local_agents/registry');
    const entry = await detectOne('zcode');
    // eslint-disable-next-line no-console
    console.log('[live] zcode entry =>', JSON.stringify(entry));
    expect(entry.available).toBe(true);
    expect(entry.path).toBeTruthy();
    expect(entry.version).toBeTruthy();
  }, 60_000);

  it('really runs zcode through the production backend and captures a live session_id + reply + usage', async () => {
    const { detectOne } = await import('../../../../src/main/features/local_agents/registry');
    const { zcodeBackend } = await import('../../../../src/main/features/local_agents/backends/zcode');

    const entry = await detectOne('zcode');
    expect(entry.available).toBe(true);
    const binPath = entry.path as string;

    const events: any[] = [];
    let textOut = '';
    let doneEvent: any;
    let sawTextDelta = false;

    const controller = new AbortController();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-live-'));
    try {
      await zcodeBackend.run({
        binPath,
        prompt: `Remember this codeword: ${CODEWORD}. Reply with exactly: ok`,
        cwd,
        signal: controller.signal,
        timeoutMs: 5 * 60_000,
        onEvent: (e: any) => {
          events.push(e);
          if (e.type === 'text-delta') { sawTextDelta = true; textOut += e.text; }
          if (e.type === 'done') doneEvent = e;
        },
      });
    } finally {
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* best effort */ }
    }

    // eslint-disable-next-line no-console
    console.log('[live] zcode done =>', JSON.stringify({
      status: doneEvent?.status,
      sessionId: doneEvent?.sessionId,
      durationMs: doneEvent?.durationMs,
      usage: doneEvent?.usage,
      reply: (doneEvent?.output ?? textOut).slice(0, 120),
      sawTextDelta,
      eventTypes: [...new Set(events.map(e => e.type))],
    }));

    // Real completion contract from the production backend.
    expect(doneEvent).toBeTruthy();
    expect(doneEvent.status).toBe('completed');
    expect(typeof doneEvent.sessionId).toBe('string');
    expect((doneEvent.sessionId as string).length).toBeGreaterThan(8);
    const reply = (doneEvent.output as string) || textOut;
    expect(reply.length).toBeGreaterThan(0);
    expect(sawTextDelta).toBe(true);
    // Real token accounting from the model.
    expect(doneEvent.usage).toBeTruthy();

    // Turn 2 — the resume contract: --resume <sessionId> restores the exact
    // session, so the codeword from turn 1 must come back.
    const events2: any[] = [];
    let done2: any;
    await zcodeBackend.run({
      binPath,
      prompt: 'What codeword did I tell you? Reply with just the codeword.',
      cwd,
      resumeSessionId: doneEvent.sessionId as string,
      signal: new AbortController().signal,
      timeoutMs: 5 * 60_000,
      onEvent: (e: any) => {
        events2.push(e);
        if (e.type === 'done') done2 = e;
      },
    });
    // eslint-disable-next-line no-console
    console.log('[live] zcode resume done =>', JSON.stringify({
      status: done2?.status,
      sessionId: done2?.sessionId,
      reply: (done2?.output ?? '').slice(0, 120),
    }));
    expect(done2?.status).toBe('completed');
    expect(String(done2?.output ?? '')).toContain(CODEWORD);
  }, 10 * 60_000);
});
