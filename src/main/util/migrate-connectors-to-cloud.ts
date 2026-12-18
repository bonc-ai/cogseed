/** Compatibility marker for old connector registries. This build has no
 * account migration authority. Never decrypt, copy or remove a local file. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { safeId } from '../storage';
import { userCloudConfigDir, userLocalConfigDir } from '../paths';

export function migrateConnectorsToCloud(uid: string): boolean {
  if (!safeId(uid)) return false;
  const cloud = userCloudConfigDir(uid);
  const stamp = path.join(cloud, '.migrate-connectors-to-cloud.done');
  if (fs.existsSync(stamp)) return false;
  if (!fs.existsSync(path.join(cloud, 'connectors.json'))
      && fs.existsSync(path.join(userLocalConfigDir(uid), 'connectors.json'))) return false;

  try {
    fs.mkdirSync(cloud, { recursive: true });
    fs.writeFileSync(stamp, '', { flag: 'wx' });
  } catch {
    // Existing stamps are final. Failed writes leave the check retryable.
  }
  return false;
}
