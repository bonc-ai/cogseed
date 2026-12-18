import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';

import { createJsonlHostTransport } from '../../../../src/main/features/cogseed_runtime/host-transport';

const open: Array<{ close(): void }> = [];
afterEach(() => { for (const item of open.splice(0)) item.close(); });

function harness() {
  let written = '';
  const stdin = { write: (chunk: string) => { written += chunk; return true; } } as unknown as NodeJS.WritableStream;
  const stdout = new PassThrough();
  const transport = createJsonlHostTransport({ stdin, stdout });
  open.push({ close: () => transport.close() });
  return { transport, stdout, written: () => written };
}

async function tick() { await new Promise(resolve => setImmediate(resolve)); }

it('writes one JSONL frame and decodes incoming frames in order', async () => {
  const { transport, stdout, written } = harness();
  const frames: unknown[] = [];
  const invalid: string[] = [];
  transport.start(frame => frames.push(frame), line => invalid.push(line));
  transport.send({ type: 'hello', protocol_version: 2 });
  expect(written()).toBe('{"type":"hello","protocol_version":2}\n');
  stdout.write('{"type":"event","status":"started"}\n\n{"type":"result","status":"completed"}\n');
  await tick();
  expect(frames).toEqual([
    { type: 'event', status: 'started' },
    { type: 'result', status: 'completed' },
  ]);
  expect(invalid).toEqual([]);
});

it('reports malformed lines to the caller and stops after close', async () => {
  const { transport, stdout } = harness();
  const frames: unknown[] = [];
  const invalid: Array<{ line: string; error: unknown }> = [];
  transport.start(frame => frames.push(frame), (line, error) => invalid.push({ line, error }));
  stdout.write('not-json\n');
  await tick();
  expect(frames).toEqual([]);
  expect(invalid).toHaveLength(1);
  expect(invalid[0].line).toBe('not-json');
  expect(invalid[0].error).toBeInstanceOf(Error);
  transport.close();
  stdout.write('{"type":"result"}\n');
  await tick();
  expect(frames).toEqual([]);
});
