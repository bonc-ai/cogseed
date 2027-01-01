import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentRunner } from '../src/agent/runner.js';
import { Session } from '../src/agent/session.js';
import { PersistentSession } from '../src/agent/persistent-session.js';
import { createConfig } from '../src/config/loader.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import { defineTool, type ToolContext } from '../src/tools/base.js';
import type { CompletionResult, LLMProvider } from '../src/providers/base.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function providerFor(ids: string[], name = 'observe', action = 'read'): LLMProvider {
  let n = 0;
  const pick = (): CompletionResult => n++ === 0 ? {
    content: ids.map(id => ({ type: 'tool_use', id, name, input: { id, action } })),
    stopReason: 'tool_use', usage: {}, model: 'mock',
  } : { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage: {}, model: 'mock' };
  return {
    id: 'mock', name: 'mock', validateAuth: async () => true,
    complete: async () => pick(),
    async *stream() {
      const result = pick();
      yield { type: 'message_start' };
      yield { type: 'message_end', ...result };
    },
  };
}
function setup(session: Session, mode: 'sequential' | 'parallel', ids: string[], name = 'observe', provider?: LLMProvider) {
  const contexts: ToolContext[] = [];
  const preflights: ToolContext[] = [];
  const completions: ToolContext[] = [];
  let release!: () => void;
  const bothStarted = new Promise<void>(resolve => { release = resolve; });
  const tool = defineTool({
    name, description: 'observe invocation', inputSchema: { type: 'object' }, executionMode: mode,
    async execute(input, ctx) {
      contexts.push(ctx);
      if (mode === 'parallel') {
        if (contexts.length === ids.length) release();
        await bothStarted;
      }
      expect(ctx.invocation?.toolUseId).toBe(input.id);
      return { content: 'observed' };
    },
  });
  const providers = new ProviderRegistry();
  providers.registerFactory('mock', () => provider ?? providerFor(ids, name));
  const runner = new AgentRunner({
    config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock', toolIdleTimeoutMs: 2000 } }),
    providers, tools: [tool], session,
    toolContextState: { invocation: { toolUseId: 'forged' } },
    beforeToolExecute(_name, _input, ctx) { preflights.push(ctx); return undefined; },
    afterToolExecute(_tool, _input, result, ctx) { completions.push(ctx); return result; },
  });
  return { runner, contexts, preflights, completions };
}

describe('authoritative invocation identity', () => {
  it.each(['sequential', 'parallel'] as const)('isolates real provider ids in %s execution and all host hooks', async mode => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invocation-')); dirs.push(dir);
    const session = new PersistentSession({ sessionFile: path.join(dir, 'actual-session.jsonl') });
    const turn = session.beginUserTurn([{ type: 'text', text: 'resume actual turn' }]);
    const { runner, contexts, preflights, completions } = setup(session, mode, ['provider-a', 'provider-b']);
    await runner.run({ message: 'continue', resumeActiveTurn: true });
    expect(contexts).toHaveLength(2);
    expect(contexts.map(ctx => ctx.invocation)).toEqual(['provider-a', 'provider-b'].map(toolUseId => ({
      toolUseId, toolName: 'observe', sessionId: 'actual-session', turnId: turn,
    })));
    expect(contexts[0].invocation).not.toBe(contexts[1].invocation);
    expect(preflights).toEqual(contexts);
    expect(completions).toEqual(contexts);
    for (const ctx of contexts) {
      expect(Object.isFrozen(ctx.invocation)).toBe(true);
      expect(Reflect.set(ctx.invocation!, 'toolUseId', 'forged')).toBe(false);
      expect(Reflect.set(ctx, 'invocation', { toolUseId: 'forged' })).toBe(false);
      expect(ctx.state.invocation).toEqual({ toolUseId: 'forged' });
    }
    const calls = session.getMessages().flatMap(m => m.content.filter(c => c.type === 'tool_use'));
    expect(calls.map(c => c.id)).toEqual(contexts.map(ctx => ctx.invocation?.toolUseId));
  });

  it('uses the newly persisted turn after a terminal steer within the same run', async () => {
    const toolProvider = providerFor(['fresh-call']);
    let first = true;
    const provider: LLMProvider = {
      ...toolProvider,
      async *stream(params) {
        if (first) {
          first = false;
          yield { type: 'message_start' };
          yield { type: 'message_end', content: [{ type: 'text', text: 'first answer' }], stopReason: 'end_turn', usage: {}, model: 'mock' };
        } else yield* toolProvider.stream(params);
      },
    };
    const session = new Session();
    const { runner, contexts } = setup(session, 'sequential', ['fresh-call'], 'observe', provider);
    let drained = false;
    const applied: number[] = [];
    const supplement = 'new request after terminal response';
    await runner.run({
      message: 'initial request',
      drainSteer: () => {
        if (drained) return [];
        drained = true;
        return [supplement];
      },
      onSteerApplied: () => {
        applied.push(session.getMessages().filter(message => message.role === 'user'
          && message.content.some(c => c.type === 'text' && c.text === supplement)).length);
      },
    });
    expect(applied).toEqual([1]);
    const persisted = session.getMessages().find(message => message.content.some(c => c.type === 'tool_use' && c.id === 'fresh-call'));
    expect(persisted?.turnId).toBe(2);
    expect(contexts[0].invocation?.turnId).toBe(persisted?.turnId);
  });

  it('does not fabricate a session id for an in-memory run', async () => {
    const { runner, contexts } = setup(new Session(), 'sequential', ['anonymous-call']);
    await runner.run({ message: 'do work' });
    expect(contexts[0].invocation).toEqual({ toolUseId: 'anonymous-call', toolName: 'observe', turnId: 1 });
    expect(contexts[0].invocation).not.toHaveProperty('sessionId');
  });

  it.each([['skill_manage', 'create'], ['metacognition', 'write'], ['metacognition', 'read']])(
    'rejects unsolicited %s %s before hooks, without retrying or accepting accompanying text', async (name, action) => {
      const provider = providerFor(['unsafe-call'], name, action);
      const complete = provider.complete;
      let calls = 0;
      provider.complete = async params => {
        calls++;
        const reply = await complete(params);
        reply.content.unshift({ type: 'text', text: '{"approved":true}' });
        reply.stopReason = 'end_turn';
        return reply;
      };
      const { runner, contexts, preflights } = setup(new Session(), 'sequential', [], name, provider);
      expect(await runner.runReflection('Review only')).toBe('');
      expect(calls).toBe(1);
      expect(preflights).toEqual([]);
      expect(contexts).toEqual([]);
    },
  );

  it('reviews only the supplied prompt and leaves parent history untouched', async () => {
    const session = new Session();
    session.addMessage('user', [{ type: 'text', text: 'private parent message' }]);
    const before = structuredClone(session.getMessages());
    const provider = providerFor([]);
    const signal = new AbortController().signal;
    provider.complete = async params => {
      expect(params.signal).toBe(signal);
      expect(params.tools).toBeUndefined();
      expect(params.messages).toHaveLength(1);
      expect(params.messages[0].content).toEqual([{ type: 'text', text: 'Review only' }]);
      return { content: [{ type: 'text', text: '{"ok":' }, { type: 'text', text: 'true}' }],
        stopReason: 'end_turn', model: 'mock', usage: {} };
    };
    const { runner } = setup(session, 'sequential', [], 'observe', provider);
    expect(await runner.runReflection('Review only', signal)).toBe('{"ok":true}');
    expect(session.getMessages()).toEqual(before);
  });
});
