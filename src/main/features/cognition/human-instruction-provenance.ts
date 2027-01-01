/** Host-verified human instruction provenance utilities. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { t } from '../../i18n';
import { readJsonl } from '../../storage';
import { conversationMessageReadFile } from '../../util/project-layout';
import { isCognitionSourceEnabled } from './source-control';
import { cognitionMessageSourceId } from './source-catalog';
import { normalizeCognitionSourceRefsForWrite } from './source-service';
import type { GroupMessage } from '../group_chat/visibility';

const id = z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/);
export const humanInstructionProvenanceSchema = z.object({
  schemaVersion: z.literal(1),
  pipeline: z.literal('human_instruction'),
  ownerId: id,
  requestId: id,
  candidateId: id,
  cid: id,
  sourceMessageId: id,
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  contractHash: z.string().regex(/^[a-f0-9]{64}$/),
  interactionId: id,
  decisionId: z.string().regex(/^rd_[A-Za-z0-9_-]{8,64}$/),
  confirmedAt: z.string().datetime({ offset: true }),
}).strict();
export type HumanInstructionProvenance = z.infer<typeof humanInstructionProvenanceSchema>;

const permits = new AsyncLocalStorage<{ uid: string; proof: HumanInstructionProvenance; active: boolean }>();

const canonical = (value: unknown): unknown => Array.isArray(value)
  ? value.map(canonical)
  : value && typeof value === 'object'
    ? Object.fromEntries(
        Object.entries(value)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, canonical(v)]),
      )
    : value;

export const humanInstructionDigest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

export function normalizeHumanInstructionProvenance(value: unknown): HumanInstructionProvenance | undefined {
  return value === undefined ? undefined : humanInstructionProvenanceSchema.parse(value);
}

export async function readHumanInstructionSource(userId: string, cid: string, messageId: string): Promise<GroupMessage> {
  id.parse(userId);
  id.parse(cid);
  id.parse(messageId);
  const refs = normalizeCognitionSourceRefsForWrite([
    { kind: 'conversation', subtype: 'session', id: cid },
    { kind: 'conversation', subtype: 'message', id: cognitionMessageSourceId(cid, messageId) },
  ]);
  for (const ref of refs) {
    if (!(await isCognitionSourceEnabled(userId, ref))) throw new Error(t('cognition.create.source_unavailable'));
  }
  const rows = (await readJsonl<GroupMessage>(conversationMessageReadFile(userId, cid), 0))
    .filter((row) => row.id === messageId);
  if (
    rows.length !== 1
    || rows[0].from !== 'user'
    || rows[0].deleted_at
    || (rows[0] as { origin_auto_task_id?: unknown }).origin_auto_task_id
    || typeof rows[0].text !== 'string'
    || !rows[0].text.trim()
  ) {
    throw new Error(t('cognition.create.source_unavailable'));
  }
  return rows[0];
}

export async function withHumanInstructionCreation<T>(
  userId: string,
  proof: HumanInstructionProvenance,
  work: () => Promise<T>,
): Promise<T> {
  humanInstructionProvenanceSchema.parse(proof);
  if (proof.ownerId !== userId) throw new Error(t('cognition.create.invalid_decision'));
  const permit = { uid: userId, proof, active: true };
  try {
    return await permits.run(permit, work);
  } finally {
    permit.active = false;
  }
}
