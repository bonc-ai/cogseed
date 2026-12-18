import { z } from 'zod';
import { invokeContract } from './bridge';

const platform = z.enum(['telegram', 'feishu_lark', 'wecom', 'wechat_personal']);
const status = z.object({ kind: z.enum(['disabled', 'disconnected', 'connecting', 'connected', 'error']) });
const workspace = z.discriminatedUnion('type', [
  z.object({ type: z.literal('all') }), z.object({ type: z.literal('default') }),
  z.object({ type: z.literal('space'), spaceId: z.string().min(1) }),
]);
const instance = z.object({
  id: z.string().min(1), displayName: z.string().min(1), platform, enabled: z.boolean(), status, workspace,
  hasCredentials: z.boolean(), feishuTenantBrand: z.enum(['feishu', 'lark']).optional(),
  ownerConfigured: z.boolean(), ownerLabel: z.string().optional(), ownerMaskedId: z.string().optional(),
  responseMode: z.enum(['text', 'streaming_card']),
  policy: z.object({
    replyMode: z.enum(['every_message', 'mentions_only', 'commands_only']),
    allowUserIds: z.array(z.string()), allowGroupIds: z.array(z.string()), requireMentionInGroups: z.boolean(),
  }),
});
const registration = z.object({
  flowId: z.string().min(1), state: z.enum(['starting', 'awaiting_scan', 'polling', 'slow_down', 'domain_switched',
    'activating', 'scanned', 'redirecting', 'verification_required', 'completed', 'cancelled', 'expired', 'denied', 'failed', 'blocked']),
  qrUrl: z.string().optional(), authUrl: z.string().optional(), expiresAt: z.string().datetime().optional(),
});
const routing = z.object({
  version: z.literal(1), defaultInstanceId: z.string().nullable(),
  routes: z.record(z.string().nullable()), templates: z.record(z.unknown()),
});
export const consent = z.object({
  request_id: z.string().min(1), instance_id: z.string().min(1), instance_name: z.string().min(1),
  owner_label: z.string().min(1), text: z.string().min(1), expires_at: z.number().finite(),
});
export type Platform = z.infer<typeof platform>;
export type Instance = z.infer<typeof instance>;
export type Registration = z.infer<typeof registration>;
export type Routing = z.infer<typeof routing>;
export type Consent = z.infer<typeof consent>;
export type Qr = 'feishu' | 'wecom' | 'wechat';

const read = <T extends z.ZodTypeAny>(channel: string, result: T, payload: unknown = {}) =>
  invokeContract({ channel, result }, payload);
const mutation = z.object({ instance });
const flow = z.object({ registration });
const qrChannels = {
  feishu: ['messaging.feishu_qr.start', 'messaging.feishu_qr.status', 'messaging.feishu_qr.cancel'],
  wecom: ['messaging.wecom_qr.start', 'messaging.wecom_qr.status', 'messaging.wecom_qr.cancel'],
  wechat: ['messaging.wechat_qr.start', 'messaging.wechat_qr.status', 'messaging.wechat_qr.cancel'],
};
export const im = {
  catalog: () => read('messaging.catalog', z.object({ catalog: z.array(z.object({ platform, available: z.boolean() })) })),
  list: () => read('messaging.list', z.object({ instances: z.array(instance) })),
  draft: (payload: object) => read('messaging.feishu_draft.create', mutation, payload),
  create: (payload: object) => read('messaging.create', mutation, payload),
  update: (instanceId: string, payload: object) => read('messaging.update', mutation, { ...payload, instanceId }),
  enable: (instanceId: string, enabled: boolean) => read('messaging.set_enabled', mutation, { instanceId, enabled }),
  unbind: (instanceId: string) => read('messaging.unbind', mutation, { instanceId }),
  remove: (instanceId: string) => read('messaging.delete', z.object({ deleted: z.literal(true) }), { instanceId }),
  health: (instanceId: string) => read('messaging.health', z.object({ status }), { instanceId }),
  owner: (instanceId: string) => read('messaging.owner_binding_status',
    z.object({ binding: z.object({ expiresAt: z.string() }).nullable() }), { instanceId }),
  start: (kind: Qr, payload: object) => read(qrChannels[kind][0], flow, payload),
  poll: (kind: Qr, flowId: string) => read(qrChannels[kind][1], flow, { flowId }),
  cancel: (kind: Qr, flowId: string) => read(qrChannels[kind][2], flow, { flowId }),
  complete: (flowId: string, wecomBotId: string, wecomBotSecret: string) =>
    read('messaging.wecom_qr.complete', flow, { flowId, wecomBotId, wecomBotSecret }),
  answer: (request_id: string, approved: boolean) =>
    read('messaging.send_confirm_response', z.object({ handled: z.boolean() }), { request_id, approved }),
  routes: () => read('touchpoints.config.get', z.object({ config: routing })),
  save: (config: Routing) => read('touchpoints.config.save', z.object({ config: routing }), { config }),
  test: (instanceId: string) => read('touchpoints.test_card_delivery',
    z.object({ ok: z.literal(true), status: z.literal('sent'), externalDeliveryId: z.string().min(1) }), { instanceId }),
};
