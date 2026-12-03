/** B5 true new OS process. Parent supplies only disposable config. Historical
 * authority still traverses real router/client/service; source tools never run. */
import fs from 'node:fs';
import { createCogSeedHostToolRouter } from '../../../../../../src/main/features/cogseed_backend/host-tool-router';
import { serializedRuntime } from './result-retrieval-harness';
import { wireProvider, type Protocol } from './prefix-wire-harness';
import type { RuntimeRunRequest } from '../../../../../../src/main/features/cogseed_runtime/protocol';

async function main() {
  const [configFile, receiptFile] = process.argv.slice(2);
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8')) as { request: RuntimeRunRequest; protocol: Protocol; ref: string; cursor: number; replyOnly?: boolean };
  const wire = wireProvider(config.protocol, index => index === 0 && !config.replyOnly
    ? { id: 'resumed-chunk', name: 'tool_result_read_chunk', arguments: { ref: config.ref, cursor: config.cursor, maxTokens: 256 } }
    : { text: 'B5 resumed bounded result.' });
  let hostCalls = 0;
  const hostCallNames: string[] = [];
  const router = createCogSeedHostToolRouter();
  const runtime = serializedRuntime({ productionAssembly: true, provider: wire.provider, host: async (call, context) => { hostCalls++; hostCallNames.push(call.name); return router.handle(call, context); } });
  try {
    const events = await runtime.run(config.request);
    fs.writeFileSync(receiptFile, JSON.stringify({ pid: process.pid, hostCalls, hostCallNames, events, calls: wire.calls, diagnostics: wire.diagnostics }));
  } finally { await runtime.shutdown(); wire.provider.dispose?.(); }
}
main().catch(error => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
