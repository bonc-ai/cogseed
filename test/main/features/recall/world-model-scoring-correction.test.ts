import { describe, expect, it } from 'vitest';
import { reconcileWorldModel } from '../../../../src/main/features/recall/world-model-reconciliation';
import type { KstarEpisodeRecord } from '../../../../src/main/features/kstar/types';
import type { WorldModelForecast } from '../../../../src/main/features/recall/world-model-types';

// Synthetic replay of the live name/id and task-ledger shape; no private data.
const rootId = '184efc9929ad';
const collaboratorId = 'ecc7d75d6355';
const collaboratorName = '复算验收助手1128';
const actorScope = {
  taskId: 'task-scoring', source: 'task_snapshot' as const, rootActorId: rootId,
  actors: [{ id: rootId, name: '个人助手' }, { id: collaboratorId, name: collaboratorName }],
};
function prediction(): WorldModelForecast {
  return {
    aHat: { plan: ['委派复算并整理验收结果'], expectedTools: ['dispatch_to'], expectedActors: [collaboratorName] },
    rHat: { summary: '复算通过', acceptanceSignals: ['复算通过'], predictedFiles: [] }, predictedRisks: [],
  };
}
function observation(): KstarEpisodeRecord {
  return {
    schemaVersion: 1, ownerId: 'scoring-user', id: 'ep-scoring', sessionId: 'gconv-scoring', taskId: actorScope.taskId,
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {}, t: { userGoal: '复算验收', constraints: [] },
    a: {
      toolCalls: [
        { name: 'kstar_task', actor: rootId, status: 'ok', argumentsSummary: '{"action":"open"}' },
        { name: 'kstar_forecast', actor: rootId, status: 'ok' },
        { name: 'dispatch_to', actor: rootId, status: 'ok' },
        { name: 'kstar_task', actor: rootId, status: 'ok', argumentsSummary: '{"action":"finish"}' },
      ],
      agentActions: [
        { actor: collaboratorId, action: '独立检查完成：各项数值一致。', status: 'ok' },
        { actor: rootId, action: '已汇总复算结果，请查看附件。', status: 'ok' },
      ],
    },
    r: { status: 'completed', producedFiles: [], verification: { checks: { '复算通过': true } } },
    evidenceRefs: [], createdAt: '2026-12-02T01:00:00Z', updatedAt: '2026-12-02T01:01:00Z',
  };
}

describe('KSTAR intervention scoring correction', () => {
  it.each([undefined, { ...actorScope, taskId: 'another-task' }])('keeps identical unresolved actor tokens unknown without a valid scope', scope => {
    const forecast = prediction();
    forecast.aHat.expectedActors = ['Alice'];
    const current = observation();
    current.a.toolCalls = [{ name: 'dispatch_to', actor: 'Alice', status: 'ok' }];
    current.a.agentActions = [];
    const result = reconcileWorldModel(forecast, current, { actorScope: scope });
    expect(result.deltaA).toBe('unknown');
    expect(result.actionDelta.unknownActors).toEqual(['Alice']);
  });

  it.each(['unknown', undefined] as const)('does not certify a business tool before its terminal receipt (%s)', status => {
    const forecast = prediction();
    forecast.aHat.expectedTools = ['write_file'];
    forecast.aHat.expectedActors = [];
    const current = observation();
    current.a.toolCalls = [{ name: 'write_file', actor: rootId, status }];
    current.a.agentActions = [];
    const result = reconcileWorldModel(forecast, current, { actorScope });
    expect(result.deltaA).toBe('unknown');
    expect(result.actionDelta.missingTools).toEqual([]);
    expect(result.actionDelta.unknownTools).toEqual(['write_file']);
    expect(result.deltaR).toBe(0);
    current.a.toolCalls[0].status = 'error';
    expect(reconcileWorldModel(forecast, current, { actorScope }).deltaA).toBeLessThan(0);
  });

  it('reconciles live-shaped aliases, skips ledger tools and excludes the unpromised root', () => {
    const result = reconcileWorldModel(prediction(), observation(), { actorScope });
    expect(result.deltaA).toBe(0);
    expect(result.deltaR).toBe(0);
    expect(result.attribution).toBe('unclear');
    expect(result.actionDelta).toMatchObject({ missingActors: [], unexpectedActors: [], missingTools: [], unexpectedTools: [], missingPlanSteps: [], extraActions: [] });
    expect(result.actionDelta.unobservedPlanSteps).toEqual(prediction().aHat.plan);
  });

  it('keeps historical unresolved aliases unknown instead of inventing an execution gap', () => {
    const result = reconcileWorldModel(prediction(), observation());
    expect(result.deltaA).toBe('unknown');
    expect(result.attribution).toBe('unclear');
    expect(result.actionDelta.missingActors).toEqual([]);
    expect(result.actionDelta.unknownActors).toEqual([collaboratorName]);
    expect(result.actionDelta.unexpectedActors).toEqual([rootId, collaboratorId]);
  });

  it('accepts only exact, unique aliases from an allowed current roster', () => {
    const forecast = prediction();
    forecast.aHat.expectedActors = ['验收员'];
    const scoped = { ...actorScope, source: 'current_roster' as const, actors: [{ id: collaboratorId, name: collaboratorName, aliases: ['验收员'] }, { id: rootId }] };
    expect(reconcileWorldModel(forecast, observation(), { actorScope: scoped }).deltaA).toBe(0);
    forecast.aHat.expectedActors = ['复算验收助手'];
    const rejected = reconcileWorldModel(forecast, observation(), { actorScope: scoped });
    expect(rejected.deltaA).toBe('unknown');
    expect(rejected.actionDelta.unknownActors).toEqual(['复算验收助手']);
    expect(rejected.actionDelta.unexpectedActors).toContain(collaboratorId);
  });

  it('does not pick one of duplicate display names even when one id actually ran', () => {
    const scoped = { ...actorScope, actors: [...actorScope.actors, { id: 'other-assistant', name: collaboratorName }] };
    const result = reconcileWorldModel(prediction(), observation(), { actorScope: scoped });
    expect(result.deltaA).toBe('unknown');
    expect(result.actionDelta.unknownActors).toEqual([collaboratorName]);
    expect(result.actionDelta.unexpectedActors).toContain(collaboratorId);
  });

  it('preserves an ambiguous actual identity without claiming the promised id ran or was absent', () => {
    const forecast = prediction();
    forecast.aHat.expectedActors = [collaboratorId];
    const current = observation();
    current.a.agentActions[0].actor = collaboratorName;
    const scoped = { ...actorScope, actors: [...actorScope.actors, { id: 'other-assistant', name: collaboratorName }] };
    const result = reconcileWorldModel(forecast, current, { actorScope: scoped });
    expect(result.deltaA).toBe('unknown');
    expect(result.actionDelta.missingActors).toEqual([]);
    expect(result.actionDelta.unexpectedActors).toContain(collaboratorName);
  });

  it.each(['foreign-explicit-id', '复算验收助手1128外部'])('preserves foreign actual %s and detects a missing known collaborator', (foreign) => {
    const current = observation();
    current.a.agentActions[0].actor = foreign;
    const result = reconcileWorldModel(prediction(), current, { actorScope });
    expect(result.deltaA).toBeLessThan(0);
    expect(result.actionDelta.missingActors).toEqual([collaboratorId]);
    expect(result.actionDelta.unexpectedActors).toContain(foreign);
  });

  it('refuses mappings and root suppression from another task or an unbound historical episode', () => {
    for (const taskId of ['foreign-task', undefined]) {
      const current = observation();
      current.taskId = taskId;
      const result = reconcileWorldModel(prediction(), current, { actorScope });
      expect(result.deltaA).toBe('unknown');
      expect(result.actionDelta.unexpectedActors).toContain(rootId);
    }
  });

  it('detects a missing named collaborator when only root orchestration was observed', () => {
    const current = observation();
    current.a.agentActions = current.a.agentActions.slice(1);
    const result = reconcileWorldModel(prediction(), current, { actorScope });
    expect(result.deltaA).toBeLessThan(0);
    expect(result.actionDelta.missingActors).toEqual([collaboratorId]);
    expect(result.actionDelta.unexpectedActors).toEqual([]);
  });

  it('still requires the root actor when explicitly forecast', () => {
    const forecast = prediction();
    forecast.aHat.expectedActors = [rootId];
    const current = observation();
    current.a.toolCalls.forEach(call => { call.actor = collaboratorId; });
    current.a.agentActions = current.a.agentActions.slice(0, 1);
    const result = reconcileWorldModel(forecast, current, { actorScope });
    expect(result.deltaA).toBeLessThan(0);
    expect(result.actionDelta.missingActors).toEqual([rootId]);
  });

  it('ignores failed bookkeeping but retains a real failed business tool and result acceptance independently', () => {
    const current = observation();
    current.a.toolCalls[0].status = 'error';
    current.a.toolCalls[1].status = 'cancelled';
    const clean = reconcileWorldModel(prediction(), current, { actorScope });
    expect(clean.deltaA).toBe(0);
    expect(clean.actionDelta.failedActions).toEqual([]);
    current.a.toolCalls[2].status = 'error';
    const failed = reconcileWorldModel(prediction(), current, { actorScope });
    expect(failed.deltaA).toBeLessThan(0);
    expect(failed.actionDelta.failedActions).toEqual(['dispatch_to']);
    expect(failed.deltaR).toBe(0);
  });

  it('filters bookkeeping symmetrically but never filters look-alike business names', () => {
    const forecast = prediction();
    forecast.aHat.expectedTools = ['kstar_task', 'dispatch_to', 'kstar_forecast', 'write_file'];
    const current = observation();
    current.a.toolCalls.push({ name: 'kstar_task_export', status: 'error' }, { name: 'kstar_forecast_lookup', status: 'cancelled' });
    const result = reconcileWorldModel(forecast, current, { actorScope });
    expect(result.actionDelta.missingTools).toEqual(['write_file']);
    expect(result.actionDelta.unexpectedTools).toEqual(['kstar_task_export', 'kstar_forecast_lookup']);
    expect(result.actionDelta.failedActions).toEqual(['kstar_task_export', 'kstar_forecast_lookup']);
    expect(result.deltaA).toBeLessThan(0);
  });

  it('does not turn a paraphrase, exact copy or substring into observed plan execution', () => {
    for (const action of ['独立检查已完成', '委派复算并整理验收结果', '复算']) {
      const forecast = prediction();
      forecast.aHat.expectedActors = [];
      forecast.aHat.expectedTools = [];
      const current = observation();
      current.a.toolCalls = [];
      current.a.agentActions = [{ actor: rootId, action, status: 'ok' }];
      const result = reconcileWorldModel(forecast, current, { actorScope });
      expect(result.deltaA).toBe('unknown');
      expect(result.actionDelta.missingPlanSteps).toEqual([]);
      expect(result.actionDelta.extraActions).toEqual([]);
      expect(result.actionDelta.unobservedPlanSteps).toEqual(forecast.aHat.plan);
    }
  });

  it('does not let unknown identity or plan evidence erase missing output or failed acceptance', () => {
    const forecast = prediction();
    forecast.rHat.predictedFiles = ['report.md'];
    const current = observation();
    current.r.verification = { checks: { '复算通过': false } };
    const result = reconcileWorldModel(forecast, current);
    expect(result.deltaA).toBe('unknown');
    expect(result.deltaR).toBe(-1);
    expect(result.resultDelta.missingPredictedFiles).toEqual(['report.md']);
    expect(result.resultDelta.acceptanceSignals[0].status).toBe('not_met');
  });

  it('does not dilute a business tool gap with ledger tools or unobservable plans', () => {
    const forecast = prediction();
    forecast.aHat.expectedActors = [];
    forecast.aHat.expectedTools = ['kstar_task', 'write_file', 'kstar_forecast'];
    const result = reconcileWorldModel(forecast, observation());
    expect(result.deltaA).toBe(-1);
    expect(result.actionDelta.missingTools).toEqual(['write_file']);
  });
});
