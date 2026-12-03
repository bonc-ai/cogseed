import type { FileReadEvidence, ToolResult } from '../tools/base.js';

/** Bounded run-local coverage of delivered source snapshots. Never evict: eviction
 * would let a cycling reader earn progress for old ranges again. At capacity,
 * untrackable reads conservatively receive no progress credit. */
export class FileReadProgress {
  private readonly snapshots = new Map<string, { total: number; ranges: Array<[number, number]> }>();
  private rangeCount = 0;

  /** Clear remembered coverage after context compaction folds or prunes earlier
   *  read_file results out of the model view, so deliberate re-reads in the new
   *  compaction epoch earn progress again while same-epoch replay stays blocked. */
  resetForCompaction(): void {
    this.snapshots.clear();
    this.rangeCount = 0;
  }

  observe(result: ToolResult): boolean {
    if (result.isError || result.persistedOutput || result.streamedOutput || result.execution) return false;
    const e: FileReadEvidence | undefined = result.fileRead;
    if (!e || !e.sourceId || !/^sha256:[a-f0-9]{64}$/.test(e.sourceHash)
      || ![e.totalChars, e.charStart, e.charEnd].every(Number.isSafeInteger)
      || e.charStart < 0 || e.charEnd <= e.charStart || e.charEnd > e.totalChars) return false;
    const key = JSON.stringify([e.sourceId, e.sourceHash]);
    let snapshot = this.snapshots.get(key);
    if (!snapshot) {
      if (this.snapshots.size >= 128 || this.rangeCount >= 2048) return false;
      snapshot = { total: e.totalChars, ranges: [] };
      this.snapshots.set(key, snapshot);
    }
    if (snapshot.total !== e.totalChars) return false;
    if (snapshot.ranges.some(([start, end]) => start <= e.charStart && end >= e.charEnd)) return false;
    let start = e.charStart;
    let end = e.charEnd;
    const keep: Array<[number, number]> = [];
    for (const range of snapshot.ranges) {
      if (range[1] < start || range[0] > end) keep.push(range);
      else { start = Math.min(start, range[0]); end = Math.max(end, range[1]); }
    }
    if (this.rangeCount - snapshot.ranges.length + keep.length + 1 > 2048) return false;
    this.rangeCount += keep.length + 1 - snapshot.ranges.length;
    snapshot.ranges = [...keep, [start, end] as [number, number]].sort((a, b) => a[0] - b[0]);
    return true;
  }
}
