/** B5: real provider serializers/parsers, offline SSE only. Captures fetch bodies,
 * never treats adapter arguments as wire evidence. No usage is fabricated. */
import { createCogSeedRuntimeProvider } from '../../../../../../src/main/features/cogseed_backend/model-provider';
import type { RuntimeModelProvider, RuntimePromptMessage } from '../../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
import type { PromptRequestDiagnostic } from '../../../../../../src/main/util/prompt-request-diagnostic';

export const PROTOCOLS = ['openai-completions', 'anthropic', 'gemini', 'openai-responses'] as const;
export type Protocol = typeof PROTOCOLS[number];
export type Action = { text: string } | { id: string; name: string; arguments: Record<string, unknown> };
export interface WireCall { rawBody: string; url: string; body: Record<string, any> }
export function wireMessages(protocol: Protocol, body: Record<string, any>): RuntimePromptMessage[] {
  if (protocol === 'gemini') return body.contents.map((m: any) => ({ role: m.role === 'model' ? 'assistant' : 'user', content: m.parts.map((p: any) => p.text).join('') }));
  if (protocol === 'openai-responses') return body.input;
  return body.messages.filter((m: any) => m.role !== 'system');
}
function response(protocol: Protocol, action: Action) {
  const tool = 'name' in action;
  let frames: unknown[];
  if (protocol === 'openai-completions') frames = [{ choices: [{ delta: tool
    ? { tool_calls: [{ index: 0, id: action.id, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.arguments) } }] }
    : { content: action.text } }] }];
  else if (protocol === 'anthropic') frames = [{ type: 'message_start', message: {} }, ...(tool ? [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: action.id, name: action.name } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(action.arguments) } },
  ] : [{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: action.text } }]), { type: 'message_stop' }];
  else if (protocol === 'gemini') frames = [{ candidates: [{ content: { role: 'model', parts: [tool
    ? { functionCall: { id: action.id, name: action.name, args: action.arguments } } : { text: action.text }] } }] }];
  else frames = [...(tool ? [
    { type: 'response.output_item.added', item: { type: 'function_call', call_id: action.id, name: action.name } },
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: action.id, name: action.name, arguments: JSON.stringify(action.arguments) } },
  ] : [{ type: 'response.output_item.added', item: { type: 'message' } }, { type: 'response.output_text.delta', delta: action.text }]), { type: 'response.completed' }];
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
    + (protocol === 'openai-completions' ? 'data: [DONE]\n\n' : ''), { headers: { 'content-type': 'text/event-stream' } });
}
export function wireProvider(protocol: Protocol, script: (index: number, messages: RuntimePromptMessage[], body: Record<string, any>) => Action) {
  const calls: WireCall[] = [], diagnostics: PromptRequestDiagnostic[] = [];
  const provider = createCogSeedRuntimeProvider({
    resolveProfile: async () => ({ profileId: 'b5-offline', provider: 'openai-compatible', protocol,
      model: 'b5-fixture', apiKey: 'b5-not-a-key', baseUrl: 'https://b5.invalid', maxOutputTokens: 2048 }),
    fetchImpl: async (url, init) => {
      const rawBody = String(init?.body), body = JSON.parse(rawBody);
      calls.push({ url: String(url), rawBody, body });
      return response(protocol, script(calls.length - 1, wireMessages(protocol, body), body));
    },
  });
  const observed: RuntimeModelProvider = Object.assign(async function* (input) {
    for await (const chunk of provider(input)) {
      if (chunk.type === 'request_diagnostic') diagnostics.push(chunk.diagnostic);
      yield chunk; // including diagnostics: the adapter/kernel must consume them
    }
  }, { disposeSession: provider.disposeSession, dispose: provider.dispose });
  return { provider: observed, calls, diagnostics };
}
