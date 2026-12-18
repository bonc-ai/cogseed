import { on } from 'node:events';
import { format } from 'node:util';

import { runRuntimeWorker, type RuntimeWorkerTransport } from './worker';

/**
 * The parent reads this process's stdout as a JSONL protocol stream. A stray
 * `console.*` from a provider SDK, a tool, or a dependency lands between two
 * frames and produces the host-side `invalid runtime worker json` warning —
 * at worst it can split a tool result and lose the event. Keep stdout for
 * protocol frames only (`process.stdout.write` in worker.ts) and divert every
 * console channel to stderr.
 */
function divertConsoleToStderr(): void {
  const write = (line: string) => {
    try { process.stderr.write(line); } catch { /* stderr already closed */ }
  };
  for (const channel of ['log', 'info', 'debug', 'trace', 'warn', 'error'] as const) {
    console[channel] = (...args: unknown[]) => write(`${format(...args)}\n`);
  }
}

divertConsoleToStderr();

function start(transport?: RuntimeWorkerTransport): void {
  void runRuntimeWorker(undefined, transport).then(
    () => {
      // Electron keeps the Utility Process parent channel alive after the
      // Runtime port closes. The dedicated worker has released its requests.
      if (transport) process.exit(0);
    },
    (err) => {
      process.stderr.write(`[cogseed-runtime-worker] ${(err as Error).message || String(err)}\n`);
      if (transport) process.exit(1);
      process.exitCode = 1;
    },
  );
}

const parent = process.parentPort;
if (parent) {
  parent.once('message', ({ data, ports }) => {
    const port = ports[0];
    if (data?.type !== 'connect-runtime' || ports.length !== 1 || !port) {
      for (const unexpected of ports) unexpected.close();
      process.stderr.write('[cogseed-runtime-worker] invalid Runtime port bootstrap\n');
      process.exit(1);
    }
    const frames = on(port, 'message', { close: ['close'] });
    port.start();
    start({
      messages: (async function* () {
        for await (const [event] of frames) yield event.data;
      })(),
      postMessage: value => port.postMessage(value),
      close: () => port.close(),
    });
  });
} else {
  start();
}
