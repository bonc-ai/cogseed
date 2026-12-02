/** Neutral host-owned Result Store receipt. Completeness describes the stored
 * tool-delivered bytes, never business coverage or successful execution. */
export interface PersistedOutput {
  path: string;
  size: number;
  ref: string;
  /** SHA-256 of the stored UTF-8 body, independent of the tool-salted ref. */
  sourceVersion?: string;
  sourceStatus?: 'complete' | 'incomplete' | 'unknown';
}
