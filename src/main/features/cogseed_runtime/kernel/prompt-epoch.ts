/** One durable observation generation shared with future compaction snapshots.
 * Raw cursor counts ALL turn records. A control proves the prefix before itself.
 * losses are cumulative lower bounds on retained observation characters, so a
 * previously truncated row does not reset the ledger on every ordinary append.
 */
import { validCheckpointReplacement, type RuntimeCheckpointReplacement } from './prompt-transcript';
import { rawPromptSourceDigest } from './prompt-checkpoint';
import type { NativeRuntimeTurnRecord } from './session-store';
/** Projection receipt only: never grants access or replaces live source checks. */
export interface PromptProjectionReceipt { rendererVersion: number; throughRawRecord: number; omittedRawIndices: readonly number[]; invalidatedRawIndices?: readonly number[] }
export interface ProjectionLoss { rawIndex: number; retainedChars: number }
export interface ProjectionControl { version: 1; epoch: number; parentEpoch: number; reason: string; scopeHash: string; throughRawRecord: number; sourceDigest: string; losses: ProjectionLoss[]; projection?: PromptProjectionReceipt; replacement?: RuntimeCheckpointReplacement }
export interface PromptEpochState { epoch: number; losses: ProjectionLoss[]; invalid?: boolean; scopeHash?: string; projection?: PromptProjectionReceipt; replacement?: RuntimeCheckpointReplacement }
export function restorePromptEpoch(rows: readonly NativeRuntimeTurnRecord[], onVerifiedControl?: (control: ProjectionControl, recoveringInvalidPrefix: boolean) => void): PromptEpochState {
  let state: PromptEpochState = { epoch: 0, losses: [], invalid: false };
  rows.forEach((row, index) => {
    const c = row.projection_control;
    if (!c) return;
    if (row.role !== 'system' || row.content !== '' || row.prompt_block || row.control || c.version !== 1 || c.parentEpoch !== state.epoch
      || c.epoch !== state.epoch + 1 || c.throughRawRecord !== index
      || !/^[a-f0-9]{64}$/.test(c.scopeHash) || typeof c.reason !== 'string'
      || c.sourceDigest !== rawPromptSourceDigest(rows.slice(0, index))
      || (c.projection !== undefined && (!c.projection || typeof c.projection !== 'object' || !Number.isSafeInteger(c.projection.rendererVersion) || c.projection.rendererVersion <= 0
        || !Number.isSafeInteger(c.projection.throughRawRecord) || c.projection.throughRawRecord < 0 || c.projection.throughRawRecord > index
        || !Array.isArray(c.projection.omittedRawIndices) || !c.projection.omittedRawIndices.every((id, n, ids) =>
          Number.isSafeInteger(id) && id >= 0 && id < c.projection!.throughRawRecord && (n === 0 || id > ids[n - 1]))))
      || (c.replacement !== undefined && (!validCheckpointReplacement(c.replacement)
        || c.replacement.coverage.throughRawRecord > index || c.replacement.coverage.scopeHash !== c.scopeHash
        || c.replacement.coverage.sourceDigest !== rawPromptSourceDigest(rows.slice(0, c.replacement.coverage.throughRawRecord))))
      || (c.projection?.invalidatedRawIndices !== undefined && (!Array.isArray(c.projection.invalidatedRawIndices)
        || !c.projection.invalidatedRawIndices.every((id, n, ids) => Number.isSafeInteger(id) && id >= 0 && id < index && (n === 0 || id > ids[n - 1]))))
      || !Array.isArray(c.losses) || !c.losses.every(loss => Number.isSafeInteger(loss.rawIndex)
        && loss.rawIndex >= 0 && loss.rawIndex < index && Number.isSafeInteger(loss.retainedChars) && loss.retainedChars >= 0)) {
      state.invalid = true; return;
    }
    onVerifiedControl?.(c, state.invalid === true);
    state = { ...(c.replacement ? { replacement: c.replacement } : {}), epoch: c.epoch, losses: c.losses, scopeHash: c.scopeHash, invalid: false, ...(c.projection ? { projection: c.projection } : state.projection ? { projection: state.projection } : {}) };
  });
  return state;
}
export function hasNewProjectionLoss(state: PromptEpochState, losses: readonly ProjectionLoss[]): boolean {
  return losses.some(loss => loss.retainedChars < (state.losses.find(old => old.rawIndex === loss.rawIndex)?.retainedChars ?? Infinity));
}
export function buildProjectionControl(rows: readonly NativeRuntimeTurnRecord[], state: PromptEpochState, input: { reason: string; scopeHash: string; losses: readonly ProjectionLoss[]; projection?: PromptProjectionReceipt; replacement?: RuntimeCheckpointReplacement | null }): ProjectionControl {
  const losses = new Map(state.losses.map(loss => [loss.rawIndex, loss.retainedChars]));
  for (const loss of input.losses) losses.set(loss.rawIndex, Math.min(losses.get(loss.rawIndex) ?? Infinity, loss.retainedChars));
  return { version: 1, epoch: state.epoch + 1, parentEpoch: state.epoch, reason: input.reason,
    scopeHash: input.scopeHash, throughRawRecord: rows.length, sourceDigest: rawPromptSourceDigest(rows),
    ...((input.projection ?? state.projection) ? { projection: input.projection ?? state.projection } : {}),
    ...((input.replacement === undefined ? state.replacement : input.replacement) ? { replacement: input.replacement ?? state.replacement } : {}),
    losses: [...losses].sort(([a], [b]) => a - b).map(([rawIndex, retainedChars]) => ({ rawIndex, retainedChars })) };
}
