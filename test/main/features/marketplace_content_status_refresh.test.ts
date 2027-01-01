import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const postJsonMock = vi.hoisted(() => vi.fn());
const warnings = vi.hoisted(() => vi.fn());
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ warn: warnings, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../../src/main/features/marketplace', () => ({
  currentAppVersion: () => '1.4.0-test',
  postJson: postJsonMock,
}));

let root = '';
let previousRoot: string | undefined;
let refreshMarketplaceContentStatus: typeof import('../../../src/main/features/marketplace/content-status-refresh').refreshMarketplaceContentStatus;
let resetContentStatusRefreshCacheForTests: typeof import('../../../src/main/features/marketplace/content-status-refresh')._resetContentStatusRefreshCacheForTests;
let readInstalls: typeof import('../../../src/main/features/marketplace_installs').readInstalls;

function writeManifest(data: Record<string, unknown>): void {
  const dir = path.join(root, 'u1', 'cloud', 'marketplace');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'installs.json'), JSON.stringify(data, null, 2));
}

function writeMarker(kind: 'agents' | 'skills', id: string, status: string): string {
  const dir = path.join(root, 'u1', 'local', 'marketplace', kind, id);
  fs.mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, '_install.json');
  fs.writeFileSync(marker, JSON.stringify({ version: '1.0.0', status }, null, 2));
  return marker;
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-content-status-refresh-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  ({
    refreshMarketplaceContentStatus,
    _resetContentStatusRefreshCacheForTests: resetContentStatusRefreshCacheForTests,
  } = await import('../../../src/main/features/marketplace/content-status-refresh'));
  ({ readInstalls } = await import('../../../src/main/features/marketplace_installs'));
  postJsonMock.mockReset();
  warnings.mockClear();
  resetContentStatusRefreshCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('narrow marketplace content status refresh', () => {
  it('backs off across ids and kinds, preserves local facts and resets on a successful response', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    writeManifest({
      version: 1,
      agents: [{ id: 'a', version: '1.0.0', status: 'disabled', installed_at: 1, published_at: 1, agent_json_url: 'https://example/a' }],
      skills: [{ id: 's', version: '1.0.0', status: 'published', installed_at: 1, published_at: 1, bundle_url: 'https://example/s' }],
    });
    postJsonMock.mockRejectedValueOnce(new Error('fetch failed', { cause: { code: 'ECONNREFUSED' } }))
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'ENETUNREACH' })).mockRejectedValue(new Error('marketplace:/marketplace/agents/list timed out after 4s'));
    const refresh = () => refreshMarketplaceContentStatus('u1', 'agent', 'a', { force: true });
    for (const [i, delay] of [30_000, 60_000, 120_000, 120_000].entries()) {
      expect(await refresh()).toMatchObject({ installed: true, disabled: true, checked: false });
      expect(warnings).toHaveBeenLastCalledWith(expect.stringContaining('narrow Hub'),
        expect.objectContaining({ backoffMs: delay, suppressed: i ? 1 : 0 }));
      vi.setSystemTime(Date.now() + delay - 1);
      expect(await refreshMarketplaceContentStatus('u1', 'skill', 's')).toMatchObject({ status: 'published', checked: false });
      expect(await refreshMarketplaceContentStatus('u1', 'agent', 'custom')).toMatchObject({ installed: false });
      expect(postJsonMock).toHaveBeenCalledTimes(i + 1);
      expect(warnings).toHaveBeenCalledTimes(i + 1);
      vi.setSystemTime(Date.now() + 1);
    }
    postJsonMock.mockResolvedValueOnce({ list: [] });
    expect((await refreshMarketplaceContentStatus('u1', 'skill', 's')).checked).toBe(true);
    await refresh();
    expect(warnings).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ backoffMs: 30_000, suppressed: 0 }));
    resetContentStatusRefreshCacheForTests();
    postJsonMock.mockResolvedValueOnce({ list: [] });
    expect((await refresh()).checked).toBe(true);
  });

  it('coalesces concurrent offline warnings but does not back off on application errors', async () => {
    writeManifest({ version: 1, agents: ['a', 'b', 'c'].map(id => ({
      id, version: '1', status: 'published', installed_at: 1, published_at: 1, agent_json_url: 'https://example/a',
    })), skills: [] });
    postJsonMock.mockRejectedValueOnce(new Error('bad response')).mockRejectedValue(Object.assign(new Error('offline'), { code: 'EHOSTUNREACH' }));
    await refreshMarketplaceContentStatus('u1', 'agent', 'a');
    await Promise.all(['b', 'c'].map(id => refreshMarketplaceContentStatus('u1', 'agent', id)));
    expect(postJsonMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(warnings).toHaveBeenCalledTimes(2);
  });

  it.each([
    new SyntaxError('Unexpected token in "timeout"'),
    Object.assign(new Error('timeout'), { status: 401, cause: { code: 'ETIMEDOUT' } }),
    Object.assign(new Error('timed out'), { httpStatus: 500 }),
    Object.assign(new Error('timeout'), { marketplaceCode: 503 }),
    new Error('timeout in response body'),
  ])('cools down only the failing key for %s', async error => {
    vi.useFakeTimers({ toFake: ['Date'] });
    writeManifest({ version: 1, agents: ['a', 'b'].map(id => ({
      id, version: '1', status: 'published', installed_at: 1, published_at: 1, agent_json_url: 'https://example/a',
    })), skills: [] });
    postJsonMock.mockRejectedValueOnce(error).mockResolvedValue({ list: [] });
    const refresh = (id: string) => refreshMarketplaceContentStatus('u1', 'agent', id);
    expect((await refresh('a')).checked).toBe(false);
    expect((await refresh('a')).checked).toBe(false);
    expect((await refresh('b')).checked).toBe(true);
    expect(postJsonMock).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 15_000);
    expect((await refresh('a')).checked).toBe(true);
    expect(warnings).toHaveBeenCalledTimes(1);
  });

  it.each([{ name: 'AbortError' }, ...[
    'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT',
  ].map(code => ({ cause: { code } }))])(
    'shares backoff for transport failure %j', async error => {
      writeManifest({ version: 1, agents: ['a', 'b'].map(id => ({
        id, version: '1', installed_at: 1, published_at: 1, agent_json_url: 'https://example/a',
      })), skills: [] });
      postJsonMock.mockRejectedValue(error);
      for (const id of ['a', 'b']) await refreshMarketplaceContentStatus('u1', 'agent', id);
      expect(postJsonMock).toHaveBeenCalledTimes(1);
    });

  it('writes a newly disabled Agent status and coalesces repeated execution checks', async () => {
    const marker = writeMarker('agents', 'agent-one', 'published');
    writeManifest({
      version: 1,
      agents: [{ id: 'agent-one', version: '1.0.0', published_at: 1, agent_json_url: 'https://example/agent.json', installed_at: 1, status: 'published' }],
      skills: [],
    });
    postJsonMock.mockResolvedValue({ list: [{ content_id: 'agent-one', status: 'disabled' }] });

    await expect(refreshMarketplaceContentStatus('u1', 'agent', 'agent-one')).resolves.toMatchObject({
      checked: true, installed: true, status: 'disabled', disabled: true,
    });
    await refreshMarketplaceContentStatus('u1', 'agent', 'agent-one');

    expect(postJsonMock).toHaveBeenCalledTimes(1);
    expect(postJsonMock).toHaveBeenCalledWith(
      '/marketplace/agents/list',
      { app_version: '1.4.0-test', page: 1, size: 100, ids: ['agent-one'] },
      { timeoutMs: 4_000, retries: 0 },
    );
    expect(JSON.parse(fs.readFileSync(marker, 'utf8')).status).toBe('disabled');
    expect((await readInstalls('u1')).agents[0].status).toBe('disabled');
  });

  it('restores an installed Skill without changing bytes and skips custom ids', async () => {
    const marker = writeMarker('skills', 'skill-one', 'disabled');
    writeManifest({
      version: 1,
      agents: [],
      skills: [{ id: 'skill-one', version: '1.0.0', published_at: 1, bundle_url: 'https://example/skill.zip', installed_at: 1, status: 'disabled' }],
    });
    postJsonMock.mockResolvedValue({ list: [{ content_id: 'skill-one', status: 'published' }] });

    await expect(refreshMarketplaceContentStatus('u1', 'skill', 'skill-one', { force: true })).resolves.toMatchObject({
      status: 'published', disabled: false,
    });
    await expect(refreshMarketplaceContentStatus('u1', 'agent', 'custom-agent')).resolves.toMatchObject({
      checked: false, installed: false,
    });

    expect(postJsonMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(marker, 'utf8')).status).toBe('published');
    expect((await readInstalls('u1')).skills[0].status).toBe('published');
  });
});
