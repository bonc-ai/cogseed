import { describe, it, expect, beforeEach } from 'vitest';
import { createRotatingProvider, resolveFirstEventTimeoutMs, FALLBACK_FIRST_EVENT_TIMEOUT_MS, type RotatingCandidate } from '../../../../src/main/model/core-agent/rotating-provider';
import type { LLMProvider, StreamEvent, CompletionParams } from '#core-agent';
import { _clearAll, getCooldown } from '../../../../src/main/model/core-agent/profile-cooldown';

// ── Fake LLMProvider factory ────────────────────────────────────────────

interface FakeBehavior {
  streamEvents?: StreamEvent[];  // yield 这些事件后正常 done
  throwBefore?: unknown;          // 第一个事件之前就抛
  throwAfter?: unknown;           // 第一个事件 yield 之后才抛
  throwAfterN?: { n: number; err: unknown }; // 第 N 个事件 yield 之后才抛
  completeResult?: any;
  completeError?: unknown;
  buildError?: unknown;           // build() 阶段就挂（模拟 external-providers 构造错误）
}

function fakeProvider(id: string, b: FakeBehavior): LLMProvider {
  return {
    id,
    name: id,
    async *stream(_params: CompletionParams): AsyncIterable<StreamEvent> {
      if (b.throwBefore !== undefined) throw b.throwBefore;
      const events = b.streamEvents ?? [];
      for (let i = 0; i < events.length; i++) {
        yield events[i];
        if (b.throwAfter !== undefined && i === 0) throw b.throwAfter;
        if (b.throwAfterN && i === b.throwAfterN.n) throw b.throwAfterN.err;
      }
    },
    async complete(_p: CompletionParams) {
      if (b.completeError !== undefined) throw b.completeError;
      return b.completeResult;
    },
    async validateAuth() { return true; },
  };
}

function candidate(profileId: string, b: FakeBehavior, providerId = 'test', modelId = 'test-model'): RotatingCandidate {
  return {
    profileId,
    providerId,
    modelId,
    build: async () => {
      if (b.buildError !== undefined) throw b.buildError;
      return fakeProvider(profileId, b);
    },
  };
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

const PARAMS: CompletionParams = {
  model: 'test-model',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
};

it.each(['stream', 'complete'] as const)('retained model source fence runs after the final async admission before %s transport', async mode => {
  let current = true, transports = 0, checks = 0;
  const peer: LLMProvider = {
    id: 'synthetic-peer', name: 'Synthetic peer', validateAuth: async () => true,
    async complete() { transports++; return { text: 'current source' } as any; },
    async *stream() { transports++; yield { type: 'text', text: 'current source' } as any; },
  };
  const guard = () => { checks++; if (!current) throw new Error('original source changed'); };
  const make = (invalidate: boolean) => createRotatingProvider({ providerId: 'test',
    candidates: [{ profileId: 'synthetic-source', providerId: 'test', modelId: 'test-model', build: async () => peer }],
    beforeDispatch: async () => { if (invalidate) current = false; },
    beforeModelDispatch: guard,
  });
  const valid = make(false);
  if (mode === 'stream') expect(await collect(valid.stream(PARAMS))).toHaveLength(1);
  else expect(await valid.complete(PARAMS)).toMatchObject({ text: 'current source' });
  expect(transports).toBe(1);
  const before = checks, invalid = make(true);
  await expect(mode === 'stream' ? collect(invalid.stream(PARAMS)) : invalid.complete(PARAMS)).rejects.toThrow('original source changed');
  expect(checks).toBeGreaterThan(before);
  expect(transports, 'Changed private context must never reach provider stream or complete').toBe(1);
});

describe('rotating-provider › 首事件预算（有后备时收紧）', () => {
  it('多候选把过长预算收到 20s，单候选保持原值', () => {
    expect(resolveFirstEventTimeoutMs(180_000, 2)).toBe(FALLBACK_FIRST_EVENT_TIMEOUT_MS);
    expect(resolveFirstEventTimeoutMs(180_000, 1)).toBe(180_000);
    expect(resolveFirstEventTimeoutMs(15_000, 2)).toBe(15_000);
    expect(resolveFirstEventTimeoutMs(0, 2)).toBe(0);
    expect(resolveFirstEventTimeoutMs(undefined, 2)).toBeUndefined();
  });
});

describe('rotating-provider › stream 成功路径', () => {
  beforeEach(() => _clearAll());

  it('唯一候选成功 → 透传所有事件，onSuccess 触发', async () => {
    let winner: string | null = null;
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [candidate('p1', {
        streamEvents: [
          { type: 'text_delta', text: 'hi' } as any,
          { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, model: 'test-model' } as any,
        ],
      })],
      onSuccess: (pid) => { winner = pid; },
    });
    const events = await collect(p.stream(PARAMS));
    expect(events.length).toBe(2);
    expect(winner).toBe('p1');
  });
});

describe('rotating-provider › stream 可轮转失败', () => {
  beforeEach(() => _clearAll());

  it('第一把 401 → 切第二把成功，第一把进冷却，并发出 provider_fallback(auth)', async () => {
    let winner: string | null = null;
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401 });
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { throwBefore: authErr }),
        candidate('p2', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] }),
      ],
      onSuccess: (pid) => { winner = pid; },
    });
    const events = await collect(p.stream(PARAMS));
    expect(events).toContainEqual({ type: 'provider_fallback', reason: 'auth', providerId: 'test' });
    expect((events[events.length - 1] as any).text).toBe('ok');
    expect(winner).toBe('p2');
    expect(getCooldown('p1')?.kind).toBe('auth');
    expect(getCooldown('p2')).toBeUndefined();
  });

  it('429 rate_limit → 同样轮转', async () => {
    const rateErr = Object.assign(new Error('Too Many Requests'), { status: 429 });
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { throwBefore: rateErr }),
        candidate('p2', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] }),
      ],
    });
    const events = await collect(p.stream(PARAMS));
    expect(events.filter((ev) => ev.type === 'provider_fallback')).toHaveLength(1);
    expect(getCooldown('p1')?.kind).toBe('rate_limit');
  });

  it('balance（余额不足）→ 轮转', async () => {
    const balanceErr = new Error('账户余额不足，请充值');
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { throwBefore: balanceErr }),
        candidate('p2', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] }),
      ],
    });
    await collect(p.stream(PARAMS));
    expect(getCooldown('p1')?.kind).toBe('balance');
  });

  it('build() 阶段抛出 key 失败（如 external provider 初始化错）也能轮转', async () => {
    const authErr = new Error('invalid_api_key');
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { buildError: authErr }),
        candidate('p2', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] }),
      ],
    });
    const events = await collect(p.stream(PARAMS));
    expect(events.filter((ev) => ev.type === 'provider_fallback')).toHaveLength(1);
    expect(getCooldown('p1')?.kind).toBe('auth');
  });

  it('fetch failed 先在当前候选重试 3 次，仍失败才切到下一个候选', async () => {
    const netErr = new TypeError('fetch failed');
    let p1Builds = 0;
    let p2Builds = 0;
    const p = createRotatingProvider({
      providerId: 'test',
      networkRetryDelayMs: () => 0,
      candidates: [
        {
          profileId: 'p1',
          providerId: 'test',
          modelId: 'test-model',
          build: async () => {
            p1Builds += 1;
            return fakeProvider('p1', { throwBefore: netErr });
          },
        },
        {
          profileId: 'p2',
          providerId: 'test',
          modelId: 'test-model',
          build: async () => {
            p2Builds += 1;
            return fakeProvider('p2', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] });
          },
        },
      ],
    });
    const events = await collect(p.stream(PARAMS));
    expect(p1Builds).toBe(4); // initial try + 3 retries
    expect(p2Builds).toBe(1);
    expect(events.filter((ev: any) => ev.type === 'retry').map((ev: any) => ev.attempt)).toEqual([1, 2, 3]);
    expect((events[events.length - 1] as any).text).toBe('ok');
    expect(getCooldown('p1')).toBeUndefined();
    expect(getCooldown('p2')).toBeUndefined();
  });
});

describe('rotating-provider › stream 不可轮转失败', () => {
  beforeEach(() => _clearAll());

  it('400 invalid_request → 第一把直接抛，不试第二把', async () => {
    const badReq = Object.assign(new Error('invalid_request_error: missing model'), { status: 400 });
    let p2Called = false;
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { throwBefore: badReq }),
        {
          profileId: 'p2',
          build: async () => { p2Called = true; return fakeProvider('p2', { streamEvents: [] }); },
        },
      ],
    });
    await expect(collect(p.stream(PARAMS))).rejects.toThrow(/invalid_request/);
    expect(p2Called).toBe(false);
    // 且第一把不进冷却（key 本身没问题）
    expect(getCooldown('p1')).toBeUndefined();
  });

  it('content_policy → 直接抛，不轮转', async () => {
    const policy = new Error('content_policy_violation: user asked for X');
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { throwBefore: policy }),
        candidate('p2', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] }),
      ],
    });
    await expect(collect(p.stream(PARAMS))).rejects.toThrow(/content_policy/);
    expect(getCooldown('p1')).toBeUndefined();
  });
});

describe('rotating-provider › stream preamble drain', () => {
  beforeEach(() => _clearAll());

  it('先 yield {type:"start"} 再抛 401 → 仍然能轮转（start 是 preamble 不 commit）', async () => {
    // 这是真实场景：pi-ai 的 stream 始终先 yield 一个 {type:"start"} 事件，
    // 然后在真正打 provider 请求时才 401。如果 rotating-provider 把 "start"
    // 当作内容事件提前 commit，就永远轮转不了 —— 这正是用户看到"没有转"的
    // bug。
    const authErr = Object.assign(new Error('401 Incorrect API key'), { status: 401 });
    let winner: string | null = null;
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', {
          streamEvents: [{ type: 'start', model: 't' } as any],
          throwAfter: authErr,
        }),
        candidate('p2', {
          streamEvents: [
            { type: 'start', model: 't' } as any,
            { type: 'text_delta', text: 'ok' } as any,
          ],
        }),
      ],
      onSuccess: (pid) => { winner = pid; },
    });
    const events = await collect(p.stream(PARAMS));
    expect(winner).toBe('p2');
    expect(getCooldown('p1')?.kind).toBe('auth');
    // p2 的 start + text_delta 都应该透传（前面还有一个 provider_fallback 事件）
    expect(events.length).toBe(3);
    expect((events[events.length - 1] as any).text).toBe('ok');
  });

  it('in-band {type:"error"} 事件也触发轮转', async () => {
    const authErr = Object.assign(new Error('401 invalid'), { status: 401 });
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', {
          streamEvents: [
            { type: 'start', model: 't' } as any,
            { type: 'error', error: authErr } as any,
          ],
        }),
        candidate('p2', {
          streamEvents: [{ type: 'text_delta', text: 'ok' } as any],
        }),
      ],
    });
    const events = await collect(p.stream(PARAMS));
    expect(events.filter((ev) => ev.type === 'provider_fallback')).toHaveLength(1);
    expect((events[events.length - 1] as any).text).toBe('ok');
    expect(getCooldown('p1')?.kind).toBe('auth');
  });

  it('连续 yield 多个 preamble 不会 commit，后续 error 仍可轮转', async () => {
    const authErr = new Error('invalid_api_key');
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', {
          streamEvents: [
            { type: 'start', model: 't' } as any,
            { type: 'content_block_start', index: 0 } as any,
            { type: 'error', error: authErr } as any,
          ],
        }),
        candidate('p2', {
          streamEvents: [{ type: 'text_delta', text: 'ok' } as any],
        }),
      ],
    });
    const events = await collect(p.stream(PARAMS));
    expect((events[events.length - 1] as any).text).toBe('ok');
    expect(getCooldown('p1')?.kind).toBe('auth');
  });
});

describe('rotating-provider › stream 已产出内容后失败', () => {
  beforeEach(() => _clearAll());

  it('yield 了 text_delta 之后再 401 也不轮转（保护已产出内容的完整性）', async () => {
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401 });
    let winner: string | null = null;
    let p2Called = false;
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', {
          streamEvents: [{ type: 'text_delta', text: 'partial' } as any],
          throwAfter: authErr,
        }),
        {
          profileId: 'p2',
          build: async () => { p2Called = true; return fakeProvider('p2', { streamEvents: [] }); },
        },
      ],
      onSuccess: (pid) => { winner = pid; },
    });
    const events: StreamEvent[] = [];
    let thrown: unknown = null;
    try {
      for await (const ev of p.stream(PARAMS)) events.push(ev);
    } catch (err) {
      thrown = err;
    }
    expect(winner).toBe('p1');      // 已 commit
    expect(events.length).toBe(1);  // 把 partial 吐出来了
    expect(thrown).toBeTruthy();    // 最终还是抛了
    expect(p2Called).toBe(false);   // 不换 key
  });
});

describe('rotating-provider › stream 全部候选失败', () => {
  beforeEach(() => _clearAll());

  it('所有候选都 401 → 全部进冷却，最后抛 last error', async () => {
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401 });
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { throwBefore: authErr }),
        candidate('p2', { throwBefore: authErr }),
        candidate('p3', { throwBefore: authErr }),
      ],
    });
    await expect(collect(p.stream(PARAMS))).rejects.toThrow(/Unauthorized/);
    expect(getCooldown('p1')?.kind).toBe('auth');
    expect(getCooldown('p2')?.kind).toBe('auth');
    expect(getCooldown('p3')?.kind).toBe('auth');
  });

  it('候选为空 → 构造时直接抛', () => {
    expect(() => createRotatingProvider({
      providerId: 'test',
      candidates: [],
    })).toThrow(/candidates list is empty/);
  });

  it('所有候选 fetch failed → 各自重试后不进冷却，最终抛非 transient 的汇总错误', async () => {
    const netErr = new TypeError('fetch failed');
    let p1Builds = 0;
    let p2Builds = 0;
    const p = createRotatingProvider({
      providerId: 'test',
      networkRetryDelayMs: () => 0,
      candidates: [
        {
          profileId: 'p1',
          providerId: 'test',
          modelId: 'test-model',
          build: async () => {
            p1Builds += 1;
            return fakeProvider('p1', { throwBefore: netErr });
          },
        },
        {
          profileId: 'p2',
          providerId: 'test',
          modelId: 'test-model',
          build: async () => {
            p2Builds += 1;
            return fakeProvider('p2', { throwBefore: netErr });
          },
        },
      ],
    });
    await expect(collect(p.stream(PARAMS))).rejects.toThrow(/All configured model candidates failed after network retries/);
    expect(p1Builds).toBe(4);
    expect(p2Builds).toBe(4);
    expect(getCooldown('p1')).toBeUndefined();
    expect(getCooldown('p2')).toBeUndefined();
  });
});

describe('rotating-provider › 跨 provider fallback', () => {
  beforeEach(() => _clearAll());

  it('primary openai 401 → fallback anthropic，params.model 被换成 candidate 自己的 model', async () => {
    const authErr = Object.assign(new Error('401 invalid openai key'), { status: 401 });
    // 记录 fake provider 收到的 params.model，验证跨 provider 切换时 model 被 override
    const receivedModels: string[] = [];
    const makeProvider = (id: string, b: FakeBehavior): LLMProvider => ({
      id,
      name: id,
      async *stream(params) {
        receivedModels.push(params.model);
        if (b.throwBefore !== undefined) throw b.throwBefore;
        for (const ev of (b.streamEvents ?? [])) yield ev;
      },
      async complete(params) {
        receivedModels.push(params.model);
        if (b.completeError !== undefined) throw b.completeError;
        return b.completeResult;
      },
      async validateAuth() { return true; },
    });

    const p = createRotatingProvider({
      providerId: 'openai',   // registry 里的路由 id（primary 的 provider）
      candidates: [
        {
          profileId: 'openai:default',
          providerId: 'openai',
          modelId: 'gpt-5.4',
          build: async () => makeProvider('openai', { throwBefore: authErr }),
        },
        {
          profileId: 'anthropic:default',
          providerId: 'anthropic',
          modelId: 'claude-opus-4-7',
          build: async () => makeProvider('anthropic', {
            streamEvents: [{ type: 'text_delta', text: 'hello from claude' } as any],
          }),
        },
      ],
    });

    // AgentRunner 会用 primary 的 defaultModel 调 stream；rotating 内部
    // 必须把它 override 成每个 candidate 自己的 model。
    const events = await collect(p.stream({ ...PARAMS, model: 'gpt-5.4' }));
    expect(events.filter((ev) => ev.type === 'provider_fallback')).toHaveLength(1);
    expect((events[events.length - 1] as any).text).toBe('hello from claude');
    // 第一把 openai 用了 primary 的 model 'gpt-5.4'；第二把 anthropic
    // 必须看到被 override 后的 'claude-opus-4-7'，否则 pi-ai 会抛
    // "No model found for provider: anthropic, model: gpt-5.4"。
    expect(receivedModels).toEqual(['gpt-5.4', 'claude-opus-4-7']);
  });
});

describe('rotating-provider › complete 分支', () => {
  beforeEach(() => _clearAll());

  it('complete 第一把 401 → 切第二把', async () => {
    let winner: string | null = null;
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401 });
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { completeError: authErr }),
        candidate('p2', { completeResult: { content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, model: 'test' } }),
      ],
      onSuccess: (pid) => { winner = pid; },
    });
    const res = await p.complete(PARAMS);
    expect((res.content[0] as any).text).toBe('ok');
    expect(winner).toBe('p2');
    expect(getCooldown('p1')?.kind).toBe('auth');
  });

  it('complete 不可轮转 → 第一把直接抛', async () => {
    const badReq = Object.assign(new Error('invalid_request'), { status: 400 });
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { completeError: badReq }),
        candidate('p2', { completeResult: { content: [], stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, model: 't' } }),
      ],
    });
    await expect(p.complete(PARAMS)).rejects.toThrow(/invalid_request/);
    expect(getCooldown('p1')).toBeUndefined();
  });
});

describe('rotating-provider › 首事件超时(firstEventTimeoutMs)', () => {
  beforeEach(() => _clearAll());

  // 一个 stream 永远不产出事件的候选（模拟上游冷启动挂起）。
  const stalledProvider = (id: string): LLMProvider => ({
    id,
    name: id,
    async *stream() {
      await new Promise(() => { /* never resolves */ });
    },
    async complete() { throw new Error('not used'); },
    async validateAuth() { return true; },
  });

  it('候选迟迟不吐首事件 → 超时换下一个候选，发 provider_fallback(no_first_event_timeout)，不进冷却', async () => {
    const p = createRotatingProvider({
      providerId: 'test',
      firstEventTimeoutMs: 40,
      candidates: [
        { profileId: 'p1', providerId: 'test', modelId: 'm', build: async () => stalledProvider('p1') },
        candidate('p2', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] }),
      ],
    });
    const events = await collect(p.stream(PARAMS));
    expect(events).toContainEqual({ type: 'provider_fallback', reason: 'no_first_event_timeout', providerId: 'test' });
    expect((events[events.length - 1] as any).text).toBe('ok');
    // 超时是 network 类问题，不进冷却
    expect(getCooldown('p1')).toBeUndefined();
    expect(getCooldown('p2')).toBeUndefined();
  });

  it('全部候选都超时 → 抛带 PROVIDER_NO_FIRST_EVENT_TIMEOUT code 的错误', async () => {
    const p = createRotatingProvider({
      providerId: 'test',
      firstEventTimeoutMs: 20,
      candidates: [
        { profileId: 'p1', providerId: 'test', modelId: 'm', build: async () => stalledProvider('p1') },
        { profileId: 'p2', providerId: 'test', modelId: 'm', build: async () => stalledProvider('p2') },
      ],
    });
    const err: unknown = await collect(p.stream(PARAMS)).then(() => null, (e) => e);
    expect((err as { code?: string })?.code).toBe('PROVIDER_NO_FIRST_EVENT_TIMEOUT');
  });

  it('只收到响应头（message_start）后卡住 → 仍按首事件超时轮转，不提前 commit', async () => {
    // pi-provider 把 pi-ai 的 'start' 转发成 'message_start'。它只是响应头，
    // 不是内容；若把它当内容事件，首事件预算会被提前清掉，挂起直到 SDK 超时。
    const headersThenStall: LLMProvider = {
      id: 'p1',
      name: 'p1',
      async *stream() {
        yield { type: 'message_start' } as any;
        await new Promise(() => { /* never resolves */ });
      },
      async complete() { throw new Error('not used'); },
      async validateAuth() { return true; },
    };
    const p = createRotatingProvider({
      providerId: 'test',
      firstEventTimeoutMs: 40,
      candidates: [
        { profileId: 'p1', providerId: 'test', modelId: 'm', build: async () => headersThenStall },
        candidate('p2', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] }),
      ],
    });
    const events = await collect(p.stream(PARAMS));
    expect(events).toContainEqual({ type: 'provider_fallback', reason: 'no_first_event_timeout', providerId: 'test' });
    expect((events[events.length - 1] as any).text).toBe('ok');
  });

  it('preamble 之后卡住也按超时处理（预算覆盖整个首事件阶段）', async () => {
    // p1 先吐 start（preamble 不 commit），然后卡住 → 剩余预算内超时 → 切 p2
    const startThenStall: LLMProvider = {
      id: 'p1',
      name: 'p1',
      async *stream() {
        yield { type: 'start', model: 'm' } as any;
        await new Promise(() => { /* never resolves */ });
      },
      async complete() { throw new Error('not used'); },
      async validateAuth() { return true; },
    };
    const p = createRotatingProvider({
      providerId: 'test',
      firstEventTimeoutMs: 60,
      candidates: [
        { profileId: 'p1', providerId: 'test', modelId: 'm', build: async () => startThenStall },
        candidate('p2', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] }),
      ],
    });
    const events = await collect(p.stream(PARAMS));
    expect(events).toContainEqual({ type: 'provider_fallback', reason: 'no_first_event_timeout', providerId: 'test' });
    expect((events[events.length - 1] as any).text).toBe('ok');
    expect(getCooldown('p1')).toBeUndefined();
  });

  it('首事件超时不重试同一个候选（避免 3× 等待放大）', async () => {
    let p1Builds = 0;
    let p2Builds = 0;
    const p = createRotatingProvider({
      providerId: 'test',
      firstEventTimeoutMs: 30,
      networkRetryAttempts: 3,
      candidates: [
        {
          profileId: 'p1', providerId: 'test', modelId: 'm',
          build: async () => { p1Builds += 1; return stalledProvider('p1'); },
        },
        {
          profileId: 'p2', providerId: 'test', modelId: 'm',
          build: async () => { p2Builds += 1; return fakeProvider('p2', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] }); },
        },
      ],
    });
    const events = await collect(p.stream(PARAMS));
    expect(p1Builds).toBe(1); // 不重试
    expect(p2Builds).toBe(1);
    expect(events.filter((ev) => ev.type === 'retry')).toHaveLength(0);
  });
});

describe('rotating-provider › 全部候选失败的耗尽错误带永久 code（外层不再整轮重试）', () => {
  beforeEach(() => _clearAll());

  it('全 401 → PROVIDER_AUTH_EXHAUSTED，且错误文案仍可读', async () => {
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401 });
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { throwBefore: authErr }),
        candidate('p2', { throwBefore: authErr }),
      ],
    });
    const err: unknown = await collect(p.stream(PARAMS)).then(() => null, (e) => e);
    expect((err as { code?: string })?.code).toBe('PROVIDER_AUTH_EXHAUSTED');
    expect(String((err as Error).message)).toMatch(/Unauthorized/);
    expect(getCooldown('p1')?.kind).toBe('auth');
    expect(getCooldown('p2')?.kind).toBe('auth');
  });

  it('全 fetch failed → PROVIDER_NETWORK_EXHAUSTED（保留原汇总文案）', async () => {
    const netErr = new TypeError('fetch failed');
    const p = createRotatingProvider({
      providerId: 'test',
      networkRetryDelayMs: () => 0,
      candidates: [
        candidate('p1', { throwBefore: netErr }),
        candidate('p2', { throwBefore: netErr }),
      ],
    });
    const err: unknown = await collect(p.stream(PARAMS)).then(() => null, (e) => e);
    expect((err as { code?: string })?.code).toBe('PROVIDER_NETWORK_EXHAUSTED');
    expect(String((err as Error).message)).toMatch(/All configured model candidates failed after network retries/);
    expect(getCooldown('p1')).toBeUndefined();
  });

  it('complete 全 401 也带 PROVIDER_AUTH_EXHAUSTED code', async () => {
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401 });
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        candidate('p1', { completeError: authErr }),
        candidate('p2', { completeError: authErr }),
      ],
    });
    const err: unknown = await p.complete(PARAMS).then(() => null, (e) => e);
    expect((err as { code?: string })?.code).toBe('PROVIDER_AUTH_EXHAUSTED');
  });
});

describe('rotating-provider › Creator 输出上限(maxOutputTokens)', () => {
  it('fallback 候选 cap 高于 Creator ceiling → 实际 provider 请求取 min', async () => {
    const received: Array<{ model?: string; maxTokens?: number }> = [];
    const makeProvider = (id: string, b: FakeBehavior): LLMProvider => ({
      id,
      name: id,
      async *stream(params) {
        received.push({ model: params.model, maxTokens: params.maxTokens });
        if (b.throwBefore !== undefined) throw b.throwBefore;
        for (const ev of (b.streamEvents ?? [])) yield ev;
      },
      async complete() { return {} as any; },
      async validateAuth() { return true; },
    });
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401 });
    const p = createRotatingProvider({
      providerId: 'openai',
      maxOutputTokensCeiling: 8192,
      candidates: [
        {
          profileId: 'o1', providerId: 'openai', modelId: 'gpt-5.4', maxOutputTokens: 32000,
          build: async () => makeProvider('openai', { throwBefore: authErr }),
        },
        {
          profileId: 'd1', providerId: 'deepseek', modelId: 'deepseek-v4-flash', maxOutputTokens: 16384,
          build: async () => makeProvider('deepseek', { streamEvents: [{ type: 'text_delta', text: 'ok' } as any] }),
        },
      ],
    });
    const events = await collect(p.stream({ ...PARAMS, model: 'gpt-5.4', maxTokens: 32000 }));
    expect(events.filter((ev) => ev.type === 'provider_fallback')).toHaveLength(1);
    expect(received[0]).toEqual({ model: 'gpt-5.4', maxTokens: 8192 });
    expect(received[1]).toEqual({ model: 'deepseek-v4-flash', maxTokens: 8192 });
  });

  it('候选未声明 maxOutputTokens → 透传调用方原值', async () => {
    const received: Array<{ model?: string; maxTokens?: number }> = [];
    const p = createRotatingProvider({
      providerId: 'test',
      candidates: [
        {
          profileId: 'p1', providerId: 'test', modelId: 'm',
          build: async () => ({
            id: 'p1', name: 'p1',
            async *stream(params) {
              received.push({ model: params.model, maxTokens: params.maxTokens });
              yield { type: 'text_delta', text: 'ok' } as any;
            },
            async complete() { return {} as any; },
            async validateAuth() { return true; },
          }),
        },
      ],
    });
    await collect(p.stream({ ...PARAMS, maxTokens: 8192 }));
    expect(received).toEqual([{ model: 'm', maxTokens: 8192 }]);
  });

  it('complete fallback also takes the minimum of Creator ceiling, candidate cap, and caller cap', async () => {
    const received: Array<{ model?: string; maxTokens?: number }> = [];
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401 });
    const p = createRotatingProvider({
      providerId: 'openai',
      maxOutputTokensCeiling: 8192,
      candidates: [
        {
          profileId: 'o1', providerId: 'openai', modelId: 'gpt-5.4', maxOutputTokens: 32000,
          build: async () => ({
            id: 'openai', name: 'openai',
            async *stream() { yield { type: 'text_delta', text: 'unused' } as any; },
            async complete(params) {
              received.push({ model: params.model, maxTokens: params.maxTokens });
              throw authErr;
            },
            async validateAuth() { return true; },
          }),
        },
        {
          profileId: 'd1', providerId: 'deepseek', modelId: 'deepseek-v4-flash', maxOutputTokens: 16384,
          build: async () => ({
            id: 'deepseek', name: 'deepseek',
            async *stream() { yield { type: 'text_delta', text: 'unused' } as any; },
            async complete(params) {
              received.push({ model: params.model, maxTokens: params.maxTokens });
              return {} as any;
            },
            async validateAuth() { return true; },
          }),
        },
      ],
    });

    await p.complete({ ...PARAMS, model: 'gpt-5.4', maxTokens: 4096 });

    expect(received).toEqual([
      { model: 'gpt-5.4', maxTokens: 4096 },
      { model: 'deepseek-v4-flash', maxTokens: 4096 },
    ]);
  });
});

describe('host dispatch budget', () => {
  beforeEach(() => _clearAll());
  it.each(['stream', 'complete'] as const)('meters %s retries and prevents the next request when the host stops it', async mode => {
    let gates = 0, requests = 0;
    const networkError = new TypeError('fetch failed');
    const provider = createRotatingProvider({ providerId: 'test', networkRetryDelayMs: () => 0,
      beforeDispatch: async () => { if (++gates > 2) throw Object.assign(new Error('Host quota reached'), { code: 'ABORT_ERR' }); },
      candidates: [{ profileId: 'budgeted', providerId: 'test', modelId: 'test-model', build: async () => ({
        id: 'budgeted', name: 'budgeted', validateAuth: async () => true,
        complete: async () => { requests++; throw networkError; },
        stream: async function* () { requests++; throw networkError; },
      }) }],
    });
    await expect(mode === 'stream' ? collect(provider.stream(PARAMS)) : provider.complete(PARAMS)).rejects.toMatchObject({ code: 'ABORT_ERR' });
    expect(requests).toBe(2); expect(gates).toBe(3);
  });
});
