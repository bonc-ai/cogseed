import * as fs from 'node:fs';
import * as path from 'node:path';

import { userMarketplaceSkillDir, userSystemSkillDir } from '../../paths';
import { installedVersionOf, isContentDisabled } from '../marketplace/installed-version';
import { compareMarketplaceSemver } from '../marketplace-update-policy';
import { parseSkillFrontmatter, readSkillForkedFromForUser } from '../skills';
import { readPackagedSystemSkillUpdateAt } from '../system_skills';

export interface CognitionSkillForkInfo {
  forkedFrom: {
    contentId: string;
    version: string;
    source: 'marketplace' | 'system';
    originalName: string;
  };
  upstreamPending?: { fromVersion: string; toVersion: string };
  treeDir: string;
}

export function readCognitionSkillForkInfo(userId: string, skillId: string): CognitionSkillForkInfo | null {
  const forked = readSkillForkedFromForUser(userId, skillId);
  if (!forked) return null;
  const source: 'marketplace' | 'system' = forked.source === 'system' ? 'system' : 'marketplace';
  const treeDir = source === 'system'
    ? userSystemSkillDir(userId, forked.content_id)
    : userMarketplaceSkillDir(userId, forked.content_id);

  let originalName = '';
  try {
    originalName = String(parseSkillFrontmatter(fs.readFileSync(path.join(treeDir, 'SKILL.md'), 'utf8')).name || '').trim();
  } catch {
    originalName = '';
  }

  let pending: { fromVersion: string; toVersion: string } | undefined;
  if (source === 'system') {
    const upstreamAt = readPackagedSystemSkillUpdateAt(forked.content_id);
    if (upstreamAt && upstreamAt !== forked.version) pending = { fromVersion: forked.version, toVersion: upstreamAt };
  } else {
    const installed = installedVersionOf(userId, forked.content_id);
    if (installed && compareMarketplaceSemver(forked.version, installed) < 0 && !isContentDisabled(userId, forked.content_id)) {
      pending = { fromVersion: forked.version, toVersion: installed };
    }
  }

  return {
    forkedFrom: { contentId: forked.content_id, version: forked.version, source, originalName },
    ...(pending ? { upstreamPending: pending } : {}),
    treeDir,
  };
}