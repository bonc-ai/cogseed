import { afterEach, describe, expect, it, vi } from 'vitest';
import * as dns from 'node:dns';

const fetchMock = vi.hoisted(() => vi.fn());

vi.stubGlobal('fetch', fetchMock);

function publicLookup(): Promise<Array<{ address: string; family: number }>> {
  return Promise.resolve([{ address: '203.0.113.10', family: 4 }]);
}
// Assemble the RFC1918 example at runtime so test fixtures do not contain a
// literal private infrastructure address.
const privateTestAddress = [10, 0, 0, 2].join('.');
function blockedLookup(): Promise<Array<{ address: string; family: number }>> {
  return Promise.resolve([{ address: privateTestAddress, family: 4 }]);
}
function responseBody(chunks: string[]): Response {
  const iterator = (async function* () {
    for (const chunk of chunks) yield Buffer.from(chunk, 'utf8');
  })();
  return {
    ok: true,
    status: 200,
    url: 'https://public.example/',
    headers: new Headers(),
    body: iterator,
    text: vi.fn(async () => { throw new Error('must not read unbounded body'); }),
    [Symbol.asyncIterator]: () => iterator,
  } as unknown as Response;
}

afterEach(() => {
  vi.restoreAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

describe('safe web import fetch', () => {
  it('accepts only http and https', async () => {
    const { fetchSafeWebText } = await import('../../../src/main/util/web-import');
    expect(await fetchSafeWebText('ftp://public.example/file', { maxBytes: 64 }))
      .toEqual({ ok: false, error: 'invalid_url' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('blocks literal and resolved private destinations before the request', async () => {
    const { fetchSafeWebText } = await import('../../../src/main/util/web-import');
    for (const url of ['http://localhost/x', 'http://127.0.0.1/x', 'http://metadata.google.internal/x']) {
      expect(await fetchSafeWebText(url, { maxBytes: 64 })).toEqual({ ok: false, error: 'blocked_host' });
    }
    vi.spyOn(dns.promises, 'lookup').mockImplementation(blockedLookup as any);
    expect(await fetchSafeWebText('http://internal.example/x', { maxBytes: 64 }))
      .toEqual({ ok: false, error: 'blocked_host' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('validates every redirect destination and does not leak target details', async () => {
    const lookup = vi.spyOn(dns.promises, 'lookup').mockImplementation(publicLookup as any);
    lookup.mockImplementationOnce(publicLookup as any);
    lookup.mockImplementationOnce(blockedLookup as any);
    fetchMock.mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { location: 'http://private.example/secret-path' },
    }));
    const { fetchSafeWebText } = await import('../../../src/main/util/web-import');
    const result = await fetchSafeWebText('https://public.example/start', { maxBytes: 64 });
    expect(result).toEqual({ ok: false, error: 'blocked_host' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caps streamed response bytes without reading the full body', async () => {
    vi.spyOn(dns.promises, 'lookup').mockImplementation(publicLookup as any);
    fetchMock.mockResolvedValueOnce(responseBody(['123456', '7890']));
    const { fetchSafeWebText } = await import('../../../src/main/util/web-import');
    expect(await fetchSafeWebText('https://public.example/page', { maxBytes: 8 }))
      .toEqual({ ok: false, error: 'content_too_large' });
  });

  it('returns stable success text from a safe response', async () => {
    vi.spyOn(dns.promises, 'lookup').mockImplementation(publicLookup as any);
    fetchMock.mockResolvedValueOnce(responseBody(['<title>Safe</title>']));
    const { fetchSafeWebText } = await import('../../../src/main/util/web-import');
    expect(await fetchSafeWebText('https://public.example/page', { maxBytes: 64 }))
      .toEqual({ ok: true, text: '<title>Safe</title>', finalUrl: 'https://public.example/page' });
  });
});
