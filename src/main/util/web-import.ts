import * as dns from 'node:dns';
import * as net from 'node:net';

export type SafeWebFetchResult =
  | { ok: true; text: string; finalUrl: string }
  | { ok: false; error: 'invalid_url' | 'blocked_host' | 'fetch_failed' | 'content_too_large' };

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 512 * 1024;

function normalizedHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function isPrivateIPv4(address: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return true;
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19))
    || (a >= 224);
}

function isPrivateIPv6(raw: string): boolean {
  const address = raw.toLowerCase().split('%')[0];
  if (address === '::' || address === '::1') return true;
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(address);
  if (mapped) return isPrivateIPv4(mapped[1]);
  if (address.startsWith('fc') || address.startsWith('fd')) return true;
  if (address.startsWith('fe8') || address.startsWith('fe9') || address.startsWith('fea') || address.startsWith('feb')) return true;
  if (address.startsWith('ff')) return true;
  if (address.startsWith('::ffff:0:')) return true;
  return address.startsWith('64:ff9b::') || address.startsWith('2002:');
}

function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return isPrivateIPv4(address);
  if (family === 6) return isPrivateIPv6(address);
  return true;
}

function isBlockedLiteralHost(host: string): boolean {
  if (!host || host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home')) {
    return true;
  }
  if (/^169\.254\.169\.254$/.test(host) || host === 'metadata.google.internal') return true;
  return net.isIP(host) !== 0 && isPrivateAddress(host);
}

function safeUrl(raw: string | URL): { url?: URL; error?: 'invalid_url' | 'blocked_host' } {
  try {
    const url = raw instanceof URL ? raw : new URL(String(raw));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 'invalid_url' };
    if (url.username || url.password) return { error: 'invalid_url' };
    if (isBlockedLiteralHost(normalizedHost(url.hostname))) return { error: 'blocked_host' };
    return { url };
  } catch {
    return { error: 'invalid_url' };
  }
}

async function resolvePublicHosts(url: URL): Promise<boolean> {
  const host = normalizedHost(url.hostname);
  if (net.isIP(host)) return !isPrivateAddress(host);
  try {
    const records = await dns.promises.lookup(host, { all: true, verbatim: true });
    return records.length > 0 && records.every((record) => !isPrivateAddress(record.address));
  } catch {
    return false;
  }
}

function cancelResponseBody(response: Response): void {
  const cancel = (response.body as unknown as { cancel?: () => unknown } | null)?.cancel;
  if (typeof cancel !== 'function') return;
  void Promise.resolve(cancel.call(response.body)).catch(() => {});
}

async function validateUrl(url: URL): Promise<boolean> {
  return await resolvePublicHosts(url);
}

/** Fetch untrusted page text while rejecting private network destinations on
 * every redirect hop and bounding how much response body enters the heap. */
export async function fetchSafeWebText(
  rawUrl: string,
  options: { maxBytes?: number } = {},
): Promise<SafeWebFetchResult> {
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES));
  const first = safeUrl(rawUrl);
  if (!first.url) return { ok: false, error: first.error };
  let current = first.url;
  if (!(await resolvePublicHosts(current))) return { ok: false, error: 'blocked_host' };

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let response: Response;
    try {
      response = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
        },
      });
    } catch {
      return { ok: false, error: 'fetch_failed' };
    }

    const location = response.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      cancelResponseBody(response);
      const next = safeUrl(new URL(location, current).href);
      if (!next.url) return { ok: false, error: next.error };
      if (!(await resolvePublicHosts(next.url))) return { ok: false, error: 'blocked_host' };
      current = next.url;
      continue;
    }

    if (!response.ok) return { ok: false, error: 'fetch_failed' };
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      cancelResponseBody(response);
      return { ok: false, error: 'content_too_large' };
    }

    const chunks: Buffer[] = [];
    let received = 0;
    try {
      const body = response.body as AsyncIterable<Uint8Array> | null;
      if (!body) return { ok: false, error: 'fetch_failed' };
      for await (const chunk of body) {
        const bytes = Buffer.from(chunk);
        received += bytes.length;
        if (received > maxBytes) {
          cancelResponseBody(response);
          return { ok: false, error: 'content_too_large' };
        }
        chunks.push(bytes);
      }
    } catch {
      return { ok: false, error: 'fetch_failed' };
    }
    return { ok: true, text: Buffer.concat(chunks).toString('utf8'), finalUrl: current.href };
  }

  return { ok: false, error: 'fetch_failed' };
}
