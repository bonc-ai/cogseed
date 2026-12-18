import * as attemptsApi from '../../src/renderer-next/src/components/runModels';
import { describe, expect, it } from 'vitest';
import type { BoardTask } from '../../src/renderer-next/src/api/runCenter';
import { buildAttemptModels, buildRunModels, userStateForTask } from '../../src/renderer-next/src/components/runModels';
import { buildDirectory } from '../../src/renderer-next/src/components/runDirectory';

const task: BoardTask = {
  taskId: 'parent', executionId: 'one', groupId: 'g', status: 'running', column: 'running',
  updatedAt: '2026-12-01T00:00:00Z', sourceKind: 'cogseed', title: 'review',
};

describe('Run Center projections', () => {
  it('keeps the group parent as the target, shows child failure, and orders distinct retries deterministically', () => {
    const child = { ...task, taskId: 'child', status: 'failed', parentTaskId: 'parent', updatedAt: '2026-12-01T00:05:00Z' };
    const retry = { ...task, taskId: 'next', executionId: 'two', updatedAt: '2026-12-01T00:10:00Z' };
    const groups = [{ groupId: 'g', parentTaskId: 'parent' }];
    for (const tasks of [[task, child, retry], [retry, child, task]]) {
      const runs = buildRunModels({ tasks, groups });
      expect(runs).toHaveLength(1);
      expect(runs[0].representative.taskId).toBe('parent');
      const attempts = buildAttemptModels(runs[0]);
      expect(attempts.map(row => row.key)).toEqual(['execution:two', 'execution:one']);
      expect(attempts[1].representative.taskId).toBe('parent');
      expect(attempts[1].status).toBe('failed');
      expect(attempts[1].members.map(row => row.taskId)).toEqual(['child', 'parent']);
    }
  });

  it('distinguishes recovery of a result from retrying execution, including archived failures', () => {
    const failure = { ...task, status: 'failed', resultDeliveryState: 'pending-recovery' };
    expect(userStateForTask(failure).action).toBe('recover-result');
    expect(userStateForTask({ ...failure, column: 'archived' })).toMatchObject({ attention: false, action: '' });
    expect(userStateForTask({ ...task, status: 'failed', errorCode: 'provider_error' }).action).toBe('configure-model');
    expect(userStateForTask({ ...task, status: 'failed', errorCode: 'provider_error_other' }).action).toBe('retry');
  });

  it('keeps a native namesake separate, counts the CLI once, and never infers dispatchability from installation', () => {
    const agent = { agentId: 'first', displayName: 'Codex', sourceKind: 'cogseed', runtimeKind: 'native',
      installed: true, dispatchable: false, health: 'ready', stats: { active: 1, failed: 0, completed: 0 } };
    const gateway = { ...agent, agentId: 'gateway', sourceKind: 'external', runtimeKind: 'p3394-gateway:codex',
      currentTaskId: 'external-task', stats: { active: 0, failed: 2, completed: 1 } };
    const registry = { agents: [agent, gateway], channels: [],
      runtimes: [{ ...agent, runtimeId: 'local-cli:codex', runtimeKind: 'cli:codex', sourceKind: 'local-cli', health: 'error' }] };
    expect(buildDirectory(registry, '', 'available').externalExecutors).toEqual([]);
    const result = buildDirectory(registry, 'GATEWAY', 'attention');
    expect(result.counts).toEqual({ native: 1, external: 1, busy: 1, attention: 2 });
    expect(result.nativeAgents).toEqual([]);
    expect(result.externalExecutors).toMatchObject([{ health: 'error', dispatchable: false, currentTaskId: 'external-task' }]);
  });
});

describe('Run Center run and attempt identity', () => {
  it('deduplicates execution IDs, keeps group parents as targets, and sorts stably', () => {
    const members = [
      { taskId: 'child-middle', parentTaskId: 'parent-middle', executionId: 'execution-middle', sessionId: 'session-middle', status: 'failed', createdAt: '2026-08-27T10:00:00.000Z', updatedAt: '2026-08-27T10:30:00.000Z' },
      { taskId: 'latest', executionId: 'execution-latest', sessionId: 'session-latest', status: 'completed', createdAt: '2026-08-27T11:00:00.000Z', updatedAt: '2026-08-27T12:00:00.000Z' },
      { taskId: 'old', executionId: 'execution-old', sessionId: 'session-old', status: 'failed', createdAt: '2026-08-27T08:00:00.000Z', updatedAt: '2026-08-27T09:00:00.000Z' },
      { taskId: 'parent-middle', executionId: 'execution-middle', sessionId: 'session-middle', status: 'running', createdAt: '2026-08-27T10:00:00.000Z', updatedAt: '2026-08-27T10:15:00.000Z' },
    ].map(row => ({ ...task, ...row }));

    const first = attemptsApi.buildAttemptModels({ members });
    const reordered = attemptsApi.buildAttemptModels({ members: [...members].reverse() });

    expect(first).toHaveLength(3);
    expect(first.map((attempt) => attempt.key)).toEqual([
      'execution:execution-latest', 'execution:execution-middle', 'execution:execution-old',
    ]);
    expect(reordered.map((attempt) => attempt.key)).toEqual(first.map((attempt) => attempt.key));
    expect(first[1].members).toHaveLength(2);
    expect(first[1].representative.taskId).toBe('parent-middle');
    expect(first[1].status).toBe('failed');
  });

  it('preserves a selected attempt by key across reorder and falls back when it disappears', () => {
    const members = [
      { taskId: 'new', executionId: 'new', updatedAt: '2026-08-27T12:00:00.000Z' },
      { taskId: 'selected', executionId: 'selected', updatedAt: '2026-08-27T11:00:00.000Z' },
      { taskId: 'old', executionId: 'old', updatedAt: '2026-08-27T10:00:00.000Z' },
    ].map(row => ({ ...task, ...row }));
    const selected = attemptsApi.reconcileAttemptSelection({ members }, 'execution:selected', '');
    const reordered = attemptsApi.reconcileAttemptSelection({ members: [...members].reverse() }, selected.selected!.key, '');
    const removed = attemptsApi.reconcileAttemptSelection({ members: [members[0], members[2]] }, selected.selected!.key, '');

    expect(reordered.selected!.key).toBe('execution:selected');
    expect(reordered.index).toBe(1);
    expect(removed.selected!.key).toBe('execution:new');
    expect(attemptsApi.failureCategory('provider_error')).toBe('provider');
    expect(attemptsApi.failureCategory('private-unmapped-code')).toBe('other');
  });

  it('maps every failure code to its category and treats near-miss codes as unmapped', () => {

    expect(attemptsApi.failureCategory('model_preflight')).toBe('model');
    expect(attemptsApi.failureCategory('provider_error')).toBe('provider');
    expect(attemptsApi.failureCategory('group_chat_run_failed')).toBe('collaboration');
    expect(attemptsApi.failureCategory('unknown_code')).toBe('other');

    // An absent code is "no failure", not an unmapped one: the detail pane keys
    // its error banner off 'none', so a succeeded run must never reach 'other'.
    for (const empty of [undefined, null, '', 0, false, NaN]) {
      expect(attemptsApi.failureCategory(empty)).toBe('none');
    }

    // Matching is exact: a code that differs only by case or padding falls to
    // 'other' and loses its category, so producers must emit the literal code.
    for (const nearMiss of ['Provider_Error', 'PROVIDER_ERROR', ' provider_error', 'provider_error ']) {
      expect(attemptsApi.failureCategory(nearMiss)).toBe('other');
    }

    // A truthy non-string is unmapped rather than throwing.
    expect(attemptsApi.failureCategory(42)).toBe('other');
    expect(attemptsApi.failureCategory({})).toBe('other');
  });

  it('never reopens an unrelated run after a selection disappears', () => {
    const old = { ...task, agentId: 'a', conversationId: 'c', spaceId: 's' };
    const retry = { ...old, executionId: 'two', taskId: 'replacement' };
    const { replacementAttempt } = attemptsApi;
    for (const changes of [{ spaceId: 'x' }, { agentId: 'b' }, { groupId: 'g2' },
      { conversationId: 'd' }, { coordinationId: 'other' }, { column: 'archived' as const }]) {
      expect(replacementAttempt(old, [{ ...retry, ...changes }])).toBeNull();
    }
    expect(replacementAttempt({ ...old, groupId: undefined }, [{ ...retry, groupId: undefined }])).toBeNull();
    expect(replacementAttempt(old, [retry])).toEqual(retry);
    const same = { ...old, taskId: 'same-execution', updatedAt: '2026-10-01T00:00:00Z' };
    expect(replacementAttempt(old, [retry, same])).toEqual(same);
  });
});
