import { t } from '../../../i18n';
import { createLogger } from '../../../logger';
import * as manager from '../../messaging/manager';
import * as registry from '../../messaging/registry';
import { buildTouchpointCard } from './card';
import { applyTouchpointTemplate } from '../config';
import type {
  TouchpointChannelAdapter,
  TouchpointDeliveryResult,
  TouchpointIntent,
} from '../types';

const log = createLogger('touchpoints:feishu-adapter');

export type FeishuTouchpointAdapterErrorCode =
  | 'instance_not_found'
  | 'wrong_platform'
  | 'instance_disabled'
  | 'instance_not_connected'
  | 'owner_not_bound'
  | 'delivery_failed'
  | 'delivery_receipt_missing';

export class FeishuTouchpointAdapterError extends Error {
  readonly code: FeishuTouchpointAdapterErrorCode;
  readonly retryable: boolean;

  constructor(code: FeishuTouchpointAdapterErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'FeishuTouchpointAdapterError';
    this.code = code;
    this.retryable = retryable;
  }
}

function actionHint(intent: TouchpointIntent): string {
  if (intent.template === 'daily_briefing') return t('touchpoints.feishu.briefing_mate');
  if (intent.template === 'ontology_confirmation') return t('touchpoints.feishu.review_mate');
  if (intent.template === 'task_approval') return t('touchpoints.feishu.approve_mate');
  return t('touchpoints.feishu.open_mate');
}

export function renderFeishuTouchpointText(intent: TouchpointIntent): string {
  const parts = [`**${intent.content.title.trim()}**`];
  if (intent.content.body?.trim()) parts.push(intent.content.body.trim());
  parts.push(actionHint(intent));
  return parts.join('\n\n').slice(0, 12_000);
}

export function createFeishuTouchpointAdapter(options: { instanceId: string; confirmTestDelivery?: boolean }): TouchpointChannelAdapter {
  const instanceId = typeof options.instanceId === 'string' ? options.instanceId.trim() : '';
  if (!instanceId) throw new FeishuTouchpointAdapterError('instance_not_found', 'Feishu messaging instance is required.');
  return {
    channel: 'feishu',
    async send(userId: string, intent: TouchpointIntent): Promise<TouchpointDeliveryResult> {
      const renderedIntent = await applyTouchpointTemplate(userId, intent);
      const instance = await registry.getInstance(userId, instanceId);
      if (!instance) throw new FeishuTouchpointAdapterError('instance_not_found', 'Feishu messaging instance was not found.');
      if (instance.platform !== 'feishu_lark') {
        throw new FeishuTouchpointAdapterError('wrong_platform', 'Configured messaging instance is not Feishu or Lark.');
      }
      if (!instance.enabled) throw new FeishuTouchpointAdapterError('instance_disabled', 'Feishu messaging instance is disabled.');
      // 磁盘状态被故意降级（registry.normalizeStatus 从不落盘 connected），
      // 已连接的实例读磁盘也是 disconnected——连接判断必须走 runtime 实时状态。
      const live = await manager.getLiveInstanceStatus(userId, instanceId);
      if (!live || live.kind !== 'connected') {
        throw new FeishuTouchpointAdapterError('instance_not_connected', 'Feishu messaging instance is not connected.', true);
      }
      if (!instance.ownerExternalUserId) {
        throw new FeishuTouchpointAdapterError('owner_not_bound', 'Feishu owner identity is not bound.');
      }
      try {
        // Actionable intents go out as interactive cards whose buttons carry
        // signed receipt envelopes; read-only intents stay plain text.
        // 渠道原生投递：触点是 CogSeed 自身功能，直连 messaging 层幂等投递
        // 台账。（2026-08-26 理清：此前经 P3394 信封绕路，属叙事耦合。）
        const payload = {
          text: renderFeishuTouchpointText(renderedIntent),
          ...(renderedIntent.actionContract ? { card: buildTouchpointCard(renderedIntent) as unknown as Record<string, import('../../messaging/types').JsonCompatibleValue> } : {}),
          sourceKey: `touchpoint:${renderedIntent.intentId}`,
        };
        if (options.confirmTestDelivery) {
          // A manual test is an actual external send. Show the rendered
          // template and authorize it through the same one-shot gate.
          const { sendToSelf } = await import('../../messaging/proactive');
          const result = await sendToSelf(userId,
            { target: 'self', instance_id: instanceId, scene: 'task_approval', text: payload.text },
            { cid: intent.intentId, sourceKey: payload.sourceKey, card: payload.card });
          if (result.status === 'sent' && result.delivery_id) return { externalDeliveryId: result.delivery_id };
          throw new FeishuTouchpointAdapterError('delivery_failed', 'Test delivery was not confirmed or did not complete.');
        }
        const { entry } = await manager.sendProactive(userId, {
          instanceId, recipientId: instance.ownerExternalUserId, ...payload,
        });
        if (!entry.externalDeliveryId) {
          throw new FeishuTouchpointAdapterError('delivery_receipt_missing', 'Feishu delivery receipt is missing.', true);
        }
        return { externalDeliveryId: entry.externalDeliveryId };
      } catch (error) {
        if (error instanceof FeishuTouchpointAdapterError) throw error;
        // 底层错误只进日志；抛给上层的错误固定文案——不把渠道侧细节
        // （可能含消息内容）泄露进错误对象（原有安全语义保留）。
        log.warn('feishu touchpoint delivery failed', { instanceId, error: String(error) });
        throw new FeishuTouchpointAdapterError('delivery_failed', 'Feishu touchpoint delivery failed.', true);
      }
    },
  };
}
