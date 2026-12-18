import { afterEach, describe, expect, it, vi } from 'vitest';
import * as base from '../../../../src/main/features/local_agents/backends/base';
import { opencodeBackend } from '../../../../src/main/features/local_agents/backends/opencode';

const TEST_NODE = process.env.COGSEED_TEST_NODE || process.execPath;

afterEach(() => { vi.restoreAllMocks(); });

async function runOneShot(prompt: string, script: string) {
  // Substitute a local NDJSON fixture for the CLI, keeping real pipes and exit codes.
  const spawn = base.spawnCli;
  vi.spyOn(base, 'spawnCli').mockImplementation((bin, args, ...rest) =>
    spawn(bin, ['-e', script, '--', ...args], ...rest));
  const events: base.LocalEvent[] = [];
  await opencodeBackend.run({
    binPath: TEST_NODE,
    prompt,
    customArgs: ['--verbose'],
    cwd: process.cwd(),
    signal: new AbortController().signal,
    timeoutMs: 5_000,
    onEvent: event => events.push(event),
  });
  return events;
}

describe('OpenCode one-shot execution', () => {
  it('passes the prompt last, streams text in order and surfaces stderr before completion', async () => {
    const events = await runOneShot('hello world', `
      console.error('warn line');
      for (const text of ['reply:', process.argv.at(-1)]) {
        console.log(JSON.stringify({ type: 'text', part: { text } }));
      }
    `);
    expect(events[0]).toMatchObject({ type: 'process-info', cmd: TEST_NODE });
    expect(events).toContainEqual({ type: 'stderr-line', line: 'warn line' });
    expect(events.filter(event => event.type === 'text-delta').map(event => event.text))
      .toEqual(['reply:', 'hello world']);
    expect(events.at(-1)).toMatchObject({
      type: 'done', status: 'completed', output: 'reply:hello world',
    });
  });

  it('preserves partial output and stderr on a non-zero exit', async () => {
    const events = await runOneShot('fail', `
      console.log(JSON.stringify({ type: 'text', part: { text: 'partial' } }));
      console.error('fatal line');
      process.exitCode = 7;
    `);
    expect(events.at(-1)).toMatchObject({
      type: 'done', status: 'failed', error: 'opencode exited with code 7',
      output: 'partial', stderrTail: expect.stringContaining('fatal line'),
    });
  });
});
