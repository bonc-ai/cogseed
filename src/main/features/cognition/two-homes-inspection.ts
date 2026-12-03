/**
 * 两家一致性巡检：核对 SKILL 指针、对象来源、候选血缘与退役家残留。
 * 只产修正候选（不直接改正文）；按 issue key 幂等，重复巡检不重复建候选。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { userCognitionDir, userSkillsDir } from '../../paths';
import { nowIso, safeId, writeTextAtomicSync } from '../../storage';
import { loadCognitionStoreSync } from '../cognition_kernel/store';
import { resolveHome } from '../cognition_kernel/home-aliases';
import { SKILL_REFERENCE_PREFIX } from '../cognition/skill-home';
import { isTerminalCandidate } from '../recall/candidate-service';
import type { RecallCandidateStatus } from '../recall/candidate-service';

export interface TwoHomesInspectionIssue {
  key: string;
  kind: 'skill_reference_missing' | 'skill_reference_version_drift' | 'skill_body_duplicate'
    | 'object_source_missing' | 'candidate_lineage_dangling' | 'retired_home_object' | 'home_registry_invalid'
    | 'asset_store_leftover' | 'object_asset_type_missing';
  severity: 'low' | 'medium' | 'high';
  summary: string;
  detail: string;
}

export interface TwoHomesInspectionResult {
  scanned: { skills: number; objects: number; candidates: number };
  issues: TwoHomesInspectionIssue[];
  candidates: string[];
  errors: string[];
}

/** 手动/夜间入口沿用旧巡检轮次的读法：界面只消费 findings 与 scanned。 */
export interface TwoHomesInspectionRunFinding {
  key: string;
  category: 'duplicate' | 'outdated' | 'conflict';
  assetIds: string[];
  title: string;
  detail: string;
  at: string;
}

export interface TwoHomesInspectionRun {
  id: string;
  trigger: 'manual' | 'nightly';
  scope: { statuses: string[] };
  findings: TwoHomesInspectionRunFinding[];
  scanned: number;
  startedAt: string;
  finishedAt: string;
  errors: string[];
}

function runCategory(kind: TwoHomesInspectionIssue['kind']): TwoHomesInspectionRunFinding['category'] {
  if (kind === 'skill_body_duplicate') return 'duplicate';
  if (kind === 'retired_home_object' || kind === 'asset_store_leftover') return 'outdated';
  return 'conflict';
}

function issueAssetIds(key: string): string[] {
  const index = key.indexOf(':');
  if (index < 0) return [];
  const prefix = key.slice(0, index);
  if (prefix === 'home-registry' || prefix === 'asset-store-leftover') return [];
  const id = key.slice(index + 1).split(':')[0];
  return id ? [id] : [];
}

function issueToRunFinding(row: TwoHomesInspectionIssue, at: string): TwoHomesInspectionRunFinding {
  return {
    key: row.key,
    category: runCategory(row.kind),
    assetIds: issueAssetIds(row.key),
    title: row.summary,
    detail: row.detail,
    at,
  };
}

function toRun(report: InspectionReport): TwoHomesInspectionRun {
  return {
    id: `two-homes:${report.generatedAt}`,
    trigger: report.trigger ?? 'manual',
    scope: { statuses: [] },
    findings: report.issues.filter((row) => row.status === 'open')
      .map((row) => issueToRunFinding(row, row.updatedAt ?? row.createdAt)),
    scanned: report.scanned ?? 0,
    startedAt: report.generatedAt,
    finishedAt: report.generatedAt,
    errors: report.errors ?? [],
  };
}

function candidateKey(issue: TwoHomesInspectionIssue): string {
  return 'inspect-' + createHash('sha256').update(issue.key).digest('hex').slice(0, 20);
}

interface InspectionReportIssue extends TwoHomesInspectionIssue {
  id: string;
  status: 'open' | 'resolved';
  createdAt: string;
  updatedAt?: string;
  resolvedAt?: string;
}

interface InspectionReport {
  schemaVersion: 1;
  ownerId: string;
  generatedAt: string;
  trigger?: 'manual' | 'nightly';
  scanned?: number;
  errors?: string[];
  issues: InspectionReportIssue[];
}

function inspectionReportPath(userId: string): string {
  return path.join(userCognitionDir(userId), 'two-homes-inspection.json');
}

/** 读上一份报告：坏文件或旧格式都当空报告，不让巡检因历史文件失败。 */
export function readTwoHomesInspectionReport(userId: string): InspectionReport | undefined {
  if (!safeId(userId)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(inspectionReportPath(userId), 'utf8')) as Partial<InspectionReport>;
    if (!Array.isArray(parsed.issues)) return undefined;
    const scanned = Number(parsed.scanned);
    return { schemaVersion: 1, ownerId: userId, generatedAt: String(parsed.generatedAt ?? ''),
      ...(parsed.trigger === 'manual' || parsed.trigger === 'nightly' ? { trigger: parsed.trigger } : {}),
      ...(Number.isFinite(scanned) && scanned >= 0 ? { scanned } : {}),
      ...(Array.isArray(parsed.errors) ? { errors: parsed.errors.filter((row): row is string => typeof row === 'string') } : {}),
      issues: parsed.issues.filter((row): row is InspectionReportIssue => !!row && typeof row === 'object'
        && typeof row.id === 'string' && typeof row.key === 'string' && typeof row.summary === 'string') };
  } catch { return undefined; }
}

export function readTwoHomesInspectionRun(userId: string): TwoHomesInspectionRun | undefined {
  const report = readTwoHomesInspectionReport(userId);
  return report ? toRun(report) : undefined;
}

/** 夜间总控台的巡检明细读法：id 前缀与 sweep findingKeys 对齐。 */
export function twoHomesInboxEntries(userId: string): Array<{
  id: string; kind: 'inspection_finding'; title: string;
  findingCategory: TwoHomesInspectionRunFinding['category']; assetIds: string[];
}> {
  const report = readTwoHomesInspectionReport(userId);
  return (report?.issues ?? []).filter((row) => row.status === 'open').map((row) => ({
    id: `inspection:two-homes:${row.key}`,
    kind: 'inspection_finding' as const,
    title: row.summary,
    findingCategory: runCategory(row.kind),
    assetIds: issueAssetIds(row.key),
  }));
}

function skillExists(uid: string, skillId: string): boolean {
  try { return fs.statSync(path.join(userSkillsDir(uid), skillId, 'SKILL.md')).isFile(); } catch { return false; }
}

export async function inspectTwoHomes(
  userId: string,
  options: { signal?: AbortSignal; createCandidates?: boolean; trigger?: 'manual' | 'nightly' } = {},
): Promise<TwoHomesInspectionResult> {
  const result: TwoHomesInspectionResult = {
    scanned: { skills: 0, objects: 0, candidates: 0 },
    issues: [],
    candidates: [],
    errors: [],
  };
  if (!safeId(userId)) { result.errors.push('invalid user'); return result; }
  const doc = loadCognitionStoreSync(userId);
  const compatibility = doc.compatibility;
  const assets = (compatibility?.records['ability-assets'] ?? {}) as Record<string, Record<string, unknown>>;
  const candidates = (compatibility?.records.candidates ?? {}) as Record<string, Record<string, unknown>>;
  const issue = (row: TwoHomesInspectionIssue) => { if (!options.signal?.aborted) result.issues.push(row); };

  if (compatibility?.assetRetirement && Object.keys(assets).length) {
    issue({ key: 'asset-store-leftover', kind: 'asset_store_leftover', severity: 'high',
      summary: '旧资产读口已退休，兼容记录仍有残留', detail: `${Object.keys(assets).length} 条` });
  }

  const homeIds = doc.homes.map((entry) => entry.home);
  if (!homeIds.includes('ontology') || !homeIds.includes('skill') || homeIds.some((home) => resolveHome(home) === 'retired')) {
    issue({ key: 'home-registry', kind: 'home_registry_invalid', severity: 'high', summary: '家注册表不是两家', detail: homeIds.join(',') });
  }

  const references = Object.values(doc.ontology?.records ?? {}).filter((record) => record.kind === 'reference'
    && record.id.startsWith(SKILL_REFERENCE_PREFIX)
    && record.status === 'active');
  const assetExists = (id: string): boolean => Object.hasOwn(doc.objects, id)
    || Object.hasOwn(assets, id)
    || references.some((ref) => ref.kind === 'reference' && ref.targetRecordId === id);
  result.scanned.skills = references.length;
  for (const reference of references) {
    if (reference.kind !== 'reference' || !reference.targetRecordId) continue;
    const skillId = reference.targetRecordId;
    if (!skillExists(userId, skillId)) {
      issue({ key: `skill-ref:${skillId}`, kind: 'skill_reference_missing', severity: 'high',
        summary: `SKILL 指针指向缺失的技能：${skillId}`, detail: `reference=${reference.id}` });
      continue;
    }
    if (reference.versionPolicy === 'pinned' && reference.targetVersion) {
      const assetId = reference.source.kind === 'legacy' ? reference.source.refs?.[0]?.id : undefined;
      const asset = assetId ? assets[assetId] : undefined;
      const object = assetId ? doc.objects[assetId] : undefined;
      const activeVersion = object ? Number(object.activeVersion ?? object.version)
        : asset ? Number(asset.activeVersion ?? asset.version) : undefined;
      if (activeVersion !== undefined && activeVersion !== reference.targetVersion) {
        issue({ key: `skill-version:${skillId}:${reference.targetVersion}`, kind: 'skill_reference_version_drift', severity: 'medium',
          summary: `SKILL 指针版本与实际资产不一致：${skillId}`, detail: `pinned=${reference.targetVersion}; active=${activeVersion}` });
      }
    }
  }

  for (const object of Object.values(doc.objects)) {
    result.scanned.objects++;
    if (resolveHome(object.home) === 'retired') {
      issue({ key: `retired-object:${object.id}`, kind: 'retired_home_object', severity: 'low',
        summary: `退役家仍有对象：${object.id}`, detail: object.home });
      continue;
    }
    // 退休后第一类对象不再有 managedSource；缺 assetType 会让管理面无法
    // 判断它对应哪一类知识。
    if (!object.managedSource && !object.assetType) {
      issue({ key: `object-asset-type:${object.id}`, kind: 'object_asset_type_missing', severity: 'medium',
        summary: `知识条目缺少管理类型：${object.id}`, detail: object.kind });
    }
    if (!object.managedSource?.startsWith('recall:')) continue;
    const assetId = object.managedSource.slice('recall:'.length);
    const asset = assets[assetId];
    if (!asset) {
      issue({ key: `object-source:${object.id}`, kind: 'object_source_missing', severity: 'medium',
        summary: `本体对象来源已消失：${object.id}`, detail: `asset=${assetId}` });
      continue;
    }
    if (compatibility?.twoHomes && (String(asset.type) === 'template' || String(asset.type) === 'skill_method')) {
      issue({ key: `skill-body-duplicate:${object.id}`, kind: 'skill_body_duplicate', severity: 'high',
        summary: `SKILL 正文仍在本体对象里：${object.id}`, detail: `type=${String(asset.type)}` });
    }
  }

  for (const [id, candidate] of Object.entries(candidates)) {
    result.scanned.candidates++;
    // 已终态候选（integrated/ignored/rejected/expired）的血缘指向是历史
    // 账本：旧资产退役后悬空属预期，不是待办。曾因此每轮重复上报 8 条
    // "晋升/改进对象不存在"，审批面永远清不掉。
    if (isTerminalCandidate(String(candidate.status ?? '') as RecallCandidateStatus)) continue;
    const mergedInto = typeof candidate.mergedInto === 'string' ? candidate.mergedInto : '';
    if (mergedInto && !Object.hasOwn(candidates, mergedInto)) {
      issue({ key: `candidate-merge:${id}`, kind: 'candidate_lineage_dangling', severity: 'medium',
        summary: `候选取代链断裂：${id}`, detail: `mergedInto=${mergedInto}` });
    }
    const targetAssetId = typeof candidate.targetAssetId === 'string' ? candidate.targetAssetId : '';
    if (targetAssetId && !assetExists(targetAssetId)) {
      issue({ key: `candidate-target:${id}`, kind: 'candidate_lineage_dangling', severity: 'medium',
        summary: `候选改进对象不存在：${id}`, detail: `targetAssetId=${targetAssetId}` });
    }
    const promotedAssetId = typeof candidate.promotedAssetId === 'string' ? candidate.promotedAssetId : '';
    if (promotedAssetId && !assetExists(promotedAssetId)) {
      issue({ key: `candidate-promoted:${id}`, kind: 'candidate_lineage_dangling', severity: 'medium',
        summary: `候选晋升去向不存在：${id}`, detail: `promotedAssetId=${promotedAssetId}` });
    }
  }

  // 被中断的巡检不覆盖上一份完整报告，也不建半套候选：部分结果当结论会
  // 把「没扫到」误记成「已修好」。
  if (options.signal?.aborted) {
    result.errors.push('inspection aborted; report and candidates unchanged');
    return result;
  }

  const previous = readTwoHomesInspectionReport(userId);
  const at = nowIso();
  const currentKeys = new Set(result.issues.map((row) => row.key));
  const openRows: InspectionReportIssue[] = result.issues.map((row) => {
    const id = candidateKey(row);
    const prior = previous?.issues.find((entry) => entry.key === row.key);
    return { id, ...row, status: 'open', createdAt: prior?.createdAt ?? at, updatedAt: at };
  });
  // 本轮不再出现的 issue 标 resolved 并保留历史：只覆盖会丢掉「修好了什么」，
  // 界面也无从判断一条建议是否已经处理完。
  const resolvedRows: InspectionReportIssue[] = (previous?.issues ?? [])
    .filter((entry) => !currentKeys.has(entry.key) && entry.status !== 'resolved')
    .map((entry) => ({ ...entry, status: 'resolved', resolvedAt: at, updatedAt: at }));
  const rows = [...openRows, ...resolvedRows].slice(0, 500);

  try {
    fs.mkdirSync(path.dirname(inspectionReportPath(userId)), { recursive: true });
    writeTextAtomicSync(inspectionReportPath(userId), JSON.stringify({
      schemaVersion: 1, ownerId: userId, generatedAt: at,
      trigger: options.trigger ?? 'manual',
      scanned: result.scanned.skills + result.scanned.objects,
      ...(result.errors.length ? { errors: result.errors } : {}),
      issues: rows,
    }, null, 2) + '\n');
  } catch (error) {
    result.errors.push(`inspection report write failed: ${(error as Error).message}`);
  }

  // 旧资产生产契约已下线：巡检只报告，不再生成 cognition/joint 修正候选。
  return result;
}

/** 手动/夜间入口的轮次结果：把两家问题映射成界面原有 findings 读法。 */
export async function runTwoHomesInspection(
  userId: string,
  options: { signal?: AbortSignal; trigger?: 'manual' | 'nightly' } = {},
): Promise<TwoHomesInspectionRun> {
  const trigger = options.trigger ?? 'manual';
  const startedAt = nowIso();
  const result = await inspectTwoHomes(userId, { ...(options.signal ? { signal: options.signal } : {}), trigger });
  const finishedAt = nowIso();
  return {
    id: `two-homes:${startedAt}`,
    trigger,
    scope: { statuses: [] },
    findings: result.issues.map((issue) => issueToRunFinding(issue, finishedAt)),
    scanned: result.scanned.skills + result.scanned.objects,
    startedAt,
    finishedAt,
    errors: result.errors,
  };
}
