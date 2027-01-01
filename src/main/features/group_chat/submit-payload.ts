/**
 * B1 submission payload identity.
 *
 * The canonical request shape and its fingerprint are shared by the original
 * send path, the durable route pin and contract tests. Keeping this pure module
 * free of storage, locks and routing prevents any one caller from narrowing
 * the identity and silently turning a changed request into a replay.
 */
import { cogSeedRequestFingerprint } from '../cogseed_backend/request-fingerprint';
import type { SendInput } from './index';

export type SubmitPayloadFingerprintInput = Pick<SendInput,
  'exclude_from_learning' | 'cid' | 'text' | 'model_text' | 'attachments' | 'use_selections'
  | 'references' | 'composer_references' | 'recipient_agent_id' | 'recipient_origin' | 'execution_config'
  | 'member_agent_ids' | 'mention_agent_ids' | 'execution_configs'
  | 'recall_projection_card' | 'kstar_review_card' | 'p3394_envelope' | 'routineSubmission' | 'semantic_route'>;

export function submitPayloadForFingerprint(input: SubmitPayloadFingerprintInput): Record<string, unknown> {
  return {
    ...(input.exclude_from_learning === true ? { exclude_from_learning: true } : {}),
    cid: input.cid,
    text: input.text,
    model_text: input.model_text || '',
    attachments: input.attachments || [],
    use_selections: input.use_selections || [],
    references: input.references || [],
    ...(input.composer_references !== undefined ? { composer_references: input.composer_references } : {}),
    recipient_agent_id: input.recipient_agent_id || '',
    recipient_origin: input.recipient_origin || '',
    execution_config: input.execution_config || null,
    member_agent_ids: input.member_agent_ids || [],
    mention_agent_ids: input.mention_agent_ids || [],
    execution_configs: input.execution_configs || null,
    recall_projection_card: input.recall_projection_card || null,
    kstar_review_card: input.kstar_review_card || null,
    p3394_envelope: input.p3394_envelope || null,
    ...(input.routineSubmission ? { routineSubmission: input.routineSubmission } : {}),
    // Only the switched-on route is part of the request identity. Historical
    // (switch-off) claims must keep their original payload hash.
    ...(input.semantic_route === true ? { semantic_route: true } : {}),
  };
}

export function submitPayloadFingerprint(input: SubmitPayloadFingerprintInput): string {
  return cogSeedRequestFingerprint('submit', submitPayloadForFingerprint(input));
}
