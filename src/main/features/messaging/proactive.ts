/**
 * Shared proactive-messaging service for the Commander paths (Core Agent and
 * Mate Runtime top level).
 *
 * All business functions take `userId` first and never accept arbitrary chat
 * ids, open ids, tokens, or secrets from the model. The model may only pass an
 * instance id (optional when unambiguous), the fixed `target: "self"`, and
 * text. The service re-checks instance state, resolves the configured owner,
 * asks the user for one-time confirmation, then sends through the existing
 * adapter + delivery ledger and waits for the terminal outcome.
 */

import { createLogger } from '../../logger';
import { t } from '../../i18n';
import * as users from '../users';
import * as manager from './manager';
import * as registry from './registry';
import type { MessagingInstanceClient, MessagingInstanceInternal, JsonCompatibleValue } from './types';
import type { TouchpointRouteScene } from '../touchpoints/types';
import { resolveTouchpointInstanceId } from '../touchpoints/config';
import {
  requestSendConfirm,
} from './proactive-confirm';

const log = createLogger('messaging:proactive');

const MAX_PROACTIVE_TEXT_LENGTH = 12_000;

export type ProactiveTargetStatus = 'available' | 'not_connected' | 'owner_missing' | 'disabled';

export interface ProactiveTargetView {
  instance_id: string;
  display_name: string;
  platform: 'feishu_lark' | 'wechat_personal';
  tenant_brand?: string;
  status: ProactiveTargetStatus;
  target: 'self';
  owner_label?: string;
}

export interface ProactiveListResult {
  targets: ProactiveTargetView[];
  available_instance_ids: string[];
}

export type ProactiveErrorCode =
  | 'E_MESSAGING_TARGET_UNAVAILABLE'
  | 'E_MESSAGING_TARGET_AMBIGUOUS'
  | 'E_MESSAGING_OWNER_MISSING'
  | 'E_MESSAGING_INSTANCE_UNAVAILABLE'
  | 'E_MESSAGING_DELIVERY_FAILED'
  | 'E_MESSAGING_INVALID_INPUT';

export type ProactiveSendResult =
  | {
      status: 'sent';
      instance_id: string;
      owner_label?: string;
      text_length: number;
      /** 经 channel-bridge 透传，链路异常时可能缺失（可选）。 */
      attempts?: number;
      delivery_id?: string;
    }
  | { status: 'not_sent'; reason: 'denied' | 'timed_out' | 'aborted' | 'no_renderer' }
  | {
      status: 'error';
      code: ProactiveErrorCode;
      message: string;
      candidates?: string[];
    };

function targetStatus(instance: MessagingInstanceClient): ProactiveTargetStatus {
  if (!instance.enabled) return 'disabled';
  // A missing owner identity is a configuration gap the user can act on, so
  // it outranks the transient runtime state in diagnostics.
  if (!instance.ownerConfigured) return 'owner_missing';
  if (instance.status.kind !== 'connected') return 'not_connected';
  return 'available';
}

/** iLink context tokens expire server-side; proactive sends to the owner are
 * only possible while the account has seen an inbound within this window. */
const WECHAT_PROACTIVE_TOKEN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Wechat-personal extra availability gate. Returns null when the target
 * passes; otherwise the status that explains why it is not sendable:
 * `not_connected` (no live owner peer in the state store) or `owner_missing`
 * (bound owner missing, or the last inbound is older than the 24h token
 * window). The base instance status is computed first and this gate only
 * downgrades it. */
async function wechatTargetGate(uid: string, instance: MessagingInstanceClient): Promise<ProactiveTargetStatus | null> {
  if (instance.platform !== 'wechat_personal') return null;
  // Registration binds the owner, but re-check through the internal view: the
  // gate must never send to an account without a bound owner identity.
  const loaded = await registry.getInstanceWithSecret(uid, instance.id);
  if (!loaded) return 'not_connected';
  const ownerExternalUserId = loaded.instance.ownerExternalUserId || '';
  const ilinkBotId = loaded.secret.ilinkBotId || '';
  if (!ownerExternalUserId) return 'owner_missing';
  if (!ilinkBotId) return 'not_connected';
  const stateStore = await import('./wechat-state-store');
  const fingerprint = stateStore.wechatCredentialFingerprint(ilinkBotId, ownerExternalUserId);
  const state = await stateStore.loadWechatState(uid, instance.id, fingerprint);
  const ownerPeer = state?.peers[ownerExternalUserId];
  if (!ownerPeer) return 'not_connected';
  if (Date.now() - ownerPeer.lastInboundAt > WECHAT_PROACTIVE_TOKEN_WINDOW_MS) return 'owner_missing';
  return null;
}

/** List every Feishu/Lark or WeChat instance of the user with sanitized
 * diagnostics. */
export async function listTargets(uid: string): Promise<ProactiveListResult> {
  const instances = await manager.listInstances(uid);
  const targets: ProactiveTargetView[] = [];
  for (const instance of instances) {
    if (instance.platform !== 'feishu_lark' && instance.platform !== 'wechat_personal') continue;
    const baseStatus = targetStatus(instance);
    // The wechat gate only downgrades an otherwise-available target: disabled
    // or not-connected instances keep their more specific base status.
    const status = baseStatus === 'available'
      ? (await wechatTargetGate(uid, instance)) ?? 'available'
      : baseStatus;
    targets.push({
      instance_id: instance.id,
      display_name: instance.displayName,
      platform: instance.platform,
      ...(instance.feishuTenantBrand ? { tenant_brand: instance.feishuTenantBrand } : {}),
      status,
      target: 'self',
      ...(instance.ownerLabel || instance.ownerMaskedId ? { owner_label: instance.ownerLabel || instance.ownerMaskedId } : {}),
    });
  }
  return {
    targets,
    available_instance_ids: targets.filter((target) => target.status === 'available').map((target) => target.instance_id),
  };
}

function error(code: ProactiveErrorCode, message: string, candidates?: string[]): ProactiveSendResult {
  return { status: 'error', code, message, ...(candidates ? { candidates } : {}) };
}

/** Resolve the send target for a proactive self-send: pick the instance
 * (explicit id or the single available one), validate availability, and
 * resolve the owner open id. Shared by text and file sends. */
async function resolveSelfTarget(
  uid: string,
  instanceId: string | undefined,
  scene: TouchpointRouteScene,
): Promise<
  | { ok: true; chosen: ProactiveTargetView; instance: MessagingInstanceInternal; ownerExternalUserId: string }
  | { ok: false; result: ProactiveSendResult }
> {
  const { targets, available_instance_ids: availableIds } = await listTargets(uid);
  const configuredInstanceId = await resolveTouchpointInstanceId(uid, scene, instanceId);
  let chosen = targets.find((target) => target.instance_id === configuredInstanceId);
  if (configuredInstanceId !== undefined) {
    if (!chosen) {
      return { ok: false, result: error('E_MESSAGING_INSTANCE_UNAVAILABLE', 'unknown messaging instance') };
    }
    if (chosen.status !== 'available') {
      if (chosen.status === 'owner_missing') {
        return { ok: false, result: error('E_MESSAGING_OWNER_MISSING', 'this bot has no owner identity configured') };
      }
      return { ok: false, result: error('E_MESSAGING_INSTANCE_UNAVAILABLE', `this bot is not available (${chosen.status})`) };
    }
  } else {
    if (!availableIds.length) {
      if (!targets.length) {
        return { ok: false, result: error('E_MESSAGING_TARGET_UNAVAILABLE', 'no Feishu/Lark or WeChat bot is configured') };
      }
      if (targets.some((target) => target.status === 'owner_missing')) {
        return { ok: false, result: error('E_MESSAGING_OWNER_MISSING', 'no configured bot has an owner identity') };
      }
      return { ok: false, result: error('E_MESSAGING_INSTANCE_UNAVAILABLE', 'no configured bot is connected') };
    }
    if (availableIds.length > 1) {
      return { ok: false, result: error('E_MESSAGING_TARGET_AMBIGUOUS', 'multiple bots are available; choose instance_id', availableIds) };
    }
    chosen = targets.find((target) => target.instance_id === availableIds[0]);
  }
  if (!chosen) {
    return { ok: false, result: error('E_MESSAGING_INSTANCE_UNAVAILABLE', 'selected bot disappeared') };
  }

  const instance = await registry.getInstance(uid, chosen.instance_id);
  if (!instance?.ownerExternalUserId) {
    return { ok: false, result: error('E_MESSAGING_OWNER_MISSING', 'this bot has no owner identity configured') };
  }
  return { ok: true, chosen, instance, ownerExternalUserId: instance.ownerExternalUserId };
}

interface SendContext {
  cid: string;
  signal?: AbortSignal | null;
  beforeDispatch?: () => Promise<void>;
  /** Read-only check for a caller that pins one destination across multiple sends. */
  isTargetCurrent?: (instance: MessagingInstanceInternal) => boolean;
}

/** Keep the same account activation and target through consent, ledger admission
 * and each adapter attempt. A retry after restart has no in-memory consent. */
async function authorize(
  uid: string,
  resolved: Extract<Awaited<ReturnType<typeof resolveSelfTarget>>, { ok: true }>,
  input: { instance_id?: string; scene?: TouchpointRouteScene },
  opts: SendContext,
  text: string,
  activation: AbortSignal,
) {
  const { chosen, ownerExternalUserId } = resolved;
  const signal = opts.signal ? AbortSignal.any([activation, opts.signal]) : activation;
  if (signal.aborted || users.getActiveUserId() !== uid || opts.isTargetCurrent?.(resolved.instance) === false) return { verdict: 'aborted' } as const;
  const verdict = await requestSendConfirm({
    userId: uid, instanceId: chosen.instance_id, cid: opts.cid,
    instanceName: chosen.display_name,
    ownerLabel: chosen.owner_label || t('messaging.owner_label_self'),
    text, signal,
  });
  if (verdict !== 'approved') return { verdict } as const;
  const current = async () => {
    const now = await resolveSelfTarget(uid, input.instance_id, input.scene || 'external_send');
    return !signal.aborted && users.getActiveUserId() === uid && now.ok
      && now.chosen.instance_id === chosen.instance_id && now.chosen.platform === chosen.platform
      && now.chosen.display_name === chosen.display_name && now.chosen.tenant_brand === chosen.tenant_brand
      && now.chosen.owner_label === chosen.owner_label && now.ownerExternalUserId === ownerExternalUserId
      && opts.isTargetCurrent?.(now.instance) !== false;
  };
  if (!await current()) return { verdict: 'aborted' } as const;
  const verifyConsent = async () => {
    if (!await current()) throw Object.assign(new Error('messaging consent expired'), { code: 'E_MESSAGING_CONSENT_EXPIRED' });
  };
  return { verdict, signal, verifyConsent, beforeDispatch: async () => {
    await opts.beforeDispatch?.();
    await verifyConsent();
  } } as const;
}

/** Confirm and send `text` to the configured owner of one Feishu or WeChat
 * instance. */
export async function sendToSelf(
  uid: string,
  input: { instance_id?: string; target: string; text: string; scene?: TouchpointRouteScene },
  opts: SendContext & { sourceKey: string; card?: Record<string, JsonCompatibleValue> },
): Promise<ProactiveSendResult> {
  if (input.target !== 'self') {
    return error('E_MESSAGING_TARGET_UNAVAILABLE', 'target must be "self"');
  }
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text || text.length > MAX_PROACTIVE_TEXT_LENGTH) {
    return error('E_MESSAGING_INVALID_INPUT', `text is required and at most ${MAX_PROACTIVE_TEXT_LENGTH} characters`);
  }

  const activation = users.activeUserSignal();
  const resolved = await resolveSelfTarget(uid, input.instance_id, input.scene || 'external_send');
  if (resolved.ok === false) return resolved.result;
  const { chosen, ownerExternalUserId } = resolved;

  const consent = await authorize(uid, resolved, input, opts, text, activation);
  if (consent.verdict !== 'approved') return { status: 'not_sent', reason: consent.verdict };

  try {
    // 渠道原生投递：触达是 CogSeed 自身功能，直连 messaging 层的幂等投递
    // 台账（含重试/中止/回执 externalDeliveryId）。（2026-08-26 理清：
    // 此前经 P3394 信封绕路投递，属叙事耦合，渠道功能与协议解耦。）
    const { entry } = await manager.sendProactive(uid, {
      instanceId: chosen.instance_id,
      recipientId: ownerExternalUserId,
      text,
      ...(opts.card ? { card: opts.card } : {}),
      sourceKey: opts.sourceKey,
      beforeDispatch: consent.beforeDispatch,
      signal: consent.signal,
    });
    return {
      status: 'sent',
      instance_id: chosen.instance_id,
      ...(chosen.owner_label ? { owner_label: chosen.owner_label } : {}),
      text_length: text.length,
      ...(typeof entry.attempts === 'number' ? { attempts: entry.attempts } : {}),
      ...(entry.externalDeliveryId ? { delivery_id: entry.externalDeliveryId } : {}),
    };
  } catch (err) {
    // A session abort (turn signal) or an AbortError from the delivery wait
    // cancels the send; the tool must not report it as a delivery failure.
    if (opts.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      log.info('proactive send aborted mid-delivery', { instanceId: chosen.instance_id });
      return { status: 'not_sent', reason: 'aborted' };
    }
    const message = err instanceof Error ? err.message : String(err);
    log.warn('proactive send failed after approval', { instanceId: chosen.instance_id, error: message });
    return error('E_MESSAGING_DELIVERY_FAILED', message);
  }
}

/** Confirm and send a local file to the configured owner of one Feishu or
 * WeChat instance. The confirmation dialog shows the file name as the
 * message text. */
export async function sendFileToSelf(
  uid: string,
  input: { instance_id?: string; file_path: string; file_name?: string; scene?: TouchpointRouteScene },
  opts: SendContext & { sourceKey: string },
): Promise<ProactiveSendResult> {
  const filePath = typeof input.file_path === 'string' && input.file_path.trim() ? input.file_path.trim() : '';
  if (!filePath) {
    return error('E_MESSAGING_INVALID_INPUT', 'file_path is required');
  }
  const fileName = typeof input.file_name === 'string' && input.file_name.trim()
    ? input.file_name.trim().slice(0, 240)
    : filePath.split('/').pop() || 'file';

  const activation = users.activeUserSignal();
  const resolved = await resolveSelfTarget(uid, input.instance_id, input.scene || 'external_send');
  if (resolved.ok === false) return resolved.result;
  const { chosen, ownerExternalUserId } = resolved;

  const text = `[文件] ${fileName}`;
  const consent = await authorize(uid, resolved, input, opts, text, activation);
  if (consent.verdict !== 'approved') return { status: 'not_sent', reason: consent.verdict };

  try {
    const { entry } = await manager.sendProactiveFile(uid, {
      instanceId: chosen.instance_id,
      recipientId: ownerExternalUserId,
      filePath,
      fileName,
      sourceKey: opts.sourceKey,
      beforeDispatch: consent.beforeDispatch,
      verifyConsent: consent.verifyConsent,
      signal: consent.signal,
    });
    return {
      status: 'sent',
      instance_id: chosen.instance_id,
      ...(chosen.owner_label ? { owner_label: chosen.owner_label } : {}),
      text_length: text.length,
      attempts: entry.attempts,
      ...(entry.externalDeliveryId ? { delivery_id: entry.externalDeliveryId } : {}),
    };
  } catch (err) {
    if (opts.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      log.info('proactive file send aborted mid-delivery', { instanceId: chosen.instance_id });
      return { status: 'not_sent', reason: 'aborted' };
    }
    const message = err instanceof Error ? err.message : String(err);
    log.warn('proactive file send failed after approval', { instanceId: chosen.instance_id, error: message });
    return error('E_MESSAGING_DELIVERY_FAILED', message);
  }
}
