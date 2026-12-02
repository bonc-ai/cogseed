/** Invoked only by the A4 test with COGSEED_TEST_NODE --import tsx.
 * COGSEED_WORKSPACE_ROOT must point at the parent's disposable container BEFORE imports.
 * No MCP source is invoked. All authority comes from real owning raw records.
 */
import fs from 'node:fs';
import { createCogSeedHostToolRouter } from '../../../../../../src/main/features/cogseed_backend/host-tool-router';
import { serializedRuntime } from './result-retrieval-harness';
import type { RuntimeRunRequest } from '../../../../../../src/main/features/cogseed_runtime/protocol';

async function main() {
  const [configFile, receiptFile] = process.argv.slice(2);
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8')) as {
    request: RuntimeRunRequest; ref: string; cursor: number;
  };
  let round = 0, hostCalls = 0;
  const hostCallNames: string[] = [];
  const router = createCogSeedHostToolRouter();
  const runtime = serializedRuntime({
    host: async (call, context) => { hostCalls++; hostCallNames.push(call.name); return router.handle(call, context); },
    provider: async function* () {
      if (round++ === 0) yield { type: 'tool_call', call: { id: 'resume', name: 'tool_result_read_chunk',
        arguments: { ref: config.ref, cursor: config.cursor, maxTokens: 1000 } } };
      else yield { type: 'delta', text: 'Offline historical ref attempt finished.' };
    },
  });
  try {
    const events = await runtime.run(config.request);
    fs.writeFileSync(receiptFile, JSON.stringify({ pid: process.pid, hostCalls, modelCalls: round, hostCallNames, events }));
  } finally { await runtime.shutdown(); }
}
main().catch(error => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
