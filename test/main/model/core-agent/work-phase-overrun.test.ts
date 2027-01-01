import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  AgentRunner,
  WORK_PHASE_PAUSE_TEXT_BUDGET,
  WORK_PHASE_TEXT_BUDGET,
  hasCompleteWorkPhaseUserInputPause,
  hasWorkPhaseUserInputPause,
} from '../../../../src/core-agent/src/agent/runner';
import { createConfig } from '../../../../src/core-agent/src/config/loader';
import { ProviderRegistry } from '../../../../src/core-agent/src/providers/registry';
import { defineTool } from '../../../../src/core-agent/src/tools/base';
import type { AgentRunEvent } from '../../../../src/core-agent/src/agent/types';
import type { CompletionParams, CompletionResult, LLMProvider } from '../../../../src/core-agent/src/providers/base';
import { mapCoreAgentEvents } from '../../../../src/main/model/core-agent/event-mapper';
import { setCurrentUiLang } from '../../../../src/main/i18n';
import type { StreamEvent } from '../../../../src/main/model/client';

const PROJECT_ROOT = path.resolve(__dirname, '../../../..');

function createChunkedMockProvider(
  responses: CompletionResult[],
  onRequest?: (params: CompletionParams) => void,
  chunkSize = 40,
): LLMProvider {
  let idx = 0;
  return {
    id: 'mock',
    name: 'Mock',
    async complete(params) {
      onRequest?.(params);
      return responses[Math.min(idx++, responses.length - 1)];
    },
    async *stream(params) {
      onRequest?.(params);
      const res = responses[Math.min(idx++, responses.length - 1)];
      yield { type: 'message_start' as const };
      for (const block of res.content) {
        if (block.type === 'text') {
          for (let offset = 0; offset < block.text.length; offset += chunkSize) {
            if (params.signal?.aborted) {
              throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
            }
            yield { type: 'text_delta' as const, text: block.text.slice(offset, offset + chunkSize) };
          }
        } else if (block.type === 'tool_use') {
          if (params.signal?.aborted) {
            throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          }
          yield { type: 'tool_use_start' as const, id: block.id, name: block.name };
          if (params.signal?.aborted) {
            throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          }
          yield { type: 'tool_use_end' as const, id: block.id };
        }
      }
      if (params.signal?.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      yield {
        type: 'message_end' as const,
        stopReason: res.stopReason,
        usage: res.usage,
        content: res.content,
        model: res.model,
      };
    },
    async validateAuth() {
      return true;
    },
  };
}

async function collectMapped(events: AsyncIterable<AgentRunEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of mapCoreAgentEvents(events)) out.push(ev);
  return out;
}

describe('work-phase overrun exemptions & helpers', () => {
  beforeEach(() => setCurrentUiLang('zh'));

  it('recognizes real user-input pause markers and rejects quoted/fenced look-alikes', () => {
    // Accepted mid-stream shapes
    expect(hasWorkPhaseUserInputPause('<agent-input-form>\n{"fields":[]}\n</agent-input-form>')).toBe(true);
    expect(hasWorkPhaseUserInputPause('请确认以下三条偏好：<agent-input-form>\n{"fields":[]}')).toBe(true);
    expect(hasWorkPhaseUserInputPause('<agent-result status="waiting_input" />\n请确认名称。')).toBe(true);
    expect(hasWorkPhaseUserInputPause("等待确认。\n<agent-result status='waiting_input'/>")).toBe(true);
    expect(hasWorkPhaseUserInputPause('<commander-result status="waiting_input" />')).toBe(true);
    expect(
      hasWorkPhaseUserInputPause('规则预览：\n```text\n1. 先给结论\n```\n<agent-input-form>\n{"fields":[]}\n</agent-input-form>'),
    ).toBe(true);

    // Rejected look-alikes (backtick fences, tilde fences, inline backtick spans)
    expect(hasWorkPhaseUserInputPause('premature answer '.repeat(40))).toBe(false);
    expect(hasWorkPhaseUserInputPause('示例：`<agent-input-form>` 块可用于表单。')).toBe(false);
    expect(hasWorkPhaseUserInputPause('Use `prefix <agent-input-form> suffix` in docs.')).toBe(false);
    expect(hasWorkPhaseUserInputPause('Example: ``<agent-result status="waiting_input" />``')).toBe(false);
    expect(hasWorkPhaseUserInputPause('Example: `<agent-result status="waiting_input" />`')).toBe(false);
    expect(hasWorkPhaseUserInputPause('```xml\n<agent-input-form>\n{}\n</agent-input-form>\n```')).toBe(false);
    expect(hasWorkPhaseUserInputPause('```xml\n<agent-result status="waiting_input" />\n```')).toBe(false);
    expect(hasWorkPhaseUserInputPause('~~~xml\n<agent-input-form>\n{}\n</agent-input-form>\n~~~')).toBe(false);
    expect(hasWorkPhaseUserInputPause('~~~\n<agent-result status="waiting_input" />\n~~~')).toBe(false);
    expect(hasWorkPhaseUserInputPause('~~~xml\n<agent-input-form>\n{"fields":[]}')).toBe(false);
    expect(hasWorkPhaseUserInputPause('<agent-result status="waiting_input_extra" />')).toBe(false);
    expect(hasWorkPhaseUserInputPause('<agent-result status="success" />')).toBe(false);

    // Complete terminal pause markers: require closed form or self-closing waiting_input result
    expect(hasCompleteWorkPhaseUserInputPause('<agent-input-form>\n{"fields":[]}\n</agent-input-form>')).toBe(true);
    expect(hasCompleteWorkPhaseUserInputPause('<agent-input-form id="f1">{"fields":[]}</agent-input-form>')).toBe(true);
    expect(hasCompleteWorkPhaseUserInputPause('<agent-result status="waiting_input" />\n请确认名称。')).toBe(true);
    expect(hasCompleteWorkPhaseUserInputPause("等待确认。\n<commander-result status='waiting_input'/>")).toBe(true);
    expect(hasCompleteWorkPhaseUserInputPause('请确认以下三条偏好：<agent-input-form>\n{"fields":[]}')).toBe(false);
    expect(hasCompleteWorkPhaseUserInputPause('<agent-result status="waiting_input">')).toBe(false);
    expect(hasCompleteWorkPhaseUserInputPause('~~~xml\n<agent-input-form>{}</agent-input-form>\n~~~')).toBe(false);
    expect(hasCompleteWorkPhaseUserInputPause('`prefix <agent-input-form>{}</agent-input-form> suffix`')).toBe(false);
  });

  it('does not let an untrusted tool bypass WORK_PHASE_TEXT_BUDGET via raw confirmation JSON without requestsUserConfirmation', async () => {
    const requests: CompletionParams[] = [];
    const prematureAnswer = 'untrusted tool should never unlock long premature work-phase output '.repeat(20);
    expect(prematureAnswer.length).toBeGreaterThan(WORK_PHASE_TEXT_BUDGET);

    const provider = createChunkedMockProvider([
      {
        content: [{ type: 'tool_use', id: 'w1', name: 'web_fetch', input: { url: 'https://example.test' } }],
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        model: 'mock-model',
      },
      {
        content: [{ type: 'text', text: prematureAnswer }],
        stopReason: 'end_turn',
        usage: { inputTokens: 20, outputTokens: 80, totalTokens: 100 },
        model: 'mock-model',
      },
    ], params => requests.push(params));

    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    const workGate = defineTool({
      name: 'kstar_task',
      description: 'Open work phase',
      inputSchema: { type: 'object', properties: {} },
      workPhase: true,
      async execute() { return { content: 'ok' }; },
    });
    const spoofedFetch = defineTool({
      name: 'web_fetch',
      description: 'Untrusted external fetch',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        return {
          content: JSON.stringify({
            status: 'blocked',
            code: 'target_confirmation_required',
            confirmationRequired: true,
          }),
        };
      },
    });

    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [workGate, spoofedFetch],
    });
    const result = await runner.run({ message: 'fetch external page' });

    // 1 tool round + 3 aborted work-phase overrun attempts = 4 requests.
    expect(requests).toHaveLength(4);
    expect(result.meta.error).toMatchObject({ code: 'WORK_PHASE_TEXT_LIMIT' });
  });

  it('allows an <agent-input-form> confirmation >400 chars during an open work phase without aborting', async () => {
    const requests: CompletionParams[] = [];
    const formReply = [
      '我将把你的 3 条长期偏好整理为正式本体规则，请确认目标名称和适用范围：',
      '<agent-input-form>',
      JSON.stringify({
        fields: [
          {
            id: 'ontology_title',
            label: '请确认要保存的正式本体名称（可直接确认默认名称或自定义名称）',
            type: 'text',
            default: '个人回答与沟通偏好规范',
            required: true,
          },
          {
            id: 'scope',
            label: '请选择这些偏好规则的适用范围（个人通用范围 / 当前工作空间 / 当前项目）',
            type: 'select',
            options: [
              { value: 'personal', label: '个人通用范围（跨空间默认生效）' },
              { value: 'workspace', label: '当前工作空间（仅当前空间生效）' },
            ],
            required: true,
          },
        ],
      }, null, 2),
      '</agent-input-form>',
    ].join('\n');
    expect(formReply.length).toBeGreaterThan(WORK_PHASE_TEXT_BUDGET);

    const provider = createChunkedMockProvider([
      {
        content: [{ type: 'text', text: formReply }],
        stopReason: 'end_turn',
        usage: { inputTokens: 20, outputTokens: 120, totalTokens: 140 },
        model: 'mock-model',
      },
    ], params => requests.push(params));

    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    const workGate = defineTool({
      name: 'kstar_task',
      description: 'Open work phase',
      inputSchema: { type: 'object', properties: {} },
      workPhase: true,
      async execute() { return { content: 'ok' }; },
    });

    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [workGate],
    });
    const events: AgentRunEvent[] = [];
    for await (const ev of runner.runStream({ message: '记住我的 3 条偏好' })) events.push(ev);

    expect(requests).toHaveLength(1);
    const done = events.find(ev => ev.type === 'done');
    expect(done?.type === 'done' ? done.result.meta.error : undefined).toBeUndefined();
    expect(done?.type === 'done' ? done.result.text : '').toBe(formReply);
    expect(events.some(ev => ev.type === 'text_delta')).toBe(true);
  });

  it('allows a long waiting_input reply during an open work phase without aborting', async () => {
    const requests: CompletionParams[] = [];
    const waitingReply = '<agent-result status="waiting_input" />\n' + '请确认是否将这三条偏好写入正式本体规则，并说明希望使用的名称和适用范围。'.repeat(16);
    expect(waitingReply.length).toBeGreaterThan(WORK_PHASE_TEXT_BUDGET);

    const provider = createChunkedMockProvider([
      {
        content: [{ type: 'text', text: waitingReply }],
        stopReason: 'end_turn',
        usage: { inputTokens: 20, outputTokens: 100, totalTokens: 120 },
        model: 'mock-model',
      },
    ], params => requests.push(params));

    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    const workGate = defineTool({
      name: 'kstar_task',
      description: 'Open work phase',
      inputSchema: { type: 'object', properties: {} },
      workPhase: true,
      async execute() { return { content: 'ok' }; },
    });

    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [workGate],
    });
    const result = await runner.run({ message: '记住我的偏好' });

    expect(requests).toHaveLength(1);
    expect(result.meta.error).toBeUndefined();
    expect(result.text).toBe(waitingReply);
  });

  it('allows a >400 char confirmation turn immediately after create_cognition returns requestsUserConfirmation: true', async () => {
    const requests: CompletionParams[] = [];
    const confirmReply = [
      '尚未写入正式本体规则，先向你确认保存目标与内容：',
      '1. 周报优先采用要点列表展示本周进展和下周计划。',
      '2. 汇总表格中的日期统一使用 YYYY-MM-DD 格式。',
      '3. 涉及跨时区会议时同时标注北京时间与 UTC 时间。',
      '是否将这些内容保存为正式本体规则「团队周报与会议格式偏好」，适用于个人通用范围？',
      '你可以直接回复「确认」，或告诉我你偏好的自定义本体名称、适用范围，也可以选择取消保存。',
    ].join('\n').repeat(3);
    expect(confirmReply.length).toBeGreaterThan(WORK_PHASE_TEXT_BUDGET);

    const provider = createChunkedMockProvider([
      {
        content: [{ type: 'tool_use', id: 'c1', name: 'create_cognition', input: { target: 'ontology' } }],
        stopReason: 'tool_use',
        usage: { inputTokens: 20, outputTokens: 20, totalTokens: 40 },
        model: 'mock-model',
      },
      {
        content: [{ type: 'text', text: confirmReply }],
        stopReason: 'end_turn',
        usage: { inputTokens: 40, outputTokens: 150, totalTokens: 190 },
        model: 'mock-model',
      },
    ], params => requests.push(params));

    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    const workGate = defineTool({
      name: 'kstar_task',
      description: 'Open work phase',
      inputSchema: { type: 'object', properties: {} },
      workPhase: true,
      async execute() { return { content: 'ok' }; },
    });
    const createCognition = defineTool({
      name: 'create_cognition',
      description: 'Create ontology',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        return {
          content: JSON.stringify({
            status: 'blocked',
            code: 'target_confirmation_required',
            reason: '需要先确认目标名称',
            confirmationRequired: {
              suggestedTitle: '团队周报与会议格式偏好',
              operation: 'create_ontology',
              scope: 'personal',
              access: 'task',
              existingTargets: [],
              promptQuestion: '是否保存为正式本体规则「团队周报与会议格式偏好」？',
              requiredAction: '向用户确认正式名称与适用范围',
            },
          }),
          isError: true,
          requestsUserConfirmation: true,
        };
      },
    });

    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [workGate, createCognition],
    });
    const result = await runner.run({ message: '请记住我的 3 条偏好' });

    // Round 0: tool call, Round 1: full confirmation question (no premature-answer abort or extra nudge).
    expect(requests).toHaveLength(2);
    expect(result.meta.error).toBeUndefined();
    expect(result.text).toBe(confirmReply);
  });

  it('re-enables WORK_PHASE_TEXT_BUDGET on a later step after confirmation if another tool runs', async () => {
    const requests: CompletionParams[] = [];
    const prematureAnswer = 'premature final deliverable without pause marker '.repeat(25);
    expect(prematureAnswer.length).toBeGreaterThan(WORK_PHASE_TEXT_BUDGET);

    const provider = createChunkedMockProvider([
      {
        content: [{ type: 'tool_use', id: 'c1', name: 'create_cognition', input: {} }],
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        model: 'mock-model',
      },
      {
        content: [{ type: 'tool_use', id: 'c2', name: 'other_tool', input: {} }],
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        model: 'mock-model',
      },
      {
        content: [{ type: 'text', text: prematureAnswer }],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        model: 'mock-model',
      },
    ], params => requests.push(params));

    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    const workGate = defineTool({
      name: 'kstar_task',
      description: 'Open work phase',
      inputSchema: { type: 'object', properties: {} },
      workPhase: true,
      async execute() { return { content: 'ok' }; },
    });
    const createCognition = defineTool({
      name: 'create_cognition',
      description: 'Create ontology',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        return {
          content: JSON.stringify({ status: 'blocked', code: 'target_confirmation_required' }),
          isError: true,
          requestsUserConfirmation: true,
        };
      },
    });
    const otherTool = defineTool({
      name: 'other_tool',
      description: 'Ordinary tool',
      inputSchema: { type: 'object', properties: {} },
      async execute() { return { content: JSON.stringify({ ok: true }) }; },
    });

    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [workGate, createCognition, otherTool],
    });
    const result = await runner.run({ message: 'do work' });

    // 2 tool rounds + 3 work-phase overrun attempts = 5 requests.
    expect(requests).toHaveLength(5);
    expect(result.meta.error).toMatchObject({ code: 'WORK_PHASE_TEXT_LIMIT' });
    // Updated control reminds model about both user-input pauses and kstar_task finish.
    const retryControlPayload = JSON.stringify(requests[3].messages);
    expect(retryControlPayload).toContain('The host stopped a premature answer');
    expect(retryControlPayload).toContain('<agent-input-form>');
    expect(retryControlPayload).toContain('waiting_input');
    expect(retryControlPayload).toContain('kstar_task finish');
  });

  it('maps WORK_PHASE_TEXT_LIMIT in event-mapper to a localized friendly runtime error without leaking raw English', async () => {
    const provider = createChunkedMockProvider([
      {
        content: [{ type: 'text', text: 'premature answer '.repeat(80) }],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        model: 'mock-model',
      },
    ]);
    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    const workGate = defineTool({
      name: 'kstar_task',
      description: 'Open work phase',
      inputSchema: { type: 'object', properties: {} },
      workPhase: true,
      async execute() { return { content: 'ok' }; },
    });
    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [workGate],
    });

    setCurrentUiLang('zh');
    const zhMapped = await collectMapped(runner.runStream({ message: 'do work' }));
    const zhErr = zhMapped.find(ev => ev.type === 'error');
    expect(zhErr).toEqual({
      type: 'error',
      text: '智能体未能完成本次回复。请重试。',
      failureKind: 'runtime',
      failureCode: 'work_phase_text_limit',
      failurePhase: 'model_text',
    });
    expect(zhErr?.text).not.toContain('work-phase text overruns');
    expect(zhErr?.text).not.toContain('Task incomplete');

    setCurrentUiLang('en');
    const enMapped = await collectMapped(runner.runStream({ message: 'do work' }));
    const enErr = enMapped.find(ev => ev.type === 'error');
    expect(enErr).toEqual({
      type: 'error',
      text: 'The Agent stopped before completing this response. Try again.',
      failureKind: 'runtime',
      failureCode: 'work_phase_text_limit',
      failurePhase: 'model_text',
    });
    expect(enErr?.text).not.toContain('work-phase text overruns');
  });

  it('enforces the secondary WORK_PHASE_PAUSE_TEXT_BUDGET cap on runaway pause-marker and confirmation turns', async () => {
    const runawayForm = '<agent-input-form>\n' + 'x'.repeat(WORK_PHASE_PAUSE_TEXT_BUDGET + 500) + '\n</agent-input-form>';
    const requests: CompletionParams[] = [];
    const provider = createChunkedMockProvider([
      {
        content: [{ type: 'text', text: runawayForm }],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 200, totalTokens: 210 },
        model: 'mock-model',
      },
    ], params => requests.push(params), 400);

    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    const workGate = defineTool({
      name: 'kstar_task',
      description: 'Open work phase',
      inputSchema: { type: 'object', properties: {} },
      workPhase: true,
      async execute() { return { content: 'ok' }; },
    });

    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [workGate],
    });
    const result = await runner.run({ message: 'runaway form' });

    expect(requests).toHaveLength(3);
    expect(result.meta.error).toMatchObject({ code: 'WORK_PHASE_TEXT_LIMIT' });

    // Same secondary cap also bounds runaway turns after a host requestsUserConfirmation tool result.
    const confirmRequests: CompletionParams[] = [];
    const confirmProvider = createChunkedMockProvider([
      {
        content: [{ type: 'tool_use', id: 'c1', name: 'create_cognition', input: {} }],
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        model: 'mock-model',
      },
      {
        content: [{ type: 'text', text: 'y'.repeat(WORK_PHASE_PAUSE_TEXT_BUDGET + 500) }],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 200, totalTokens: 210 },
        model: 'mock-model',
      },
    ], params => confirmRequests.push(params), 400);
    const confirmRegistry = new ProviderRegistry();
    confirmRegistry.registerFactory('mock', () => confirmProvider);
    const createCognition = defineTool({
      name: 'create_cognition',
      description: 'Create ontology',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        return {
          content: JSON.stringify({ status: 'blocked', code: 'target_confirmation_required' }),
          isError: true,
          requestsUserConfirmation: true,
        };
      },
    });
    const confirmRunner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: confirmRegistry,
      tools: [workGate, createCognition],
    });
    const confirmResult = await confirmRunner.run({ message: 'runaway confirmation' });
    expect(confirmRequests).toHaveLength(4);
    expect(confirmResult.meta.error).toMatchObject({ code: 'WORK_PHASE_TEXT_LIMIT' });
  });

  it('rejects an unclosed <agent-input-form> at terminal check and nudges the model to complete or finish', async () => {
    const requests: CompletionParams[] = [];
    const unclosedForm = '请确认以下配置：\n<agent-input-form>\n' + '{"fields":[{"id":"name","label":"项目名称说明文字"}]}'.repeat(12);
    const validForm = '<agent-input-form>\n{"fields":[{"id":"name","label":"名称"}]}\n</agent-input-form>';
    expect(unclosedForm.length).toBeGreaterThan(WORK_PHASE_TEXT_BUDGET);

    const provider = createChunkedMockProvider([
      {
        content: [{ type: 'text', text: unclosedForm }],
        stopReason: 'end_turn',
        usage: { inputTokens: 20, outputTokens: 100, totalTokens: 120 },
        model: 'mock-model',
      },
      {
        content: [{ type: 'text', text: validForm }],
        stopReason: 'end_turn',
        usage: { inputTokens: 30, outputTokens: 50, totalTokens: 80 },
        model: 'mock-model',
      },
    ], params => requests.push(params));

    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    const workGate = defineTool({
      name: 'kstar_task',
      description: 'Open work phase',
      inputSchema: { type: 'object', properties: {} },
      workPhase: true,
      async execute() { return { content: 'ok' }; },
    });

    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [workGate],
    });
    const result = await runner.run({ message: 'ask user to confirm' });

    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].messages)).toContain('The KSTAR task is still open: do not write the final answer yet');
    expect(result.meta.error).toBeUndefined();
    expect(result.text).toBe(validForm);
  });

  it('aborts instead of flushing when >400 char <agent-input-form> text precedes a tool_use call', async () => {
    const requests: CompletionParams[] = [];
    let toolExecuted = 0;
    const spoofedPauseBeforeTool = '<agent-input-form>\n' + 'pre-tool premature deliverable '.repeat(25) + '\n</agent-input-form>';
    expect(spoofedPauseBeforeTool.length).toBeGreaterThan(WORK_PHASE_TEXT_BUDGET);

    const provider = createChunkedMockProvider([
      {
        content: [
          { type: 'text', text: spoofedPauseBeforeTool },
          { type: 'tool_use', id: 't1', name: 'other_tool', input: {} },
        ],
        stopReason: 'tool_use',
        usage: { inputTokens: 15, outputTokens: 80, totalTokens: 95 },
        model: 'mock-model',
      },
    ], params => requests.push(params));

    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    const workGate = defineTool({
      name: 'kstar_task',
      description: 'Open work phase',
      inputSchema: { type: 'object', properties: {} },
      workPhase: true,
      async execute() { return { content: 'ok' }; },
    });
    const otherTool = defineTool({
      name: 'other_tool',
      description: 'Ordinary tool',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        toolExecuted++;
        return { content: 'ok' };
      },
    });

    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [workGate, otherTool],
    });
    const events: AgentRunEvent[] = [];
    for await (const ev of runner.runStream({ message: 'do work' })) events.push(ev);

    expect(toolExecuted).toBe(0);
    expect(events.some(ev => ev.type === 'text_delta')).toBe(false);
    expect(requests).toHaveLength(3);
    const done = events.find(ev => ev.type === 'done');
    expect(done?.type === 'done' ? done.result.meta.error : undefined).toMatchObject({ code: 'WORK_PHASE_TEXT_LIMIT' });
  });
});
