/**
 * Business continuation pre-calls extracted from bus (WP9).
 *
 * These hooks resolve a user's text reply against a pending transcript
 * confirmation before normal dispatch. Ownership of the continuation stays
 * with the existing executor; this module only performs the pre-call.
 * Best-effort by contract: a broken recovery hook must never fail the user's
 * message or grant confirmation authority by itself.
 */

export interface MeetingContinuationInput {
  uid: string;
  cid: string;
  agentId: string;
  taskId: string;
  text: string;
}

export async function restoreMeetingContinuationBeforeDispatch(
  input: MeetingContinuationInput,
  warn: (message: string) => void = () => undefined,
): Promise<void> {
  try {
    const { restoreLegacyGlossaryConfirmation } = await import('../transcript-confirmation-recovery');
    await restoreLegacyGlossaryConfirmation(input.uid, input.cid, input.agentId, input.taskId);
    const { resolveGlossaryTextReply } = await import('../transcript-confirmation');
    resolveGlossaryTextReply(input.uid, {
      cid: input.cid,
      agentId: input.agentId,
      taskId: input.taskId,
      text: String(input.text || '').trim(),
    });
  } catch (err) {
    warn(`transcript confirmation reply hook failed cid=${input.cid}: ${(err as Error).message}`);
  }
}
