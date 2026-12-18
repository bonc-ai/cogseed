import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const { installRecallLiveBudget } = createRequire(import.meta.url)('../../../helpers/recall-live-budget.cjs');

it('reserves each request before dispatch, counts retries and refuses unpriced or oversized calls', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-live-cost-'));
  const fetch = vi.fn(async () => new Response('ok'));
  try {
    const guarded = installRecallLiveBudget(root, fetch);
    const call = (patch = {}) => guarded('https://api.z.ai/api/paas/v4/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'glm-5.2', messages: [{ role: 'user', content: '合成验收' }], max_tokens: 8192, ...patch }) });
    await call(); await call();
    expect(fetch).toHaveBeenCalledTimes(2);
    const file = path.join(root, 'live-cost-reservations.json');
    const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(ledger.requests).toHaveLength(2);
    expect(ledger.reservedCny).toBeGreaterThan(0);
    await expect(call({ max_tokens: 32768 })).rejects.toThrow('ceiling');
    await expect(call({ model: 'another-model' })).rejects.toThrow('route changed');
    const narrow = installRecallLiveBudget(root, fetch, { maxInputBytes: 100 });
    await expect(narrow('https://api.z.ai/api/paas/v4/chat/completions', { method: 'POST',
      body: JSON.stringify({ model: 'glm-5.2', messages: [{ role: 'user', content: 'x'.repeat(101) }], max_tokens: 4096 }) }))
      .rejects.toThrow('input byte ceiling');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).requests).toHaveLength(2);
    const subBudget = installRecallLiveBudget(root, fetch, { reservedCeilingCny: ledger.reservedCny + 0.01 });
    await expect(subBudget('https://api.z.ai/api/paas/v4/chat/completions', { method: 'POST',
      body: JSON.stringify({ model: 'glm-5.2', max_tokens: 4096 }) })).rejects.toThrow('budget exhausted');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).requests).toHaveLength(2);
    fs.writeFileSync(file, JSON.stringify({ ...ledger, reservedCny: 19.99 }));
    await expect(call()).rejects.toThrow('budget exhausted');
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('preserves the original ledger and permits only one explicitly extended request', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-live-extension-'));
  const fetch = vi.fn(async () => new Response('ok'));
  const file = path.join(root, 'live-cost-reservations.json');
  const requests = Array.from({ length: 38 }, () => ({ reservedCny: 0.5 }));
  const authorization = { fromCny: 20, toCny: 22, startingRequestCount: 38, maxNewRequests: 1 };
  fs.writeFileSync(file, JSON.stringify({ limitCny: 22, reservedCny: 19.971882, requests, authorizations: [authorization] }));
  try {
    const body = JSON.stringify({ model: 'glm-5.2', messages: [{ role: 'user', content: '原语料复核' }], max_tokens: 8192 });
    const call = (guarded) => guarded('https://api.z.ai/api/paas/v4/chat/completions', { method: 'POST', body });
    await expect(call(installRecallLiveBudget(root, fetch))).rejects.toThrow('ledger invalid');
    const guarded = installRecallLiveBudget(root, fetch, { limitCny: 22, maxRequests: 39, maxInputBytes: 65_536 });
    await call(guarded);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(after.requests.slice(0, 38)).toEqual(requests);
    expect(after.authorizations).toEqual([authorization]);
    expect(after.reservedCny).toBeGreaterThan(19.971882);
    expect(after.reservedCny).toBeLessThan(22);
    await expect(call(guarded)).rejects.toThrow('request-count budget exhausted');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).requests).toHaveLength(39);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('uses Coding Plan without a cash cap and refuses the separately billed general endpoint', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-live-subscription-'));
  const fetch = vi.fn(async () => new Response('ok'));
  const file = path.join(root, 'live-cost-reservations.json');
  const before = { limitCny: 22, reservedCny: 21.154032, requests: Array.from({ length: 39 }, () => ({})) };
  fs.writeFileSync(file, JSON.stringify(before));
  try {
    const guarded = installRecallLiveBudget(root, fetch, { billingMode: 'coding-plan' });
    const init = { method: 'POST', body: JSON.stringify({ model: 'glm-5.2', max_tokens: 32768 }) };
    await guarded('https://api.z.ai/api/coding/paas/v4/chat/completions', init);
    await expect(guarded('https://api.z.ai/api/paas/v4/chat/completions', init)).rejects.toThrow('subscription endpoint');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('enforces explicitly bounded subscription requests across proxy instances before dispatch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-live-subscription-bounded-'));
  const fetch = vi.fn(async () => new Response('ok'));
  const limits = { billingMode: 'coding-plan', maxRequests: 1, maxInputBytes: 200 };
  const url = 'https://api.z.ai/api/coding/paas/v4/chat/completions';
  const request = (content: string) => ({ method: 'POST', body: JSON.stringify({ model: 'glm-5.2', messages: [{ role: 'user', content }] }) });
  try {
    const guarded = installRecallLiveBudget(root, fetch, limits);
    await expect(guarded(url, request('x'.repeat(201)))).rejects.toThrow('input byte ceiling');
    expect(fetch).toHaveBeenCalledTimes(0);
    await guarded(url, request('synthetic'));
    await expect(installRecallLiveBudget(root, fetch, limits)(url, request('retry'))).rejects.toThrow('request-count budget exhausted');
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('separates DeepSeek from GLM, reserves peak costs and shares a six-request limit across proxies', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-flash-budget-'));
  const send = vi.fn(async () => new Response('ok'));
  const endpoint = 'https://api.deepseek.com/chat/completions';
  const options = { billingMode: 'deepseek-flash' };
  const post = (patch = {}) => ({
    method: 'POST', body: JSON.stringify({ model: 'deepseek-flash', max_tokens: 8192, messages: [], ...patch }),
  });
  try {
    const run = installRecallLiveBudget(root, send, options);
    await expect(run('https://example.org/chat/completions', post())).rejects.toThrow('official');
    await expect(run(endpoint, post({ model: 'deepseek-v4-pro' }))).rejects.toThrow('route changed');
    await expect(run(endpoint, { method: 'GET' })).rejects.toThrow('requires POST');
    await expect(run(endpoint, post({ max_completion_tokens: 1, max_tokens: 20000 }))).rejects.toThrow('ambiguous');
    await expect(run(endpoint, post({ n: 2 }))).rejects.toThrow('route changed');
    await expect(run(endpoint, post({ max_tokens: 16384 }))).rejects.toThrow('output ceiling');
    expect(() => installRecallLiveBudget(root, send, { ...options, maxRequests: 7 })).toThrow('request-count');
    expect(() => installRecallLiveBudget(root, send, { ...options, limitCny: 20 })).toThrow('cash ceiling');
    await expect(run(endpoint, post({ messages: ['a'.repeat(2_500_000)] }))).rejects.toThrow('cash budget exhausted');
    expect(send).not.toHaveBeenCalled();
    for (let i = 0; i < 6; i++) await installRecallLiveBudget(root, send, options)(endpoint, post());
    await expect(run(endpoint, post())).rejects.toThrow('request-count budget exhausted');
    expect(send).toHaveBeenCalledTimes(6);
    const ledger = JSON.parse(fs.readFileSync(path.join(root, 'live-cost-reservations.json'), 'utf8'));
    expect(ledger.requests.map(row => row.sequence)).toEqual([1, 2, 3, 4, 5, 6]);
    fs.writeFileSync(path.join(root, 'live-cost-reservations.json'), JSON.stringify({ ...ledger, requests: ledger.requests.slice(0, 5) }));
    await expect(run(endpoint, post())).rejects.toThrow('ledger invalid');
    expect(send).toHaveBeenCalledTimes(6);
    expect(ledger.limitCny).toBe(5);
    expect(ledger.reservedCny).toBeCloseTo(6 * ((Buffer.byteLength(post().body) + 4096) * 2 + 8192 * 8) / 1e6);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
