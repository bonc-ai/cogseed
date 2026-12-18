export const MESSAGING_PLATFORMS = ['telegram', 'feishu_lark', 'wecom', 'wechat_personal'] as const;
export type MessagingPlatform = (typeof MESSAGING_PLATFORMS)[number];

export const FEISHU_TENANT_BRANDS = ['feishu', 'lark'] as const;
export type FeishuTenantBrand = (typeof FEISHU_TENANT_BRANDS)[number];

// The official long-connection SDK silently declines malformed ids. Validate
// them at configuration time so an enabled instance cannot wait forever.
export const FEISHU_APP_ID_PATTERN = /^cli_[0-9a-fA-F]{16}$/;
export const FEISHU_OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]{1,157}$/;

export type MessagingOwnerIdentitySource = 'qr' | 'manual' | 'auto';

// WeCom assigns bot identifiers and secrets; unlike Feishu app IDs they do
// not have a stable documented prefix. Keep validation structural and leave
// authentication/authorization to the official WebSocket service.
export const WECOM_BOT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const WECOM_BOT_SECRET_PATTERN = /^[^\u0000-\u0020\u007f]{8,512}$/;

export function isValidFeishuAppId(value: string): boolean {
  return FEISHU_APP_ID_PATTERN.test(value);
}

export function isValidFeishuOpenId(value: string): boolean {
  return FEISHU_OPEN_ID_PATTERN.test(value);
}

export function isValidWecomBotId(value: string): boolean {
  return WECOM_BOT_ID_PATTERN.test(value);
}

export function isValidWecomBotSecret(value: string): boolean {
  return WECOM_BOT_SECRET_PATTERN.test(value);
}

export const REPLY_MODES = ['every_message', 'mentions_only', 'commands_only'] as const;
export type ReplyMode = (typeof REPLY_MODES)[number];

/** The Feishu connector renders the only supported rich response mode as an
 * incrementally updated interactive card. Other transports remain text-only. */
export const RESPONSE_MODES = ['text', 'streaming_card'] as const;
export type MessagingResponseMode = (typeof RESPONSE_MODES)[number];

export const INSTANCE_STATUS_KINDS = ['disabled', 'disconnected', 'connecting', 'connected', 'error'] as const;
export type InstanceStatusKind = (typeof INSTANCE_STATUS_KINDS)[number];

export interface WorkspaceScope {
  /**
   * `all` is the explicit UI choice for every workspace. It intentionally
   * routes to a normal, space-free conversation rather than granting a
   * connector access to arbitrary space paths. `default` is retained for
   * existing persisted configuration and has the same space-free routing.
   * `space` scopes inbound routing to a specific space's conversations.
   */
  type: 'default' | 'all' | 'space';
  spaceId?: string;
}

export interface MessagingPolicy {
  replyMode: ReplyMode;
  allowUserIds: string[];
  allowGroupIds: string[];
  requireMentionInGroups: boolean;
  /** 渠道即节点（第三期）发送白名单：允许经 p3394_send 主动发到本渠道
   * 实例的 sender agent_id 列表。undefined = 全放行（现状兼容）；
   * 空数组 = 拒绝所有。速率上限（per-sender 10/min、per-instance
   * 30/min）为硬护栏，不在此配置。 */
  channelBridgeSenderAllowlist?: string[];
}

export interface MessagingInstanceStatus {
  kind: InstanceStatusKind;
  message?: string;
  checkedAt: string;
  connectedAt?: string;
}

export interface MessagingInstance {
  id: string;
  platform: MessagingPlatform;
  feishuTenantBrand?: FeishuTenantBrand;
  displayName: string;
  enabled: boolean;
  responseMode: MessagingResponseMode;
  workspace: WorkspaceScope;
  policy: MessagingPolicy;
  status: MessagingInstanceStatus;
  createdAt: string;
  updatedAt: string;
}

export interface MessagingSecret {
  botToken?: string;
  appId?: string;
  appSecret?: string;
  tenantAccessToken?: string;
  wecomBotId?: string;
  wecomBotSecret?: string;
  /** iLink (personal WeChat) credentials. `ilinkBaseUrl` is the confirmed
   * base URL, validated against the static host whitelist before storage. */
  ilinkBotToken?: string;
  ilinkBaseUrl?: string;
  ilinkBotId?: string;
}

export interface MessagingInstanceInternal extends MessagingInstance {
  /** Main-process-only recipient identity. Never include it in renderer DTOs. */
  ownerExternalUserId?: string;
  ownerExternalUserName?: string;
  ownerIdentitySource?: MessagingOwnerIdentitySource;
}

export interface MessagingInstanceDisk extends MessagingInstanceInternal {
  secretsEnc?: string;
}

export interface MessagingConfigFile {
  version: 1;
  instances: Record<string, MessagingInstanceDisk>;
}

export interface MessagingBinding {
  key: string;
  instanceId: string;
  /**
   * Legacy bindings were keyed only by chat and are never reused for group
   * traffic. New group bindings include the external sender so distinct
   * people in one group cannot share a CogSeed conversation.
   */
  conversationScope: 'direct' | 'group_sender' | 'legacy';
  externalChatId: string;
  externalUserId?: string;
  externalChatTitle?: string;
  /** Resolved display name of the bound peer (direct chats) or group
   *  sender — persisted so title upgrades survive without a fresh API
   *  lookup on the next inbound. */
  externalUserName?: string;
  cid: string;
  /** 空间化后 workspace 绑定写 spaceId；旧记录保留 projectId 兼容读。 */
  spaceId?: string;
  projectId?: string;
  /** Latest inbound platform context for the isolated conversation. */
  replyToMessageId?: string;
  threadId?: string;
  replyInThread?: boolean;
  /** Wechat-personal only: reference to the encrypted context_token snapshot
   * in the wechat state store (carried over from the latest inbound envelope
   * that touched this conversation, mirroring replyToMessageId). The reply
   * for that message must use exactly this token. The reference itself is a
   * random id, never the token; both binding and ledger files are
   * machine-private and are never rendered to the renderer. */
  contextTokenRef?: string;
  /** 渠道任务接续（G0）撤权：非空 ISO 时间 = 该渠道会话已被用户解绑，
   *  入站消息被明确拒绝并引导 /new；/new 的 forceNew 轮换会丢弃旧
   *  binding（连同本标记）重新开始。 */
  unboundedAt?: string;
  /** 跨渠道接续（G2-2）静音：非空 ISO 时间 = 本渠道只进不出（入站正常
   *  处理、楼层/上下文照常参与任务），出站正文/卡片/回执全部抑制——
   *  用于多渠道共享同一任务时按需关闭某一侧的回复，避免双端打扰。 */
  mutedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MessagingBindingsFile {
  version: 1;
  bindings: Record<string, MessagingBinding>;
}

export interface InboundEnvelope {
  platform: MessagingPlatform;
  instanceId: string;
  externalMessageId: string;
  externalChatId: string;
  externalChatTitle?: string;
  externalUserId: string;
  /**
   * Feishu may eventually provide a tenant plus union id. Policy prefers the
   * pair when present and falls back to the stable platform user id (today,
   * Feishu open_id) for compatibility with already-authorized users.
   */
  externalTenantId?: string;
  externalUnionId?: string;
  externalUserName?: string;
  text: string;
  isGroup: boolean;
  mentionPresent: boolean;
  /** Exact serialized mention placeholders for this bot. They let policy
   * remove only the bot address and preserve @mentions to other people. */
  botMentionTokens?: string[];
  /** The external message this response should address, when the platform
   * supports native replies. This is deliberately separate from the chat id:
   * two concurrent messages in one chat must never share a reply target. */
  replyToMessageId?: string;
  threadId?: string;
  /** Preserve a platform thread/topic when replying to the inbound message. */
  replyInThread?: boolean;
  /** Wechat-personal only: reference to the encrypted context_token snapshot
   *  in the wechat state store. The reply for this message must use exactly
   *  this token; it is never the peer's latest token. */
  contextTokenRef?: string;
  /** G-17 多模态：渠道入站消息携带的图片引用（飞书 image_key 等）。
   *  引用式记录（不下载字节）；text 为"[图片]"占位保证路由不丢。
   *  派发时投影进 P3394 信封 parts.image 格子（uri: feishu-image:<key>），
   *  并随台账完成记录持久化（InboundLedgerEntry.imageKeys，上限 9）。 */
  imageKeys?: string[];
  receivedAt: string;
  /** Synthetic feedback event (a reaction on one of our messages), not a
   * real user text message. Skips burst merging and carries the interaction
   * intent of the original message. */
  synthetic?: boolean;
}

export interface InboundLedgerEntry {
  key: string;
  status: 'pending' | 'accepted' | 'rejected' | 'duplicate' | 'failed';
  cid?: string;
  /** Internal group-chat message id created for this inbound event. */
  internalMessageId?: string;
  /** P3394 信封 message_id（翻译官模式投影）：与 key (= inboundKey) 双编号
   * 互查，排障可从渠道事件一路追踪到总线派发。 */
  replyToMessageId?: string;
  threadId?: string;
  replyInThread?: boolean;
  /** G-17 入站图片引用（飞书 image_key）：台账持久化的渠道消息元数据，
   *  与派发信封 parts.image 的 feishu-image:<key> 引用互查（上限 9）。 */
  imageKeys?: string[];
  reason?: string;
  receivedAt: string;
  updatedAt: string;
}

export interface MessagingInboundLedgerFile {
  version: 1;
  entries: Record<string, InboundLedgerEntry>;
}

export interface DeliveryLedgerEntry {
  /** Bus replies must still belong to this exact channel binding on retry. */
  replyBinding?: { key: string; cid: string };
  /** New agent sends require a current host gate on every attempt; missing recovery context never permits delivery. */
  requiresOperationPreflight?: boolean;
  key: string;
  instanceId: string;
  /** The platform id the message is delivered to. Ordinary chat replies use
   * the chat id; proactive self sends use the owner's open id. */
  recipientId: string;
  recipientIdType: 'chat_id' | 'open_id';
  /** Chat context for ordinary replies and reaction reverse lookups. Kept
   * optional because proactive sends never carry a chat id here. */
  externalChatId?: string;
  sourceMessageId: string;
  textHash: string;
  /** Outbound text is kept in the machine-private ledger so a process restart
   * can recover a failed send without reading mutable conversation history. */
  text?: string;
  /** Interactive card payload (Feishu `interactive`) for proactive sends.
   * Text-only sends omit it; restart recovery replays the card JSON verbatim
   * through the adapter's `sendCard` path. */
  card?: Record<string, JsonCompatibleValue>;
  /** Local file to upload and send as a file message (md/doc/pdf/…). Kept as
   * a path reference so restart recovery re-reads the file; adapters without
   * `sendFile` fall back to a text delivery. */
  file?: {
    path: string;
    name: string;
  };
  replyToMessageId?: string;
  threadId?: string;
  replyInThread?: boolean;
  /** Wechat-personal only: reference to the encrypted context_token snapshot
   * in the wechat state store. The reply for this message must use exactly
   * this token; it is never the peer's latest token. */
  contextTokenRef?: string;
  /** Feishu uses this as the API uuid; keeping it stable makes timeout retries
   * idempotent. Other adapters may ignore it. */
  idempotencyKey?: string;
  /** Host-local preparation completed before transport. A2A uses this to
   * avoid appending the same visible message again during restart recovery. */
  localPreparedAt?: string;
  // A cancelled delivery is terminal: it was intentionally suppressed because
  // its runtime was disabled, unbound, or deleted. It must never be retried
  // after the instance is later enabled again.
  status: 'pending' | 'retry_pending' | 'sent' | 'failed' | 'cancelled';
  externalDeliveryId?: string;
  error?: string;
  attempts: number;
  nextAttemptAt?: string;
  updatedAt: string;
}

export interface MessagingDeliveryLedgerFile {
  version: 1;
  entries: Record<string, DeliveryLedgerEntry>;
}

export interface AdapterCallbacks {
  /** Inbound envelope dispatch. The result tells the adapter whether the
   * message was accepted, so it can remove transient UI state (e.g. a
   * processing reaction) when the message is rejected or duplicated. */
  onInbound: (envelope: InboundEnvelope) => Promise<MessagingInboundResult>;
  onStatus: (status: MessagingInstanceStatus) => Promise<void>;
  /** Card button clicks (Feishu interactive cards). Optional: adapters that
   * never send interactive cards leave it unset. */
  onCardAction?: (action: CardActionEnvelope) => Promise<MessagingInboundResult>;
  /** Resolve a previously delivered outbound message by its platform
   * delivery id, or null when it is not ours. Feishu reaction events use
   * this to scope feedback to messages this bot actually sent. */
  resolveDelivery?(externalDeliveryId: string): Promise<DeliveryLedgerEntry | null>;
}

/** A button click on an interactive card (e.g. an approval card). The
 * scanning operator acts as the user; `action` and `payload` come from the
 * button's `value` so the sending card controls its own semantics. */
export interface CardActionEnvelope {
  platform: MessagingPlatform;
  instanceId: string;
  /** The message the card lives on; also the dedup key. */
  externalMessageId: string;
  externalChatId: string;
  externalUserId: string;
  action: string;
  payload: Record<string, JsonCompatibleValue>;
  receivedAt: string;
}

export interface MessagingAdapter {
  readonly platform: MessagingPlatform;
  start(signal: AbortSignal, callbacks: AdapterCallbacks): Promise<void>;
  stop(): Promise<void>;
  checkHealth(): Promise<MessagingInstanceStatus>;
  sendMessage(
    chatId: string,
    text: string,
    signal?: AbortSignal,
    context?: MessagingSendContext,
  ): Promise<{ deliveryId?: string }>;
  /** Upload and send a local file as a file message (md/doc/pdf/…).
   * Optional: adapters without file support leave it unset, and the delivery
   * ledger falls back to text for file entries. */
  sendFile?(
    chatId: string,
    filePath: string,
    fileName?: string,
    signal?: AbortSignal,
    context?: MessagingSendContext,
  ): Promise<{ deliveryId?: string }>;
  /** Download the raw bytes of an inbound message image (G-17 byte path).
   * Optional: adapters whose platform has no retrievable image store leave it
   * unset; inbound images then stay reference-only in the envelope. */
  downloadMessageImage?(messageId: string, fileKey: string): Promise<Buffer>;
}

export interface MessagingCardAdapter extends MessagingAdapter {
  sendCard(
    chatId: string,
    card: Record<string, JsonCompatibleValue>,
    signal?: AbortSignal,
    context?: MessagingSendContext,
  ): Promise<{ deliveryId?: string }>;
  updateCard(
    messageId: string,
    card: Record<string, JsonCompatibleValue>,
    signal?: AbortSignal,
  ): Promise<{ deliveryId?: string }>;
  /** Interactive approval card whose buttons route back through
   * onCardAction (currently Feishu-only). */
  sendApprovalCard?(
    chatId: string,
    approval: {
      wakeId: string;
      title: string;
      description: string;
      allowSession?: boolean;
      allowPermanent?: boolean;
      replyToMessageId?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ deliveryId?: string }>;
}

export type JsonCompatibleValue = string | number | boolean | null | JsonCompatibleValue[] | { [key: string]: JsonCompatibleValue };

export interface MessagingSendContext {
  /** Runtime only. A file upload is not permission to post its result. */
  beforeFilePost?: () => Promise<void>;
  replyToMessageId?: string;
  threadId?: string;
  replyInThread?: boolean;
  /** Wechat-personal only: reference to the encrypted context_token snapshot
   * in the wechat state store. The reply for this message must use exactly
   * this token; it is never the peer's latest token. */
  contextTokenRef?: string;
  idempotencyKey?: string;
  /** Trusted fresh-send recipient type, set only by the messaging service.
   * Ordinary replies stay `chat_id`; proactive self sends use `open_id`. */
  recipientIdType?: 'chat_id' | 'open_id';
}

export interface MessagingAdapterFactory {
  create(instance: MessagingInstance, secret: MessagingSecret, callbacks: AdapterCallbacks): MessagingAdapter;
}

export interface MessagingPlatformCatalogEntry {
  platform: MessagingPlatform | 'wechat_personal';
  displayName: string;
  description: string;
  available: boolean;
  twoWay: boolean;
}

export interface MessagingInstanceClient extends MessagingInstance {
  hasCredentials: boolean;
  ownerConfigured: boolean;
  ownerLabel?: string;
  /** Masked owner open id (e.g. `ou_ab12…cd34`) shown when no name is set;
   * the full id never leaves the main process. */
  ownerMaskedId?: string;
  ownerIdentitySource?: MessagingOwnerIdentitySource;
}

export interface MessagingInboundResult {
  accepted: boolean;
  duplicate: boolean;
  reason?: string;
  cid?: string;
}
