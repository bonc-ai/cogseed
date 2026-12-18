import { beforeEach, describe, expect, it } from 'vitest';
import { invokeHandlers } from '../../../src/main/ipc/personal-context';
import { resetPersonalContextApplicationModeForTest } from '../../../src/main/features/personal_context/application/service';
import { resetPersonalContextApplicationServiceForTest } from '../../../src/main/features/personal_context/application';

const ctx = { userId: 'ipc-user-1' };

async function call(channel: string, payload: Record<string, unknown> = {}): Promise<unknown> {
  const handler = invokeHandlers[channel];
  if (!handler) throw new Error(`missing handler ${channel}`);
  return handler(payload, ctx);
}

beforeEach(() => {
  resetPersonalContextApplicationModeForTest();
  resetPersonalContextApplicationServiceForTest();
});

describe('personal context center IPC', () => {
  it('switches into an isolated demo dashboard without provider configuration', async () => {
    const result = await call('personal_context.mode.set', { mode: 'demo' }) as { dashboard: { mode: string; resources: { discovered: number } } };
    expect(result.dashboard.mode).toBe('demo');
    expect(result.dashboard.resources.discovered).toBeGreaterThan(0);
    const discovered = await call('personal_context.resources.discover') as { resources: unknown[] };
    expect(discovered.resources.length).toBeGreaterThan(0);
  });

  it('rejects invalid modes, candidate ids, schedules, and resource arrays', async () => {
    await expect(call('personal_context.mode.set', { mode: 'fake' })).rejects.toThrow('invalid personal context mode');
    await expect(call('personal_context.review.approve', { candidateId: '../bad' })).rejects.toThrow('invalid candidate id');
    await expect(call('personal_context.briefing.schedule', { hour: 24, minute: 0 })).rejects.toThrow('hour');
    await expect(call('personal_context.resources.select', { resources: 'bad' })).rejects.toThrow('resources must be an array');
  });

  it('exposes the briefing unschedule channel with a stable result shape', async () => {
    const result = await call('personal_context.briefing.unschedule') as { dashboard: { mode: string }; removed: boolean };
    expect(result.dashboard.mode).toBe('real');
    expect(typeof result.removed).toBe('boolean');
  });

  it('returns a setup guide with the fixed redirect uri even without credentials', async () => {
    const result = await call('personal_context.setup_guide') as { guide: { credentialReady: boolean; redirectUri: string; appId?: string; redirectConfigured: boolean } };
    expect(typeof result.guide.credentialReady).toBe('boolean');
    expect(result.guide.redirectUri).toBe('http://127.0.0.1:36415/oauth/feishu/callback');
    expect(typeof result.guide.redirectConfigured).toBe('boolean');
  });

  it('confirms the redirect-url setup flag and makes the guide report it', async () => {
    const before = await call('personal_context.setup_guide') as { guide: { redirectConfigured: boolean } };
    await call('personal_context.setup_guide.confirm');
    const after = await call('personal_context.setup_guide') as { guide: { redirectConfigured: boolean } };
    expect(after.guide.redirectConfigured).toBe(true);
    expect(before.guide.redirectConfigured).toBe(false);
  });

  it('rejects renderer-crafted resources that omit required storage fields', async () => {
    await expect(call('personal_context.resources.select', { resources: [{ resourceId: 'feishu:t:calendar:c', resourceType: 'calendar', title: 'x' }] }))
      .rejects.toThrow('observedAt');
  });
});

it('reads the original review summary and source references only for the owning account', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { candidatesMdPath, serializeCandidatesMarkdown } = await import('../../../src/main/features/personal_ontology_candidates');
  const file = candidatesMdPath(ctx.userId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serializeCandidatesMarkdown([{
    candidate_id: 'candidate-1', kind: 'instance', confidence: 'medium',
    memory_scope: 'user', memory_text: '私有原文', summary: '产品评审',
    source_memory_refs: ['我的日历'],
  }]));
  const snapshot = fs.readFileSync(file);
  const read = () => call('personal_context.review.list') as Promise<{ items: unknown[] }>;
  const result = await read();
  expect(result.items).toEqual([{
    candidateId: 'candidate-1', summary: '产品评审', sourceRefs: ['我的日历'],
    kind: 'instance', confidence: 'medium',
  }]);
  const other = await invokeHandlers['personal_context.review.list']({}, { userId: 'ipc-review-other' });
  expect(other).toMatchObject({ items: [] });
  for (const action of ['approve', 'reject']) {
    await expect(call(`personal_context.review.${action}`, { candidateId: 'candidate-1' })).rejects.toThrow(/retired/);
  }
  expect(fs.readFileSync(file)).toEqual(snapshot);
});
