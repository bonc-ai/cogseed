import { describe, expect, it } from 'vitest';
import type { RuntimeEventEnvelope, RuntimeRunRequest } from '../../../../src/main/features/cogseed_runtime/protocol';

function runtimeRequest(): RuntimeRunRequest {
  return {
    protocol_version: 1,
    type: 'run',
    request_id: 'req-a',
    runtime_session_id: 'mruntime-a',
    user_id: 'builder-user',
    task: 'Create the requested report.',
    context: [{ type: 'text', content: 'Use the attached requirements.' }],
    attachments: [],
    read_only_roots: ['/tmp/project'],
    working_dir: '/tmp/project',
    model_profile: 'balanced',
  };
}

const toolCall: RuntimeEventEnvelope = {
  type: 'event', request_id: 'req-a', runtime_session_id: 'mruntime-a', status: 'running',
  metadata: { kernel_event: 'tool_call', id: 'call-a', name: 'read_file', arguments: { path: '/tmp/project/spec.md' } },
};
const toolResult: RuntimeEventEnvelope = {
  type: 'event', request_id: 'req-a', runtime_session_id: 'mruntime-a', status: 'running', text: 'requirements',
  metadata: { kernel_event: 'tool_result', id: 'call-a', name: 'read_file', isError: false },
};
const completed: RuntimeEventEnvelope = {
  type: 'result', request_id: 'req-a', runtime_session_id: 'mruntime-a', status: 'completed', text: 'Report created.',
};

describe('KSTAR episode builders', () => {
  it('normalizes Runtime request/events into bounded K/S/T/A/R evidence', async () => {
    const { buildRuntimeKstarEpisode } = await import('../../../../src/main/features/kstar/episode-builder');
    const episode = buildRuntimeKstarEpisode({
      userId: 'builder-user',
      runId: 'run-a',
      request: runtimeRequest(),
      events: [toolCall, toolResult, completed],
      createdAt: '2026-08-05T00:00:00.000Z',
    });

    expect(episode).toMatchObject({
      id: 'kse-run-a',
      ownerId: 'builder-user',
      sessionId: 'mruntime-a',
      taskRunId: 'run-a',
      requestId: 'req-a',
      runtimeSessionId: 'mruntime-a',
      t: { userGoal: 'Create the requested report.' },
      r: { status: 'completed', finalText: 'Report created.' },
    });
    expect(episode.a.toolCalls).toEqual([
      expect.objectContaining({ name: 'read_file', id: 'call-a', status: 'ok', argumentsSummary: 'path' }),
    ]);
    expect(episode.evidenceRefs).toContainEqual(expect.objectContaining({ kind: 'execution', id: 'run-a' }));
    expect(episode.evidenceRefs).toContainEqual(expect.objectContaining({ kind: 'context' }));
  });

  it('records failed and cancelled Runtime outcomes without treating error text as a success', async () => {
    const { buildRuntimeKstarEpisode } = await import('../../../../src/main/features/kstar/episode-builder');
    const failed = buildRuntimeKstarEpisode({
      userId: 'builder-user', runId: 'run-failed', request: runtimeRequest(),
      events: [{ ...toolCall, metadata: { ...toolCall.metadata, name: 'write_file' } }, {
        type: 'error', request_id: 'req-a', runtime_session_id: 'mruntime-a', status: 'failed',
        error: 'permission denied', metadata: { code: 'runtime_tool_error' },
      }],
      createdAt: '2026-08-05T00:00:00.000Z',
    });
    const cancelled = buildRuntimeKstarEpisode({
      userId: 'builder-user', runId: 'run-cancelled', request: runtimeRequest(),
      events: [{ type: 'error', request_id: 'req-a', runtime_session_id: 'mruntime-a', status: 'cancelled', error: 'cancelled' }],
      createdAt: '2026-08-05T00:00:00.000Z',
    });

    expect(failed.r).toMatchObject({ status: 'failed', failureCode: 'runtime_tool_error' });
    expect(cancelled.r).toMatchObject({ status: 'cancelled', failureKind: 'cancelled' });
  });

  it('preserves timeout as a distinct terminal outcome', async () => {
    const { buildRuntimeKstarEpisode } = await import('../../../../src/main/features/kstar/episode-builder');
    const episode = buildRuntimeKstarEpisode({
      userId: 'builder-user', runId: 'run-timeout', request: runtimeRequest(),
      events: [{
        type: 'error', request_id: 'req-a', runtime_session_id: 'mruntime-a', status: 'failed',
        error: 'idle timeout', metadata: { failure_kind: 'timeout', code: 'runtime_timeout' },
      }],
      createdAt: '2026-08-05T00:00:00.000Z',
    });

    expect(episode.r).toMatchObject({ status: 'timed_out', failureKind: 'timeout', failureCode: 'runtime_timeout' });
  });

  it('records execution measurements on Runtime episodes', async () => {
    const { buildRuntimeKstarEpisode } = await import('../../../../src/main/features/kstar/episode-builder');
    const episode = buildRuntimeKstarEpisode({
      userId: 'builder-user', runId: 'run-metrics', request: runtimeRequest(),
      events: [
        { ...toolCall, metadata: { ...toolCall.metadata, started_at_ms: 1000, network_access: true } },
        { ...toolResult, metadata: { ...toolResult.metadata, finished_at_ms: 4500, network_access: true } },
        { ...completed, metadata: { finished_at_ms: 5000 } },
      ],
      createdAt: '2026-08-05T00:00:00.000Z',
    });

    expect(episode.r).toMatchObject({
      durationMs: 4000,
      toolCallCount: 1,
      failedToolCount: 0,
      networkAccess: true,
    });
  });

  it('builds a group episode from bounded user and actor messages', async () => {
    const { buildGroupKstarEpisode } = await import('../../../../src/main/features/kstar/episode-builder');
    const episode = buildGroupKstarEpisode({
      userId: 'builder-user',
      runId: 'run-group',
      conversationId: 'cid-a',
      status: 'completed',
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'),
      finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        { id: 'msg-old', ts: '2026-08-04T23:59:00.000Z', from: 'user', to: [], text: 'old' },
        { id: 'msg-user', ts: '2026-08-05T00:00:01.000Z', from: 'user', to: [], text: 'Make a concise plan.' },
        {
          id: 'msg-agent', ts: '2026-08-05T00:00:30.000Z', from: 'commander', to: [],
          text: 'Plan completed.', produced: ['/tmp/plan.md'],
          recall_citations: [{
            asset_id: 'asset-a', title: 'Plan rule', type: 'rule', version: '2', scope: 'review',
            projection_id: 'proj-a', forecast_id: 'wf-a', match_method: 'manual',
          }],
          process: [
            { type: 'event', event: { stream: 'tool', data: { phase: 'start', id: 'call-read', name: 'read_file', arguments: { path: '/tmp/spec.md' } } } },
            { type: 'event', event: { stream: 'tool', data: { phase: 'end', id: 'call-read', name: 'read_file', isError: false } } },
            { type: 'event', event: { stream: 'tool', data: { phase: 'start', id: 'call-write', name: 'write_file', arguments: { path: '/tmp/plan.md' } } } },
            { type: 'event', event: { stream: 'tool', data: { phase: 'end', id: 'call-write', name: 'write_file', isError: true } } },
          ],
        },
      ],
      projectionId: 'proj-a',
      forecastId: 'wf-a',
    });

    expect(episode).toMatchObject({
      id: 'kse-run-group',
      sessionId: 'gconv-cid-a',
      sessionKind: 'group_chat',
      projectionId: 'proj-a',
      forecastId: 'wf-a',
      k: { abilityAssetRefs: ['asset-a'], abilityAssetVersions: { 'asset-a': '2' } },
      r: { status: 'completed', finalText: 'Plan completed.', producedFiles: ['plan.md'] },
      t: { userGoal: 'Make a concise plan.' },
    });
    expect(episode.a.toolCalls).toEqual([
      expect.objectContaining({ sequence: 0, actor: 'commander', id: 'call-read', name: 'read_file', argumentsSummary: 'path', status: 'ok' }),
      expect.objectContaining({ sequence: 1, actor: 'commander', id: 'call-write', name: 'write_file', argumentsSummary: 'path', status: 'error' }),
    ]);
    expect(episode.a.agentActions).toEqual([expect.objectContaining({ sequence: 0, actor: 'commander', action: 'Plan completed.', status: 'ok' })]);
    expect(episode.evidenceRefs).toContainEqual(expect.objectContaining({ kind: 'conversation', id: 'msg-user', subtype: 'message' }));
    expect(episode.evidenceRefs).not.toContainEqual(expect.objectContaining({ id: 'msg-old' }));
    expect(episode).not.toHaveProperty('reuseTurnIds');
  });

  it('retains the newest unique safe reuse turn ids and records overflow', async () => {
    const { buildGroupKstarEpisode } = await import('../../../../src/main/features/kstar/episode-builder');
    const boundedTurnIds = Array.from({ length: 102 }, (_, index) => `turn-${index}`);
    const episode = buildGroupKstarEpisode({
      userId: 'builder-user',
      runId: 'run-reuse-turns',
      conversationId: 'cid-reuse-turns',
      status: 'completed',
      startedAtMs: Date.parse('2026-08-05T00:00:00.000Z'),
      finishedAtMs: Date.parse('2026-08-05T00:01:00.000Z'),
      messages: [
        { id: 'msg-reuse', ts: '2026-08-05T00:00:01.000Z', from: 'user', text: 'Use prior context.' },
      ],
      reuseTurnIds: [
        boundedTurnIds[0],
        '../unsafe',
        'x'.repeat(161),
        boundedTurnIds[0],
        ...boundedTurnIds.slice(1),
      ],
    });

    expect(episode.reuseTurnIds).toEqual(boundedTurnIds.slice(-100));
    expect(episode.reuseTurnIdsTruncated).toBe(true);
  });

  it('excludes messages explicitly tagged with another run_id within the same timestamp window', async () => {
    const { buildGroupKstarEpisode } = await import('../../../../src/main/features/kstar/episode-builder');
    const episode = buildGroupKstarEpisode({
      userId: 'builder-user',
      runId: 'run-current',
      conversationId: 'cid-run-filter',
      status: 'completed',
      startedAtMs: Date.parse('2026-12-14T12:47:31.000Z'),
      finishedAtMs: Date.parse('2026-12-14T12:47:59.000Z'),
      messages: [
        { id: 'msg-user', ts: '2026-12-14T12:47:31.000Z', from: 'user', run_id: 'run-current', text: 'Run target task' },
        { id: 'msg-agent', ts: '2026-12-14T12:47:59.000Z', from: 'bot-a', run_id: 'run-current', text: 'Done target task' },
        { id: 'msg-legacy-no-runid', ts: '2026-12-14T12:47:58.000Z', from: 'bot-a', text: 'Legacy note' },
        { id: 'run-summary-run-prev', ts: '2026-12-14T12:47:59.000Z', from: 'bot-a', run_id: 'run-prev', text: 'Stale summary' },
      ],
    });

    const msgIds = episode.evidenceRefs
      .filter((ref) => ref.kind === 'conversation' && ref.subtype === 'message')
      .map((ref) => ref.id);
    expect(msgIds).toContain('msg-user');
    expect(msgIds).toContain('msg-agent');
    expect(msgIds).toContain('msg-legacy-no-runid');
    expect(msgIds).not.toContain('run-summary-run-prev');
    expect(episode.a.agentActions.map((a) => a.action)).not.toContain('Stale summary');
  });
});
