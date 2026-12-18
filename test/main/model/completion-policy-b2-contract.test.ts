/** B2 source-contract diagnostic, not live/recovery activation coverage.
 * Real PersistentSession + AgentRunner + Main raw observer/result cap; local
 * scripted provider only. Shows which pre-policy evidence cannot be recovered
 * from the persisted parent call after its original generator disappears. */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPostPolicyObserver } from '../../../src/main/model/core-agent/client';
import { capToolResult } from '../../../src/main/util/tool-result-cap';
import type { CanonicalToolResultReceipt } from '../../../src/main/model/client';
import type { ToolContext } from '../../../src/core-agent/src/tools/base';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function observePendingCluster(contextWindow: number) {
  const { AgentRunner, PersistentSession } = await import('../../../src/core-agent/src/index');
  const { ProviderRegistry } = await import('../../../src/core-agent/src/providers/registry');
  const { createConfig } = await import('../../../src/core-agent/src/config/loader');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-policy-contract-'));
  const sessionFile = path.join(dir, 'gconv-parent.jsonl');
  const session = new PersistentSession({ sessionFile });
  const external = deferred<void>();
  const externalStarted = deferred<void>();
  const nativeCaptured = deferred<void>();
  const receipts: CanonicalToolResultReceipt[] = [];
  const ledgers: Array<{ initialTokens: number; remainingTokens: number }> = [];
  const observer = createPostPolicyObserver(session.getSessionId(), async receipt => {
    receipts.push(receipt);
    if (receipt.invocation.toolUseId === 'native-call') nativeCaptured.resolve();
  });
  const nativeContent = 'n'.repeat(24_000);
  const externalContent = 'e'.repeat(24_000);
  let executions = 0;
  const tools = observer.wrapTools([{
    name: 'dispatch_to', description: 'scripted nested completion',
    inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
    executionMode: 'parallel' as const,
    async execute(input: Record<string, unknown>, ctx: ToolContext) {
      executions++;
      ledgers.push(structuredClone(ctx.state.toolResultInlineLedger) as typeof ledgers[number]);
      if (input.target === 'external') {
        externalStarted.resolve();
        await external.promise;
        return { content: externalContent };
      }
      return { content: nativeContent };
    },
  }]);
  let providerCalls = 0;
  const providers = new ProviderRegistry();
  providers.registerFactory('fixture', () => ({
    id: 'fixture', name: 'scripted', validateAuth: async () => true,
    complete: async () => { throw new Error('unexpected provider complete'); },
    async *stream() {
      const first = providerCalls++ === 0;
      yield { type: 'message_start' as const };
      yield { type: 'message_end' as const,
        content: first ? [
          { type: 'tool_use' as const, id: 'native-call', name: 'dispatch_to', input: { target: 'native' } },
          { type: 'tool_use' as const, id: 'external-call', name: 'dispatch_to', input: { target: 'external' } },
        ] : [{ type: 'text' as const, text: 'finished' }],
        stopReason: first ? 'tool_use' as const : 'end_turn' as const,
        usage: {}, model: 'fixture-model' };
    },
  }));
  const config = createConfig({ agent: { defaultProvider: 'fixture', defaultModel: 'fixture-model' } });
  config.models.catalog['fixture-model'] = { contextWindow, maxOutputTokens: 1_000 } as typeof config.models.catalog[string];
  const runner = new AgentRunner({ config, providers, session, tools,
    transformToolResult: (name, result, ctx) => capToolResult(name, result, ctx,
      { maxInlineTokens: 8_000, toolResultsDir: path.join(dir, 'spills') }),
  });
  let consume: Promise<void> | undefined;
  let readinessTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    consume = (async () => {
      for await (const _event of observer.events(runner.runStream({ message: 'original request' }))) { /* drain raw production events */ }
    })();
    // The completion branch fails immediately if a fixture/provider error
    // prevents reaching this point; no arbitrary time or 60-minute wait.
    await Promise.race([
      Promise.all([externalStarted.promise, nativeCaptured.promise]),
      consume.then(() => { throw new Error('fixture ended before pending-cluster observation'); }),
      new Promise<never>((_, reject) => { readinessTimeout = setTimeout(() => reject(new Error('fixture pending-cluster readiness exceeded 2 seconds')), 2_000); }),
    ]);
    clearTimeout(readinessTimeout);
    const pendingRows = fs.readFileSync(sessionFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const pendingDeclarations = pendingRows.flatMap(row => row.content).filter(block => block.type === 'tool_use');
    const pendingResultCount = pendingRows.flatMap(row => row.content).filter(block => block.type === 'tool_result').length;
    const policyInSession = [sessionFile, `${sessionFile}.context.json`].filter(file => fs.existsSync(file))
      .some(file => /toolResultInlineLedger|initialTokens|remainingTokens/.test(fs.readFileSync(file, 'utf8')));
    const pendingReceipts = structuredClone(receipts);
    external.resolve();
    await consume;
    const canonical = receipts.find(receipt => receipt.invocation.toolUseId === 'external-call')!;
    const raw = fs.readFileSync(sessionFile, 'utf8');
    const stored = raw.trim().split('\n').flatMap(line => JSON.parse(line).content)
      .find(block => block.type === 'tool_result' && block.toolUseId === 'external-call');
    return { pendingDeclarations, pendingResultCount, policyInSession, pendingReceipts, ledgers,
      canonical, stored, externalContent, executions, providerCalls };
  } finally {
    clearTimeout(readinessTimeout);
    external.resolve();
    await consume?.catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('B2 missing historical completion-policy contract', () => {
  it('retains a completed sibling before parent batch commit but has no external canonical or durable budget while pending', async () => {
    const r = await observePendingCluster(200_000);
    expect(r.pendingDeclarations.map(call => call.id)).toEqual(['native-call', 'external-call']);
    expect(r.pendingResultCount).toBe(0);
    expect(r.pendingReceipts.map(receipt => receipt.invocation.toolUseId)).toEqual(['native-call']);
    expect(r.policyInSession).toBe(false);
    expect(r.ledgers).toHaveLength(2);
    expect(r.ledgers[0].initialTokens).toBe(16_000);
    expect(r.stored).toEqual({ type: 'tool_result', toolUseId: 'external-call', ...r.canonical.result });
    expect(r.executions).toBe(2);
    expect(r.providerCalls).toBe(2);
  });

  it('the same persisted declarations and producer output need different canonical results under actual context-derived shared budgets', async () => {
    const ample = await observePendingCluster(200_000);
    const tight = await observePendingCluster(10_000);
    expect(tight.pendingDeclarations).toEqual(ample.pendingDeclarations);
    expect(tight.externalContent).toBe(ample.externalContent);
    expect(tight.ledgers[0].initialTokens).toBeLessThan(ample.ledgers[0].initialTokens);
    expect(ample.canonical.result.content).toBe(ample.externalContent);
    expect(tight.canonical.result.content).not.toBe(tight.externalContent);
    expect(tight.canonical.result.content).toContain('persisted-output');
    expect(tight.stored).toEqual({ type: 'tool_result', toolUseId: 'external-call', ...tight.canonical.result });
    expect(tight.policyInSession || ample.policyInSession).toBe(false);
  });
});
