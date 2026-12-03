/** Offline serialized transport, NOT an OS worker. Real service, executor,
 * host client, session runner and tools; only the model/provider is scripted.
 * The separate restart entry runs this same composition in a new Node process.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { createRuntimeWorkerService, type RuntimeHostToolHandler, type RuntimeWorkerChild } from '../../../../../../src/main/features/cogseed_runtime/worker-process';
import { createNativeRuntimeExecutor } from '../../../../../../src/main/features/cogseed_runtime/runtime-executor';
import { createRuntimeSessionRunner } from '../../../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import type { RuntimeExecutionLoopDeps } from '../../../../../../src/main/features/cogseed_runtime/kernel/execution-loop';
import { createRuntimeToolRunner } from '../../../../../../src/main/features/cogseed_runtime/kernel/tools/runner';
import { createRuntimeHostToolClient } from '../../../../../../src/main/features/cogseed_runtime/kernel/tools/host-tools';
import { createRuntimeModelAdapter, type RuntimeModelProvider } from '../../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
import { COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, type RuntimeEventEnvelope, type RuntimeRunRequest } from '../../../../../../src/main/features/cogseed_runtime/protocol';

export function serializedRuntime(input: {
  provider: RuntimeModelProvider;
  /** B5 exercises default context/memory loaders and the production assembler. */
  productionAssembly?: boolean;
  host: RuntimeHostToolHandler;
  maxInlineTokens?: number;
  toolHistoryBudget?: RuntimeExecutionLoopDeps['toolHistoryBudget'];
  maxPromptContextChars?: number;
}) {
  const pendingRuns: Promise<void>[] = [];
  const service = createRuntimeWorkerService({
    hostToolHandler: input.host,
    spawnWorker() {
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      const emitter = new EventEmitter();
      const lines = createInterface({ input: stdin });
      const write = (value: unknown) => { stdout.write(`${JSON.stringify(value)}\n`); };
      const hostClient = createRuntimeHostToolClient(write);
      const controllers = new Map<string, AbortController>();
      const executor = createNativeRuntimeExecutor({
        modelAdapter: createRuntimeModelAdapter({ provider: input.provider }),
        toolRunnerFactory: request => createRuntimeToolRunner({
          userId: request.userId, requestId: request.requestId, runtimeSessionId: request.runtimeSessionId,
          allowedRoots: request.readOnlyRoots, writableRoots: request.writableRoots,
          workspaceRoot: request.workspaceRoot, toolPolicy: request.toolPolicy,
          capabilities: request.capabilities, hostToolClient: hostClient,
          ...(input.maxInlineTokens === undefined ? {} : { maxInlineToolResultTokens: input.maxInlineTokens }),
        }),
        // Keep the production factory's tool runner, including beginModelStep.
        // No KB/context/model work unrelated to this collection is requested.
        kernelFactory: deps => createRuntimeSessionRunner({ ...deps,
          ...(input.toolHistoryBudget ? { toolHistoryBudget: input.toolHistoryBudget } : {}),
          ...(input.maxPromptContextChars === undefined ? {} : { maxPromptContextChars: input.maxPromptContextChars }),
          ...(input.productionAssembly ? {} : { contextAssembler: () => ({ textSections: [], fileRefs: [], diagnostics: {
            inputContextCount: 0, inputAttachmentCount: 0, truncated: false,
          } }), memoryProvider: () => '' }),
        }),
      });
      const child = Object.assign(emitter, { stdin, stdout, stderr, killed: false,
        kill() {
          if (this.killed) return true;
          this.killed = true;
          for (const controller of controllers.values()) controller.abort();
          hostClient.rejectAll(new Error('Fixture transport closed'));
          lines.close(); stdin.end(); stdout.end(); stderr.end();
          emitter.emit('exit', 0, null);
          return true;
        },
      });
      lines.on('line', line => {
        const message = JSON.parse(line);
        if (message.type === 'hello') write({ type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
          capabilities: ['run', 'cancel', 'shutdown', 'cogseed-host-tools-v1', 'host-call-cancel-v1'] });
        if (message.type === 'host_tool_result') hostClient.resolve(message);
        if (message.type === 'host_tool_cancel') hostClient.cancel(message.call_id, message.reason, message);
        if (message.type === 'cancel') controllers.get(message.request_id)?.abort();
        if (message.type === 'shutdown') child.kill();
        if (message.type === 'run') {
          const controller = new AbortController();
          controllers.set(message.request_id, controller);
          pendingRuns.push((async () => {
            try { for await (const event of executor(message, { signal: controller.signal })) write(event); }
            catch (error) { write({ type: 'error', request_id: message.request_id,
              runtime_session_id: message.runtime_session_id, status: 'failed', error: String(error) }); }
            finally { controllers.delete(message.request_id); }
          })());
        }
      });
      return child as RuntimeWorkerChild;
    },
  });
  return {
    async run(request: RuntimeRunRequest, signal?: AbortSignal) {
      const events: RuntimeEventEnvelope[] = [];
      try { for await (const event of service.run(request, { signal })) events.push(event); }
      finally { await Promise.all(pendingRuns); }
      return events;
    },
    shutdown: () => service.shutdown(),
  };
}

/** Extract only the observation for the scripted model's last proposed call.
 * Never read the fixture or the result store on the model's behalf.
 */
export function modelObservation(message: string, id: string): { content: string; isError: boolean } {
  const match = new RegExp(`<runtime-tool-result id="${id}" name="[^"]+" status="(ok|error)">\\n([\\s\\S]*?)\\n</runtime-tool-result>`).exec(message);
  if (!match) throw new Error(`Missing model-facing observation: ${id}`);
  return { content: match[2], isError: match[1] === 'error' };
}

export function chunkObservation(content: string) {
  const match = /^<tool-result-chunk\b([^>]*)>\n([\s\S]*)\n<\/tool-result-chunk>$/.exec(content);
  if (!match) throw new Error(`Missing complete chunk envelope: ${content.slice(0, 160)}`);
  const attr = (key: string) => new RegExp(`(?:^| )${key}="([^"]*)"`).exec(match[1])?.[1];
  const [start, end] = attr('covered')!.split('-').map(Number);
  return { body: match[2], start, end, next: attr('next_cursor')!,
    sourceStatus: attr('source_status'), sourceIsError: attr('source_is_error') === 'true',
    sourceUnconfirmed: attr('source_unconfirmed') === 'true' };
}
