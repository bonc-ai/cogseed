/** Test-only, pre-request cash reservation. No credentials or payloads logged.
 * Official GLM-5.2 rates: https://docs.z.ai/guides/overview/pricing
 * USD 1.4 input / 4.4 output per million tokens, checked 2026-10-15.
 * Ten CNY/USD is a conservative accounting ceiling, not an exchange quote. */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function installRecallLiveBudget(root, fetchImpl = globalThis.fetch, limits = {}) {
  const realRoot = fs.realpathSync(root);
  const tempRoot = fs.realpathSync(os.tmpdir());
  if (!realRoot.startsWith(tempRoot + path.sep)) throw new Error('live budget requires a disposable fixture root');
  const file = path.join(realRoot, 'live-cost-reservations.json');
  const lock = file + '.lock';
  const codingPlan = limits.billingMode === 'coding-plan';
  const deepseek = limits.billingMode === 'deepseek-flash';
  if (limits.billingMode !== undefined && !['pay-as-you-go', 'coding-plan', 'deepseek-flash'].includes(limits.billingMode))
    throw new Error('unknown live billing mode');
  // Each opt-in route has its own approved ceiling. Never top up a ledger.
  const limitCny = limits.limitCny ?? (deepseek ? 5 : 20);
  if (!(deepseek ? [5] : [20, 22]).includes(limitCny)) throw new Error('unreviewed live cumulative cash ceiling');
  const maxRequests = limits.maxRequests ?? (deepseek ? 6 : undefined);
  if (deepseek && maxRequests > 6) throw new Error('DeepSeek request-count ceiling exceeded');
  if (maxRequests !== undefined && (!Number.isSafeInteger(maxRequests) || maxRequests < 1))
    throw new Error('invalid live request-count ceiling');
  const reservedCeilingCny = limits.reservedCeilingCny ?? limitCny;
  if (!Number.isFinite(reservedCeilingCny) || reservedCeilingCny <= 0 || reservedCeilingCny > limitCny)
    throw new Error('invalid live reserved cash ceiling');
  return async function budgetedFetch(input, init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    if (deepseek && method !== 'POST') throw new Error('DeepSeek validation requires POST');
    if (method !== 'POST') return fetchImpl(input, init);
    if (deepseek && (url.origin !== 'https://api.deepseek.com'
      || !['/chat/completions', '/v1/chat/completions', '/anthropic/v1/messages'].includes(url.pathname))) {
      throw new Error('DeepSeek validation requires the official model endpoint');
    }
    let raw = init?.body;
    if (raw === undefined && typeof input?.clone === 'function') raw = await input.clone().text();
    let payload;
    try { payload = JSON.parse(String(raw || '')); } catch {
      if (/completions|messages/.test(url.pathname)) throw new Error('cannot price live model request');
      return fetchImpl(input, init);
    }
    if (!payload.model && !/completions|messages/.test(url.pathname)) return fetchImpl(input, init);
    if (codingPlan) {
      // Subscription calls have no simulated per-token cash reservation. Never
      // silently send this opt-in mode to the independently billed general API.
      const endpoint = url.origin + url.pathname;
      const allowed = new Set([
        'https://api.z.ai/api/coding/paas/v4/chat/completions',
        'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions',
      ]);
      if (!allowed.has(endpoint))
        throw new Error('Coding Plan validation requires a verified subscription endpoint');
      // Explicit scenario limits also cover retries and separate proxy
      // processes. Keep subscription counts separate from the historical cash
      // ledger: subscription quota is not a per-token cash estimate.
      if (maxRequests !== undefined || limits.maxInputBytes !== undefined) {
        const inputBytes = Buffer.byteLength(String(raw));
        if (limits.maxInputBytes !== undefined && inputBytes > limits.maxInputBytes)
          throw new Error('live request exceeds its declared input byte ceiling');
        const subscriptionFile = path.join(realRoot, 'live-subscription-limits.json');
        const subscriptionLock = subscriptionFile + '.lock';
        const descriptor = fs.openSync(subscriptionLock, 'wx');
        try {
          const usage = fs.existsSync(subscriptionFile)
            ? JSON.parse(fs.readFileSync(subscriptionFile, 'utf8')) : { billingMode: 'coding-plan', requests: [] };
          if (usage.billingMode !== 'coding-plan' || !Array.isArray(usage.requests)) throw new Error('live subscription ledger invalid');
          if (maxRequests !== undefined && usage.requests.length >= maxRequests)
            throw new Error('live request-count budget exhausted before dispatch');
          usage.requests.push({ inputBytes });
          fs.writeFileSync(subscriptionFile + '.pending', JSON.stringify(usage, null, 2));
          fs.renameSync(subscriptionFile + '.pending', subscriptionFile);
        } finally { fs.closeSync(descriptor); fs.unlinkSync(subscriptionLock); }
      }
      return fetchImpl(input, init);
    }
    if (deepseek ? payload.model !== 'deepseek-flash' || (payload.n ?? 1) !== 1
      : url.hostname !== 'api.z.ai' || payload.model !== 'glm-5.2') throw new Error('live acceptance model route changed; pricing must be reviewed');
    if (deepseek && payload.max_completion_tokens !== undefined && payload.max_tokens !== undefined)
      throw new Error('ambiguous live output ceiling');
    const outputTokens = payload.max_completion_tokens ?? payload.max_tokens;
    if (!Number.isSafeInteger(outputTokens) || outputTokens < 1 || outputTokens > 8192) throw new Error('live request lacks its 8192-token output ceiling');
    const inputBytes = Buffer.byteLength(String(raw));
    if (limits.maxInputBytes !== undefined && inputBytes > limits.maxInputBytes)
      throw new Error('live request exceeds its declared input byte ceiling');
    // Byte count bounds text token count; ignore cache discounts and reserve
    // the full output, including retries that might already have been billed.
    // https://api-docs.deepseek.com/zh-cn/quick_start/pricing (2026-12-17).
    // Peak uncached CNY/million, with an additional allowance for chat framing.
    const reservedCny = deepseek
      ? ((inputBytes + 4096) * 2 + outputTokens * 8) / 1_000_000
      : (inputBytes * 1.4 + outputTokens * 4.4) / 1_000_000 * 10;
    const fd = fs.openSync(lock, 'wx');
    try {
      const ledger = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { limitCny, reservedCny: 0, requests: [] };
      if (ledger.limitCny !== limitCny || !Number.isFinite(ledger.reservedCny) || ledger.reservedCny < 0 || !Array.isArray(ledger.requests)) throw new Error('live budget ledger invalid');
      if (deepseek && (ledger.requests.some((row, index) => row.sequence !== index + 1
          || !Number.isFinite(row.reservedCny) || row.reservedCny <= 0)
        || ledger.requests.reduce((sum, row) => sum + row.reservedCny, 0) !== ledger.reservedCny))
        throw new Error('live budget ledger invalid');
      if (maxRequests !== undefined && ledger.requests.length >= maxRequests) throw new Error('live request-count budget exhausted before dispatch');
      if (ledger.reservedCny + reservedCny > reservedCeilingCny) throw new Error('live acceptance cash budget exhausted before dispatch');
      ledger.reservedCny += reservedCny;
      ledger.requests.push({ ...(deepseek ? { sequence: ledger.requests.length + 1 } : {}), inputBytes, outputTokens, reservedCny });
      const staging = file + '.pending';
      fs.writeFileSync(staging, JSON.stringify(ledger, null, 2));
      fs.renameSync(staging, file);
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
    return fetchImpl(input, deepseek ? { ...init, redirect: 'error' } : init);
  };
}
module.exports = { installRecallLiveBudget };
