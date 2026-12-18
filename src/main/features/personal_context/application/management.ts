/** Source-only management and review workflows for the retired desktop panel. */
import * as messagingManager from '../../messaging/manager';
import * as autoTasks from '../../auto_tasks';
import {
  listCandidates,
  type CandidateUpdate,
} from '../../personal_ontology_candidates';
import { buildDailyBriefing, type BriefingOutput } from '../briefing';
import { assembleBriefingInput, dispatchToFeishuHome } from '../feishu-dispatch';
import * as manager from '../management';
import { PersonalContextRegistry } from '../registry';
import { ScopeManifestStore } from '../scope-manifest';
import { getTouchpointConfig, resolveTouchpointInstanceId } from '../../touchpoints/config';
import type { ExternalResource } from '../contract';
import type { PersonalContextDashboard } from './types';
import { getDashboard, getPersonalContextApplicationService } from './index';
export { getDashboard, scheduleBriefing } from './index';

const DEMO_RESOURCES: ReadonlyArray<ExternalResource> = Object.freeze([
  {
    resourceId: 'demo:workspace:calendar:primary', resourceType: 'calendar', sourceVersion: 'demo-v1', title: '我的主日历',
    observedAt: '2026-08-10T08:00:00.000Z', accessLabel: 'personal', retentionPolicy: 'source-linked', bodyLoaded: true,
    capability: { canList: true, canReadMetadata: true, canReadContent: true, canSyncIncrementally: true, canGenerateCandidates: true },
    contentStatus: 'loaded', sourceValidity: 'active',
  },
  {
    resourceId: 'demo:workspace:document:project-plan', resourceType: 'document', sourceVersion: 'demo-v2', title: '伴侣智能体重构计划',
    observedAt: '2026-08-10T08:00:00.000Z', accessLabel: 'personal', retentionPolicy: 'source-linked', bodyLoaded: true,
    capability: { canList: true, canReadMetadata: true, canReadContent: true, canSyncIncrementally: true, canGenerateCandidates: true },
    contentStatus: 'loaded', sourceValidity: 'active',
  },
  {
    resourceId: 'demo:workspace:document:weekly-table', resourceType: 'document', sourceVersion: 'demo-v1', title: '本周重点事项',
    observedAt: '2026-08-10T08:00:00.000Z', accessLabel: 'shared', retentionPolicy: 'source-linked', bodyLoaded: true,
    capability: { canList: true, canReadMetadata: true, canReadContent: true, canSyncIncrementally: true, canGenerateCandidates: true },
    contentStatus: 'loaded', sourceValidity: 'active',
  },
]);

export async function setMode(userId: string, mode: 'real' | 'demo'): Promise<PersonalContextDashboard> {
  return getPersonalContextApplicationService().setMode(userId, mode);
}

export async function beginAuthorization(userId: string, instanceId?: string): Promise<PersonalContextDashboard> {
  await manager.beginAuthorize(userId, { ...(instanceId ? { instanceId } : {}) });
  return getDashboard(userId);
}

export async function cancelAuthorization(userId: string): Promise<PersonalContextDashboard> {
  await manager.cancelAuthorize(userId, 'feishu');
  return getDashboard(userId);
}

export async function revokeAuthorization(userId: string): Promise<PersonalContextDashboard> {
  await manager.revoke(userId, 'feishu');
  return getDashboard(userId);
}

export async function discoverResources(userId: string): Promise<{ dashboard: PersonalContextDashboard; resources: ExternalResource[] }> {
  const dashboard = await getDashboard(userId);
  if (dashboard.mode === 'demo') return { dashboard, resources: [...DEMO_RESOURCES] };
  const built = await manager.buildFeishuProvider(userId);
  const resources = await built.provider.discoverResources({ uid: userId, providerId: 'feishu' });
  for (const resource of resources) await built.registry.upsert(userId, resource);
  return { dashboard: await getDashboard(userId), resources };
}

export async function selectResources(userId: string, resources: ExternalResource[]): Promise<PersonalContextDashboard> {
  const dashboard = await getDashboard(userId);
  if (dashboard.mode === 'demo') return dashboard;
  await new ScopeManifestStore(new PersonalContextRegistry()).save(userId, resources);
  return getDashboard(userId);
}

export async function startSync(userId: string): Promise<PersonalContextDashboard> {
  const dashboard = await getDashboard(userId);
  if (dashboard.mode === 'demo') return dashboard;
  await manager.syncNow(userId);
  return getDashboard(userId);
}

export async function previewBriefing(userId: string): Promise<{ dashboard: PersonalContextDashboard; preview: BriefingOutput }> {
  const dashboard = await getDashboard(userId);
  if (dashboard.mode === 'demo') {
    return {
      dashboard,
      preview: buildDailyBriefing({
        now: '2026-08-10T08:00:00+08:00',
        facts: [
          { id: 'demo-fact-1', kind: 'deadline', summary: '完成个人伴侣数据中心第一版', date: '2026-08-12' },
          { id: 'demo-fact-2', kind: 'project', summary: '整理真实飞书连接与文档同步验收' },
        ],
        events: [{ id: 'demo-event-1', title: '产品方案评审', startAt: '2026-08-10T10:00:00+08:00', endAt: '2026-08-10T11:00:00+08:00' }],
      }),
    };
  }
  const input = await assembleBriefingInput(userId);
  return { dashboard, preview: buildDailyBriefing(input) };
}

export interface ReviewItemView {
  candidateId: string;
  summary: string;
  kind: CandidateUpdate['kind'];
  confidence: CandidateUpdate['confidence'];
  sourceRefs: string[];
}

export async function listReviewItems(userId: string): Promise<{ dashboard: PersonalContextDashboard; items: ReviewItemView[] }> {
  const dashboard = await getDashboard(userId);
  if (dashboard.mode === 'demo') {
    return {
      dashboard,
      items: [
        { candidateId: 'demo-candidate-1', summary: '本周三完成真实飞书 OAuth 验证', kind: 'instance', confidence: 'high', sourceRefs: ['伴侣智能体重构计划'] },
        { candidateId: 'demo-candidate-2', summary: '每天上午查看今日简报', kind: 'preference', confidence: 'medium', sourceRefs: ['本周重点事项'] },
      ],
    };
  }
  const data = await listCandidates(userId);
  return {
    dashboard,
    items: data.candidate_updates.map((candidate) => ({
      candidateId: candidate.candidate_id,
      summary: candidate.summary || candidate.memory_text || candidate.candidate_id,
      kind: candidate.kind,
      confidence: candidate.confidence,
      sourceRefs: candidate.source_memory_refs || [],
    })),
  };
}

export async function approveReviewItem(_userId: string, _candidateId: string): Promise<PersonalContextDashboard> {
  throw new Error('legacy_candidate_approval_retired');
}

export async function rejectReviewItem(_userId: string, _candidateId: string): Promise<PersonalContextDashboard> {
  throw new Error('legacy_candidate_review_retired');
}


/**
 * 选取简报/测试消息的投递实例：与 service.ts 的 dashboard 主实例选择
 * 保持同一优先级（飞书中国版品牌 > 已连接 > 第一个启用实例），否则会出现
 * dashboard 显示飞书、实际消息却发到 Lark 的错位。
 */
function pickBriefingTarget(instances: Array<{ id: string; platform: string; enabled: boolean; status: { kind: string }; feishuTenantBrand?: string }>): string | undefined {
  const candidates = instances.filter((instance) => instance.platform === 'feishu_lark' && instance.enabled);
  return (
    candidates.find((instance) => instance.feishuTenantBrand === 'feishu')?.id
    ?? candidates.find((instance) => instance.status.kind === 'connected')?.id
    ?? candidates[0]?.id
  );
}

export async function testBriefingDelivery(userId: string, instanceId?: string): Promise<{ dashboard: PersonalContextDashboard; result: { ok: boolean; code?: string; error?: string } }> {
  const { dashboard, preview } = await previewBriefing(userId);
  if (dashboard.mode === 'demo') return { dashboard, result: { ok: true, code: 'demo_delivery' } };
  const instances = await messagingManager.listInstances(userId);
  const touchpointConfig = await getTouchpointConfig(userId);
  const configuredSelection = Boolean(instanceId)
    || Object.prototype.hasOwnProperty.call(touchpointConfig.routes, 'daily_briefing')
    || touchpointConfig.defaultInstanceId !== null;
  const target = configuredSelection
    ? await resolveTouchpointInstanceId(userId, 'daily_briefing', instanceId)
    : pickBriefingTarget(instances);
  if (!target) return { dashboard, result: { ok: false, code: 'instance_unknown', error: '没有可用的飞书消息实例' } };
  const result = await dispatchToFeishuHome(userId, { instanceId: target, text: preview.text, sourceKey: `briefing:test:${new Date().toISOString()}` });
  if ('code' in result) return { dashboard: await getDashboard(userId), result: { ok: false, code: result.code, error: result.error } };
  return { dashboard: await getDashboard(userId), result: { ok: true } };
}

/** 取消每日简报：删除简报任务（不保留禁用任务，避免列表噪音与混淆） */
export async function unscheduleBriefing(userId: string): Promise<{ dashboard: PersonalContextDashboard; removed: boolean; error?: string }> {
  const dashboard = await getDashboard(userId);
  if (dashboard.mode === 'demo') return { dashboard, removed: false, error: '演示模式无需取消' };
  const existing = (await autoTasks.listTasks(userId)).find((task) => task.briefing === true);
  if (!existing) return { dashboard, removed: false };
  const result = await autoTasks.deleteTask(userId, existing.id);
  if (!result.ok) return { dashboard, removed: false, error: '取消简报失败，请稍后重试' };
  return { dashboard: await getDashboard(userId), removed: true };
}
