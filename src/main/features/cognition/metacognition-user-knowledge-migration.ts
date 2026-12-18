/** 清理元认知文件里已由本体规则承载的重复用户知识。
 *
 *  只删三条有明确本体对应物的重复项（PPT 偏好、bottom-up 偏好、
 *  开发者角色/两套存储表述）；其余自我模型、环境限制、学习策略保留。
 *  先备份原文件再写；本体缺少对应 active 规则时拒绝删除。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { userCloudRoot, userLocalRoot, userMetacognitionMigrationMarkerFile } from '../../paths';
import { nowIso, safeId, writeTextAtomicSync } from '../../storage';
import { loadCognitionStoreSync } from '../cognition_kernel/store';

export const METACOGNITION_MIGRATION_VERSION = 1;

interface RemovalRule {
  id: string;
  pattern: RegExp;
  ontologyRecordId: string;
}

const REMOVALS: RemovalRule[] = [
  {
    id: 'bottom-up-preference',
    pattern: /^[ \t]*-[ \t]*\*\*核心讲解偏好\*\*：.*(?:\r?\n|$)/gm,
    ontologyRecordId: 'rule-cognition-bottom-up-explanation',
  },
  {
    id: 'ppt-preference',
    pattern: /^[ \t]*-[ \t]*WHEN 生成 PPT，ALWAYS 默认完整视觉系统.*(?:\r?\n|$)/gm,
    ontologyRecordId: 'rule-cognition-ppt-visual-design',
  },
  {
    id: 'developer-role-two-homes',
    pattern: /^[ \t]*-[ \t]*用户是 CogSeed 开发者（Zian-Anson）.*(?:\r?\n|$)/gm,
    ontologyRecordId: 'rule-user-ontology-cognition-dev',
  },
];

export interface MetacognitionMigrationReport {
  at: string;
  uid: string;
  dryRun: boolean;
  alreadyMigrated: boolean;
  files: string[];
  removed: Array<{ agentId: string; ruleId: string; line: string }>;
  backupDir?: string;
  errors: string[];
}

export interface MetacognitionMigrationVerification {
  ok: boolean;
  checked: number;
  errors: string[];
}

function agentMetaFiles(uid: string): Array<{ agentId: string; file: string }> {
  const agentsDir = path.join(userCloudRoot(uid), 'agents');
  let names: string[] = [];
  try { names = fs.readdirSync(agentsDir); } catch { return []; }
  const out: Array<{ agentId: string; file: string }> = [];
  for (const agentId of names.sort()) {
    if (!safeId(agentId)) continue;
    const file = path.join(agentsDir, agentId, 'meta', 'LEARNING_STRATEGIES.md');
    if (fs.existsSync(file)) out.push({ agentId, file });
  }
  return out;
}

function requiredOntologyReady(uid: string): string[] {
  const records = loadCognitionStoreSync(uid).ontology?.records ?? {};
  return REMOVALS.flatMap((rule) => {
    const record = records[rule.ontologyRecordId];
    return record?.kind === 'rule' && record.status === 'active'
      ? [] : [`missing active ontology rule: ${rule.ontologyRecordId}`];
  });
}

function plannedRemovals(files: Array<{ agentId: string; file: string }>): Array<{
  agentId: string; file: string; ruleId: string; line: string; next: string;
}> {
  const out: Array<{ agentId: string; file: string; ruleId: string; line: string; next: string }> = [];
  for (const entry of files) {
    const text = fs.readFileSync(entry.file, 'utf8');
    let next = text;
    for (const rule of REMOVALS) {
      const matches = [...next.matchAll(rule.pattern)];
      for (const match of matches) {
        out.push({ agentId: entry.agentId, file: entry.file, ruleId: rule.id, line: String(match[0]).trim(), next });
        next = next.replace(match[0], '');
      }
    }
  }
  return out;
}

function writeMarker(report: MetacognitionMigrationReport): void {
  const file = userMetacognitionMigrationMarkerFile(report.uid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextAtomicSync(file, JSON.stringify({
    version: METACOGNITION_MIGRATION_VERSION,
    at: report.at,
    uid: report.uid,
    files: report.files,
    removed: report.removed,
    ...(report.backupDir ? { backupDir: report.backupDir } : {}),
  }, null, 2) + '\n');
}

export async function migrateMetacognitionUserKnowledge(
  uid: string,
  options: { dryRun: boolean },
): Promise<MetacognitionMigrationReport> {
  if (!safeId(uid)) throw new Error('invalid uid');
  const at = nowIso();
  const marker = userMetacognitionMigrationMarkerFile(uid);
  const files = agentMetaFiles(uid);
  const report: MetacognitionMigrationReport = {
    at, uid, dryRun: options.dryRun, alreadyMigrated: fs.existsSync(marker),
    files: files.map((entry) => entry.agentId), removed: [], errors: [],
  };
  if (report.alreadyMigrated) return report;
  report.errors.push(...requiredOntologyReady(uid));
  if (report.errors.length) return report;
  const planned = plannedRemovals(files);
  report.removed = planned.map(({ agentId, ruleId, line }) => ({ agentId, ruleId, line }));
  if (options.dryRun || !planned.length) {
    if (!options.dryRun) writeMarker(report);
    return report;
  }
  const backupDir = path.join(userLocalRoot(uid), 'migrations', `metacognition-backup-${at.replace(/[:.]/g, '-')}`);
  try {
    for (const entry of files) {
      const dest = path.join(backupDir, entry.agentId, 'LEARNING_STRATEGIES.md');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(entry.file, dest);
    }
    report.backupDir = backupDir;
  } catch (error) {
    report.errors.push(`backup failed: ${(error as Error).message}`);
    return report;
  }
  try {
    for (const file of new Set(planned.map((entry) => entry.file))) {
      const original = fs.readFileSync(file, 'utf8');
      let next = original;
      for (const rule of REMOVALS) next = next.replace(rule.pattern, '');
      if (next !== original) writeTextAtomicSync(file, next);
    }
  } catch (error) {
    report.errors.push(`write failed: ${(error as Error).message}`);
    return report;
  }
  writeMarker(report);
  return report;
}

export function verifyMetacognitionUserKnowledgeMigration(uid: string): MetacognitionMigrationVerification {
  if (!safeId(uid)) throw new Error('invalid uid');
  const errors: string[] = [];
  if (!fs.existsSync(userMetacognitionMigrationMarkerFile(uid))) errors.push('migration marker missing');
  errors.push(...requiredOntologyReady(uid));
  const files = agentMetaFiles(uid);
  for (const entry of files) {
    const text = fs.readFileSync(entry.file, 'utf8');
    for (const rule of REMOVALS) {
      if (rule.pattern.test(text)) errors.push(`duplicate user knowledge remains: ${entry.agentId}/${rule.id}`);
      rule.pattern.lastIndex = 0;
    }
  }
  return { ok: errors.length === 0, checked: files.length, errors };
}
