/**
 * One-shot migration: relocate the connectors registry from `<uid>/local/config/connectors.json`
 * to `<uid>/cloud/config/connectors.json`.
 *
 * Owner (2026-10-09 audit P2-9): the migration has no identity to look up beyond the uid it is
 * handed. Both paths are built from that uid, and the destination is read back by
 * `features/connectors/registry.ts` through `paths.ts::userConnectorsConfigFile(uid)` — the same
 * uid its `_secretOwner(uid)` binds every connector secret to. An earlier revision gated the
 * whole flow on a stub `_oauthUserId()` that always returned null, so the branch below never ran
 * and an upgraded install kept its connectors in `local/config/`, where nothing reads them.
 *
 * Every outcome is logged with its reason. A skip leaves the user looking at an empty connector
 * list, so it must be traceable — "returned false" is not.
 *
 * Failure modes:
 *   - legacy whole-file encrypted local files are no longer migrated; leave the local file
 *     alone, log, return false. User reconnects when they hit a connector card.
 *   - local file is not a registry envelope (`{ connections: {…} }`) → the destination reader
 *     would treat it as an empty registry. Publishing it and then unlinking the original would
 *     destroy the user's only copy, so leave both and log. No stamp: a later build that learns
 *     the older shape must still get a chance to convert it.
 *   - write of current-format plaintext envelope fails → leave both, the next launch retries.
 *   - both succeed → unlink the old file. The cloud file is now authoritative.
 *
 * Idempotent and cheap once stamped, so it is safe to call on every boot. Call site: nothing in
 * this tree invokes it yet (2026-11-23) — see the P2-9 note in the connectors audit.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { userCloudConfigDir, userLocalConfigDir } from '../paths';
import { createLogger } from '../logger';
import * as cryptoVault from './crypto-vault';

const log = createLogger('migrate-connectors');

const OLD_FILENAME = 'connectors.json';
const NEW_FILENAME = 'connectors.json';
const STAMP_FILE = '.migrate-connectors-to-cloud.done';

/** Would the registry actually load this text?
 *
 *  `registry.ts::_readSync` accepts only an object whose `connections` is an object; anything
 *  else falls through to an empty registry without reporting the shape mismatch. Copying such a
 *  payload would make the cloud file authoritative-and-empty and then delete the original. */
function _isRegistryEnvelope(raw: string): boolean {
  try {
    const obj = JSON.parse(raw) as { connections?: unknown } | null;
    return !!obj && typeof obj === 'object' && !!obj.connections && typeof obj.connections === 'object';
  } catch {
    return false;
  }
}

/** Write the idempotency stamp. Best-effort: failing to stamp only costs one re-evaluation. */
function _stamp(cloudDir: string, stamp: string): void {
  try { fs.mkdirSync(cloudDir, { recursive: true }); fs.writeFileSync(stamp, ''); } catch { /* ok */ }
}

export function migrateConnectorsToCloud(uid: string): boolean {
  if (!uid) {
    // No uid ⇒ no owner ⇒ no directory to migrate into. Say it out loud; the old code returned
    // false here (and at the login gate) with nothing in the log to tell the two apart.
    log.info('connectors.json migration skipped — no user id');
    return false;
  }
  const localDir = userLocalConfigDir(uid);
  const cloudDir = userCloudConfigDir(uid);
  const oldPath = path.join(localDir, OLD_FILENAME);
  const newPath = path.join(cloudDir, NEW_FILENAME);
  const stamp = path.join(cloudDir, STAMP_FILE);

  // Already done — stamp file is the cheap idempotency check.
  if (fs.existsSync(stamp)) {
    log.debug('connectors.json migration skipped — already stamped');
    return false;
  }
  // Cloud file already exists but no stamp → still drop the stamp so we don't re-evaluate
  // every launch. (Fresh install or a manual cloud-side push from another device.)
  if (fs.existsSync(newPath)) {
    _stamp(cloudDir, stamp);
    log.info('connectors.json migration skipped — cloud registry already exists and stays authoritative');
    return false;
  }
  // Nothing to migrate.
  if (!fs.existsSync(oldPath)) {
    _stamp(cloudDir, stamp);
    log.info('connectors.json migration skipped — no legacy local registry found');
    return false;
  }

  let plain: string;
  try {
    plain = fs.readFileSync(oldPath, 'utf8');
  } catch (err) {
    log.error(`migrate read failed: ${(err as Error).message} — leaving local file in place`);
    return false;
  }
  const trimmed = plain.trim();
  if (cryptoVault.isEncryptedPayload(trimmed) || !trimmed.startsWith('{')) {
    log.warn('connectors.json legacy whole-file vault migration skipped — reconnect connectors to recreate grants');
    return false;
  }
  if (!_isRegistryEnvelope(trimmed)) {
    log.warn('connectors.json migration skipped — legacy file is not a registry envelope (no `connections` object); left in place rather than published as an empty registry');
    return false;
  }

  try {
    fs.mkdirSync(cloudDir, { recursive: true });
    // Atomic publish: a half-written authoritative cloud file would be read as
    // the connector registry on the next launch (and synced to other devices).
    // Write beside it with the same 0600 mode, then rename into place.
    const tmpPath = `${newPath}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmpPath, plain, { mode: 0o600 });
      fs.renameSync(tmpPath, newPath);
    } catch (err) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
      throw err;
    }
  } catch (err) {
    log.error(`migrate write failed: ${(err as Error).message}`);
    return false;
  }
  try {
    fs.unlinkSync(oldPath);
  } catch (err) {
    // Cloud file written, but old left — non-fatal. The cloud file is authoritative; the
    // stale local file becomes unreachable garbage. Surface to log + continue.
    log.warn(`migrate cleanup (unlink old) failed: ${(err as Error).message}`);
  }
  _stamp(cloudDir, stamp);
  log.info('connectors.json migrated to cloud');
  return true;
}
