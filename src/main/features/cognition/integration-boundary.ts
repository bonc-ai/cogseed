export interface KstarAdmissionContext {
  /** 只有 KSTAR 结晶单入口可以申请放行；其他调用方一律拒绝。 */
  entry: 'kstar-crystallization' | 'other';
  episodeExists: boolean;
  /** 至少有一条可核验预期（行动前快照）或证据引用。 */
  forecastOrEvidence: boolean;
  /** 来源 epoch 与当前任务一致（由调用方核验后传入）。 */
  epochOk: boolean;
}

export type KstarAdmissionDecision = { allowed: true } | { allowed: false; reason: string };

export function admitKstarCandidate(
  input: {
    learningProvenance?: { episodeId?: string; forecastId?: string };
    sourceRefs?: readonly { kind?: string; id?: string }[];
    evidenceRefs?: readonly { kind?: string; id?: string }[];
  },
  context: KstarAdmissionContext,
): KstarAdmissionDecision {
  if (context.entry !== 'kstar-crystallization') return { allowed: false, reason: 'kstar sources only enter through crystallization' };
  if (!context.episodeExists) return { allowed: false, reason: 'kstar episode not found' };
  if (!input.learningProvenance?.episodeId) return { allowed: false, reason: 'missing kstar learning provenance' };
  if (!context.forecastOrEvidence) return { allowed: false, reason: 'missing forecast or evidence' };
  if (!context.epochOk) return { allowed: false, reason: 'kstar source epoch mismatch' };
  return { allowed: true };
}

export function isKstarCognitionSource(input: {
  sourceRefs?: readonly { kind?: string; subtype?: string; id?: string }[];
  evidenceRefs?: readonly { kind?: string; subtype?: string; id?: string }[];
  learningProvenance?: unknown;
  learningSignal?: { source?: string };
  kstarProvenance?: unknown;
}): boolean {
  if (input.kstarProvenance) return true;
  return !!input.learningProvenance || ['review', 'preference_scan'].includes(input.learningSignal?.source || '')
    || [...(input.sourceRefs || []), ...(input.evidenceRefs || [])].some(ref => ref.kind === 'kstar'
      || ref.subtype === 'kstar' || /^(?:kse|kstar|episode|requirement|task-aggregate)[-:]/i.test(ref.id || ''));
}
