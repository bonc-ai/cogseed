import * as messagingManager from '../../messaging/manager';
import * as autoTasks from '../../auto_tasks';
import { listCandidates } from '../../personal_ontology_candidates';
import * as manager from '../manager';
import { PersonalContextRegistry } from '../registry';
import { getTouchpointConfig, resolveTouchpointInstanceId } from '../../touchpoints/config';
import { createPersonalContextApplicationService, type PersonalContextApplicationService } from './service';
import type { PersonalContextDashboard } from './types';

let defaultService: PersonalContextApplicationService | null = null;

function mapAuthorizationStatus(status: Awaited<ReturnType<typeof manager.getStatus>>): {
  kind: 'ready_to_authorize' | 'authorizing' | 'connected' | 'needs_reauth' | 'error';
  needsReauth: boolean;
  authorizing: boolean;
  error?: string;
  identityLabel?: string;
} {
  return {
    kind: status.needsReauth
      ? 'needs_reauth'
      : status.authorizing || status.kind === 'connecting'
        ? 'authorizing'
        : status.kind === 'connected'
          ? 'connected'
          : status.kind === 'error'
            ? 'error'
            : 'ready_to_authorize',
    needsReauth: status.needsReauth,
    authorizing: Boolean(status.authorizing),
    ...(status.error ? { error: status.error } : {}),
    ...(status.identityLabel ? { identityLabel: status.identityLabel } : {}),
  };
}

function getDefaultService(): PersonalContextApplicationService {
  if (defaultService) return defaultService;
  defaultService = createPersonalContextApplicationService({
    async listMessagingInstances(userId) {
      // 必须走 manager.listInstances（实时状态覆盖），不能直接读 registry：
      // 磁盘持久化会把 connected/connecting 归为 disconnected（连接是瞬时态，
      // 重启后不应信任旧状态），触点 dashboard 若读磁盘就会永远显示未连接。
      const instances = await messagingManager.listInstances(userId);
      return instances.map((instance) => ({
        id: instance.id,
        platform: instance.platform,
        enabled: instance.enabled,
        ownerConfigured: instance.ownerConfigured,
        ...(instance.ownerLabel ? { ownerLabel: instance.ownerLabel } : {}),
        // owner 只有 id 没名字时透传掩码 id（ou_ab12…cd34），前端"接收身份"有兜底可显示
        ...(instance.ownerMaskedId ? { ownerMaskedId: instance.ownerMaskedId } : {}),
        statusKind: instance.status.kind,
        ...(instance.feishuTenantBrand ? { feishuTenantBrand: instance.feishuTenantBrand } : {}),
      }));
    },
    async getAuthorizationStatus(userId) {
      try {
        return mapAuthorizationStatus(await manager.getStatus(userId, 'feishu'));
      } catch (error) {
        return {
          kind: 'ready_to_authorize',
          needsReauth: false,
          authorizing: false,
          error: error instanceof Error ? error.message : 'personal context authorization is not configured',
        };
      }
    },
    async listRegistryEntries(userId) {
      const entries = await new PersonalContextRegistry().list(userId, { providerId: 'feishu', includeInvalid: true });
      return entries.map((entry) => ({
        selected: entry.selected,
        valid: !entry.invalidatedAt && entry.resource.sourceValidity !== 'invalidated' && entry.resource.sourceValidity !== 'deleted',
        ...(entry.resource.contentStatus ? { contentStatus: entry.resource.contentStatus } : {}),
      }));
    },
    async listCandidates(userId) {
      const data = await listCandidates(userId);
      return data.candidate_updates.map((candidate) => ({ candidateId: candidate.candidate_id }));
    },
    async buildBriefingPreview(userId) {
      const data = await listCandidates(userId);
      const tasks = await autoTasks.listTasks(userId);
      const briefingTask = tasks.find((task) => task.briefing === true);
      return {
        state: 'preview_ready',
        pendingCandidateCount: data.candidate_updates.length,
        ...(briefingTask && briefingTask.schedule.type === 'daily'
          ? { briefingTask: { id: briefingTask.id, hour: briefingTask.schedule.hour, minute: briefingTask.schedule.minute, enabled: briefingTask.enabled } }
          : {}),
      };
    },
  });
  return defaultService;
}

export function getPersonalContextApplicationService(): PersonalContextApplicationService {
  return getDefaultService();
}

export async function getDashboard(userId: string): Promise<PersonalContextDashboard> {
  return getDefaultService().getDashboard(userId);
}

export async function scheduleBriefing(userId: string, input: { instanceId?: string; hour: number; minute: number }): Promise<{ dashboard: PersonalContextDashboard; taskId?: string; error?: string }> {
  const dashboard = await getDashboard(userId);
  if (dashboard.mode === 'demo') return { dashboard, taskId: 'demo-briefing' };
  if (!Number.isInteger(input.hour) || input.hour < 0 || input.hour > 23 || !Number.isInteger(input.minute) || input.minute < 0 || input.minute > 59) {
    return { dashboard, error: '简报时间必须是有效的小时和分钟' };
  }
  const instances = await messagingManager.listInstances(userId);
  const touchpointConfig = await getTouchpointConfig(userId);
  const configuredSelection = Boolean(input.instanceId)
    || Object.prototype.hasOwnProperty.call(touchpointConfig.routes, 'daily_briefing')
    || touchpointConfig.defaultInstanceId !== null;
  const target = configuredSelection
    ? await resolveTouchpointInstanceId(userId, 'daily_briefing', input.instanceId)
    : instances.find((instance) => instance.platform === 'feishu_lark' && instance.enabled)?.id;
  if (!target) return { dashboard, error: '没有可用的飞书消息实例' };
  const schedule = { type: 'daily' as const, hour: input.hour, minute: input.minute };
  const recipient = { kind: 'messaging' as const, instanceId: target, recipient: 'owner' as const };
  // 去重：已存在简报任务则更新（时间/接收实例），避免重复点击产生多个每日简报。
  const existing = (await autoTasks.listTasks(userId)).find((task) => task.briefing === true);
  if (existing) {
    const updated = await autoTasks.updateTask(userId, existing.id, { schedule, recipient, enabled: true });
    if ('error' in updated) return { dashboard, error: updated.error };
    return { dashboard: await getDashboard(userId), taskId: updated.task.id };
  }
  const created = await autoTasks.createTask(userId, {
    title: '每日飞书简报',
    content: '生成并投递今日个人简报',
    briefing: true,
    enabled: true,
    recipient,
    schedule,
  });
  if ('error' in created) return { dashboard, error: created.error };
  return { dashboard: await getDashboard(userId), taskId: created.task.id };
}

export function resetPersonalContextApplicationServiceForTest(): void {
  defaultService = null;
}
