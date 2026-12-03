/**
 * Expert signals — storage layer.
 *
 * Append-only daily-rotated jsonl at `<uid>/local/signals/<yyyy-mm-dd>.jsonl`.
 * Sole writer/reader of those files; outer modules must go through
 * `emitSignal` / `querySignals` in `./index.ts`.
 *
 * Writes are fire-and-forget — a disk error logs `warn` and drops the
 * signal (NEVER throws into the caller, which is bus.ts turn-end).
 * Phase 0 has no redaction; phase 2 (consent toggle) will add it.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import { signalsDailyFile, userSignalsDir, userRoot } from '../../paths';
import { createLogger } from '../../logger';
import { getActiveUserId } from '../users';
import { safeId } from '../../storage';

import { Signal, SignalFilter, SignalInput, SignalQueryResult } from './types';

const log = createLogger('expert-signals');

const QUERY_HARD_CAP = 10_000;
const QUERY_DEFAULT_LIMIT = 1000;

/** Build a Signal from input + stamped id/ts. Pure helper exposed so tests
 *  can produce deterministic records without going through emit. */
export function buildSignal(input: SignalInput, ts?: string): Signal {
  return {
    id: `sig_${crypto.randomUUID()}`,
    ts: ts || new Date().toISOString(),
    ...input,
  };
}

/** Append a single signal to today's jsonl. Fire-and-forget; errors are
 *  logged and swallowed. Caller (emit) must not await this — it returns void
 *  to make that obvious. */
export function appendSignal(uid: string, input: SignalInput): void {
  const signal = buildSignal(input);
  const file = signalsDailyFile(uid);
  fsp.mkdir(path.dirname(file), { recursive: true })
    .then(() => fsp.appendFile(file, JSON.stringify(signal) + '\n'))
    .catch((err) => {
      log.warn(`appendSignal failed uid=${uid} type=${input.type}: ${(err as Error).message}`);
    });
}

/** Read signals from one or more daily files and apply the filter. Scans
 *  date range [since, until); without those bounds it falls back to "today
 *  only" to keep memory bounded. */
export async function querySignals(filter: SignalFilter = {}): Promise<Signal[]> {
  return (await querySignalsForUser(filter.uid || getActiveUserId(), filter)).signals;
}

export async function querySignalsForUser(uid: string, filter: SignalFilter = {}): Promise<SignalQueryResult> {
  if (!safeId(uid)) throw new Error('invalid signal query owner');
  // Snapshot caller-owned filters too: neither account changes nor mutations
  // during an awaited file read may change the scope of this query.
  filter = { ...filter, ...(filter.types ? { types: [...filter.types] } : {}) };
  const bounded = Boolean(filter.since && filter.until
    && Number.isFinite(Date.parse(filter.since)) && Number.isFinite(Date.parse(filter.until))
    && Date.parse(filter.since) < Date.parse(filter.until));
  const coverage: SignalQueryResult['coverage'] = { complete: false, bounded, truncated: false, invalidLines: 0, unreadableFiles: 0 };
  const result: SignalQueryResult = { ownerId: uid, signals: [], coverage };
  if ((filter.since && !Number.isFinite(Date.parse(filter.since)))
    || (filter.until && !Number.isFinite(Date.parse(filter.until)))
    || (filter.since && filter.until && Date.parse(filter.since) >= Date.parse(filter.until))) return result;
  const limit = Math.max(1, Math.min(Number.isFinite(filter.limit) ? Math.floor(filter.limit!) || QUERY_DEFAULT_LIMIT : QUERY_DEFAULT_LIMIT, QUERY_HARD_CAP));
  const dates = _datesInRange(filter.since, filter.until);
  const out = result.signals;

  for (const date of dates) {
    const file = signalsDailyFile(uid, date);
    let content: string;
    try { content = await fsp.readFile(file, 'utf8'); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && await genuinelyMissingBucket(uid, file)) continue;
      coverage.unreadableFiles++;
      log.warn(`querySignals read failed file=${file}: ${(err as Error).message}`);
      continue;
    }
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      let sig: Signal;
      try { sig = JSON.parse(line) as Signal; }
      catch { coverage.invalidLines++; continue; }
      if (!isSignalEnvelope(sig)) { coverage.invalidLines++; continue; }
      if (!_matches(sig, filter)) continue;
      // One extra matching row establishes actual truncation. Exactly limit
      // results alone must not label a fully scanned query incomplete.
      if (out.length >= limit) { coverage.truncated = true; return result; }
      out.push(sig);
    }
  }
  coverage.complete = bounded && !coverage.invalidLines && !coverage.unreadableFiles;
  return result;
}

/** readFile's ENOENT can mean a dangling link, not absent history. Inspect
 * only this owner's bucket/ancestors; never recreate or repair storage. */
async function genuinelyMissingBucket(uid: string, file: string): Promise<boolean> {
  const ownerRoot = userRoot(uid);
  for (let current = file; ; current = path.dirname(current)) {
    try {
      const entry = await fsp.lstat(current);
      if (current === file) return false; // Existing bucket could not be read.
      // Resolve an existing ancestor link to distinguish a real directory
      // with a missing child from a dangling/non-directory storage root.
      return entry.isSymbolicLink() ? (await fsp.stat(current)).isDirectory() : entry.isDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      // lstat succeeds on a dangling link; stat fails. Do not mistake the
      // latter for a missing ancestor and continue walking past the damage.
      try { if ((await fsp.lstat(current)).isSymbolicLink()) return false; }
      catch (inspectionError) { if ((inspectionError as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
    }
    if (current === ownerRoot) return true;
  }
}

function isSignalEnvelope(value: unknown): value is Signal {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const sig = value as Signal;
  return typeof sig.id === 'string' && typeof sig.ts === 'string' && Number.isFinite(Date.parse(sig.ts))
    && typeof sig.type === 'string' && typeof sig.source === 'string'
    && typeof sig.cid === 'string' && typeof sig.turn_id === 'string'
    && (sig.aid === null || typeof sig.aid === 'string')
    && Boolean(sig.context_ref) && Array.isArray(sig.context_ref.msg_ids)
    && sig.context_ref.msg_ids.every(id => typeof id === 'string')
    && typeof sig.extractor_version === 'string'
    && (!['skill_invoked', 'skill_advertised', 'skill_ineffective'].includes(sig.type)
      || Boolean(sig.cid.trim() && sig.turn_id.trim() && (sig.aid === null || sig.aid.trim())))
    && (sig.type !== 'skill_invoked' || (typeof sig.delta?.skill_id === 'string' && Boolean(sig.delta.skill_id)));
}

/** List of Date objects for each YYYY-MM-DD in [since, until). When both
 *  unset, returns `[today]` only. When one is set, the missing bound
 *  defaults to today. */
function _datesInRange(since?: string, until?: string): Date[] {
  const today = _atMidnight(new Date());
  if (!since && !until) return [today];
  const start = since ? _atMidnight(new Date(since)) : today;
  const end = until ? _atMidnight(new Date(until)) : today;
  const out: Date[] = [];
  // Step by +36h then re-snap to local midnight. setDate(+1) preserves the
  // local hour, which silently drifts off midnight across historical DST
  // transitions in the host TZ (we saw it skip the most recent day on a
  // zh-CN/Asia machine because Mongolia's pre-1978 +07→+08 shift carried
  // through to today). 36h guarantees we cross any DST gap; _atMidnight
  // re-anchors.
  let d = new Date(start);
  while (d <= end) {
    out.push(new Date(d));
    d = _atMidnight(new Date(d.getTime() + 36 * 3600_000));
  }
  return out;
}

function _atMidnight(d: Date): Date {
  const out = new Date(d);
  out.setHours(0, 0, 0, 0);
  return out;
}

function _matches(sig: Signal, f: SignalFilter): boolean {
  if (f.since && Date.parse(sig.ts) < Date.parse(f.since)) return false;
  if (f.until && Date.parse(sig.ts) >= Date.parse(f.until)) return false;
  if (f.types && f.types.length && !f.types.includes(sig.type)) return false;
  if (f.cid && sig.cid !== f.cid) return false;
  if (f.turn_id && sig.turn_id !== f.turn_id) return false;
  if (f.task_run_id && sig.task_run_id !== f.task_run_id) return false;
  if (f.aid !== undefined && sig.aid !== f.aid) return false;
  return true;
}

/** Test seam: silence the warn log (used by unit tests to suppress IO errors
 *  on tmp dirs they tear down). Default no-op. */
export const _internals = {
  buildSignal, appendSignal,
  ensureDir: (uid: string) => fs.mkdirSync(userSignalsDir(uid), { recursive: true }),
};
