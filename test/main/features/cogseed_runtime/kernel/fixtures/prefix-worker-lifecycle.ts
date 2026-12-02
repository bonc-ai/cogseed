/** B5 real worker shutdown/EOF boundary. Injects a real native executor with an
 * offline provider; stdout remains the actual worker JSONL protocol. A receipt
 * observes abort and provider.dispose forwarding, not packaged launcher behavior. */
import fs from 'node:fs';
import { runRuntimeWorker } from '../../../../../../src/main/features/cogseed_runtime/worker';
import { createNativeRuntimeExecutor } from '../../../../../../src/main/features/cogseed_runtime/runtime-executor';
import { createRuntimeModelAdapter } from '../../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
import { createRuntimeSessionRunner } from '../../../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import type { RuntimeModelProvider } from '../../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';

const receiptFile = process.argv[2];
let entered = false, aborted = false, disposed = 0, workerReturned = false;
const receipt = () => fs.writeFileSync(receiptFile, JSON.stringify({ pid: process.pid, entered, aborted, disposed, workerReturned,
  stdinFlowing: process.stdin.readableFlowing, stdinPaused: process.stdin.isPaused(),
  activeResources: process.getActiveResourcesInfo(),
}));
const provider: RuntimeModelProvider = Object.assign(async function* (input) {
  entered = true; receipt(); // separate file handshake; stdout is protocol only
  await new Promise<void>(resolve => {
    const stop = () => { aborted = true; receipt(); resolve(); };
    if (input.signal?.aborted) stop(); else input.signal?.addEventListener('abort', stop, { once: true });
  });
  yield { type: 'delta' as const, text: 'must not surface after cancellation' };
}, { dispose() { disposed++; receipt(); } });
const executor = createNativeRuntimeExecutor({ modelAdapter: createRuntimeModelAdapter({ provider }),
  toolRunnerFactory: () => ({ catalog: [], run: async () => { throw new Error('Lifecycle fixture must not execute tools'); } }),
  kernelFactory: deps => createRuntimeSessionRunner(deps),
});
runRuntimeWorker(executor).then(() => { workerReturned = true; receipt(); }).catch(error => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
