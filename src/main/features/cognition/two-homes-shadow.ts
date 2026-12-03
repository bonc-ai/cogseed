/**
 * 两家迁移影子读：迁移前后逐条比对 7 assets + 9 candidates。
 * 只读；不修改任何数据。零差异 = added/updated/removed 全 0 且无校验错误。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { userCloudRoot, userSkillsDir } from '../../paths';
import { loadCognitionStoreSync } from '../cognition_kernel/store';
import { resolveHome } from '../cognition_kernel/home-aliases';
import type { CognitionObject } from '../cognition_kernel/object-model';
import type { TwoHomesMigrationBaseline } from './two-homes-migration';
import { splitSkillMdBody, templateSkillSlug } from './two-homes-migration';
import { SKILLS_MODULE_ID, SKILL_REFERENCE_PREFIX } from './skill-home';

export interface TwoHomesShadowCheck {
  kind: 'asset' | 'candidate' | 'home' | 'ontology_record';
  id: string;
  status: 'unchanged' | 'updated' | 'removed' | 'added' | 'error';
  detail?: string;
}

export interface TwoHomesShadowReport {
  at: string;
  uid: string;
  baselineAt?: string;
  totals: { assets: number; candidates: number; checks: number };
  differences: { added: number; updated: number; removed: number; unchanged: number };
  checks: TwoHomesShadowCheck[];
  errors: string[];
  zeroDiff: boolean;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function objectFields(object: CognitionObject): Record<string, unknown> {
  return {
    id: object.id,
    kind: object.kind,
    home: object.home,
    title: object.title,
    statement: object.statement,
    origin: object.origin,
    status: object.status,
    version: object.version,
    createdAt: object.createdAt,
    updatedAt: object.updatedAt,
    groupId: object.groupId,
    fieldName: object.fieldName,
    bundleKind: object.bundleKind,
    scope: object.scope,
    deletedAt: object.deletedAt,
    mergedIntoId: object.mergedIntoId,
    managedSource: object.managedSource,
  };
}

export function shadowCompareTwoHomes(
  uid: string,
  baseline: TwoHomesMigrationBaseline,
): TwoHomesShadowReport {
  const doc = loadCognitionStoreSync(uid);
  const c = doc.compatibility;
  const report: TwoHomesShadowReport = {
    at: new Date().toISOString(),
    uid,
    baselineAt: baseline.at,
    totals: { assets: Object.keys(baseline.assets).length, candidates: Object.keys(baseline.candidates).length, checks: 0 },
    differences: { added: 0, updated: 0, removed: 0, unchanged: 0 },
    checks: [],
    errors: [],
    zeroDiff: false,
  };
  if (!c) { report.errors.push('missing compatibility state'); return report; }
  if (!c.twoHomes) { report.errors.push('twoHomes marker missing'); return report; }

  const record = (check: TwoHomesShadowCheck): void => {
    report.totals.checks++;
    report.checks.push(check);
    if (check.status === 'unchanged') report.differences.unchanged++;
    else if (check.status === 'updated') report.differences.updated++;
    else if (check.status === 'removed') report.differences.removed++;
    else if (check.status === 'added') report.differences.added++;
    else if (check.status === 'error') report.errors.push(`${check.kind}:${check.id}: ${check.detail ?? 'error'}`);
  };

  const currentAssets = (c.records['ability-assets'] ?? {}) as Record<string, Record<string, unknown>>;
  const currentCandidates = (c.records.candidates ?? {}) as Record<string, Record<string, unknown>>;
  const assetsRetired = Boolean(c.assetRetirement);

  for (const [id, asset] of Object.entries(baseline.assets)) {
    if (assetsRetired) {
      // 旧库读口退休后：模板看 SKILL 包与指针，其余看第一类对象；
      // 不再要求兼容记录还在。
      const type = String(asset.type);
      if (type === 'template' || type === 'skill_method') {
        const slug = templateSkillSlug(asset);
        const skillFile = path.join(userSkillsDir(uid), slug, 'SKILL.md');
        if (!fs.existsSync(skillFile)) { record({ kind: 'asset', id, status: 'error', detail: `SKILL.md missing: ${slug}` }); continue; }
        const body = splitSkillMdBody(fs.readFileSync(skillFile, 'utf8'));
        const expectedBody = String(asset.statement ?? '').replace(/^\n+/, '');
        if (!body.includes(expectedBody)) { record({ kind: 'asset', id, status: 'error', detail: 'original template body not preserved verbatim' }); continue; }
        const ref = doc.ontology?.records[`ref-skill-${slug}`];
        if (!ref || ref.kind !== 'reference' || ref.targetRecordId !== slug) {
          record({ kind: 'asset', id, status: 'error', detail: 'skill reference missing' });
          continue;
        }
        if (Object.hasOwn(doc.objects, id)) { record({ kind: 'asset', id, status: 'error', detail: 'skill body still present in objects' }); continue; }
        record({ kind: 'asset', id, status: 'unchanged' });
        continue;
      }
      const object = doc.objects[id];
      if (!object) { record({ kind: 'asset', id, status: 'removed', detail: 'object missing' }); continue; }
      // Retirement preserves the selected body/active pointer separately from
      // the latest history counter used by the public object adapter.
      const expectedVersion = Number(asset.version);
      const expectedActiveVersion = String(asset.activeVersion ?? asset.version);
      if (object.title !== String(asset.title ?? '') || object.statement !== String(asset.statement ?? '')
        || Number(object.version) !== expectedVersion
        || String(object.activeVersion ?? object.version) !== expectedActiveVersion || object.assetType !== type
        || String(object.scope ?? '') !== String(asset.scope ?? '')) {
        record({ kind: 'asset', id, status: 'updated', detail: 'object differs from retired asset' });
        continue;
      }
      record({ kind: 'asset', id, status: 'unchanged' });
      continue;
    }
    const currentRecord = currentAssets[id];
    if (!currentRecord) { record({ kind: 'asset', id, status: 'removed', detail: 'compatibility record missing' }); continue; }
    const recordUnchanged = sameJson(asset, currentRecord);
    if (!recordUnchanged) {
      record({ kind: 'asset', id, status: 'updated', detail: 'compatibility record changed' });
      continue;
    }
    const type = String(asset.type);
    if (type === 'template' || type === 'skill_method') {
      const slug = templateSkillSlug(asset);
      const skillFile = path.join(userSkillsDir(uid), slug, 'SKILL.md');
      if (!fs.existsSync(skillFile)) { record({ kind: 'asset', id, status: 'error', detail: `SKILL.md missing: ${slug}` }); continue; }
      const body = splitSkillMdBody(fs.readFileSync(skillFile, 'utf8'));
      const expectedBody = String(asset.statement ?? '').replace(/^\n+/, '');
      if (!body.includes(expectedBody)) { record({ kind: 'asset', id, status: 'error', detail: 'original template body not preserved verbatim' }); continue; }
      const ref = doc.ontology?.records[`ref-skill-${slug}`];
      if (!ref || ref.kind !== 'reference' || ref.targetRecordId !== slug) {
        record({ kind: 'asset', id, status: 'error', detail: 'skill reference missing' });
        continue;
      }
      if (Object.hasOwn(doc.objects, id)) { record({ kind: 'asset', id, status: 'error', detail: 'skill body still present in objects' }); continue; }
      record({ kind: 'asset', id, status: 'unchanged' });
      continue;
    }
    const beforeObject = baseline.objects[id];
    const currentObject = doc.objects[id];
    if (!currentObject) { record({ kind: 'asset', id, status: 'removed', detail: 'object missing' }); continue; }
    if (beforeObject) {
      const expected = objectFields({ ...beforeObject, home: 'ontology' });
      if (!sameJson(expected, objectFields(currentObject))) {
        record({ kind: 'asset', id, status: 'updated', detail: 'object fields differ' });
        continue;
      }
    } else {
      const expectedKind = type === 'rule' ? 'rule' : 'assertion';
      if (currentObject.kind !== expectedKind || currentObject.home !== 'ontology' || currentObject.title !== String(asset.title ?? '')
        || currentObject.statement !== String(asset.statement ?? '') || currentObject.version !== Number(asset.activeVersion ?? asset.version)) {
        record({ kind: 'asset', id, status: 'updated', detail: 'object projection differs from asset' });
        continue;
      }
    }
    record({ kind: 'asset', id, status: 'unchanged' });
  }
  if (!assetsRetired) for (const id of Object.keys(currentAssets)) {
    if (!Object.hasOwn(baseline.assets, id)) record({ kind: 'asset', id, status: 'added' });
  }

  for (const [id, candidate] of Object.entries(baseline.candidates)) {
    const current = currentCandidates[id];
    if (!current) { record({ kind: 'candidate', id, status: 'removed' }); continue; }
    record({ kind: 'candidate', id, status: sameJson(candidate, current) ? 'unchanged' : 'updated' });
  }
  for (const id of Object.keys(currentCandidates)) {
    if (!Object.hasOwn(baseline.candidates, id)) record({ kind: 'candidate', id, status: 'added' });
  }

  const homeIds = doc.homes.map((entry) => entry.home);
  const retired = homeIds.filter((home) => resolveHome(home) === 'retired');
  if (!homeIds.includes('ontology') || !homeIds.includes('skill') || retired.length) {
    record({ kind: 'home', id: homeIds.join(','), status: 'error', detail: `invalid canonical homes; retired=${retired.join(',')}` });
  } else {
    record({ kind: 'home', id: homeIds.join(','), status: 'unchanged' });
  }

  // 本体记录：迁移只允许**新增** SKILL 描述指针（mod-skills 与 ref-skill-*）。
  // 既有记录被改或消失都算差异——那是迁移动了用户知识，不是搬家。
  const baselineOntology = baseline.ontology?.records;
  if (baselineOntology) {
    const currentRecords = (doc.ontology?.records ?? {}) as Record<string, unknown>;
    for (const [id, before] of Object.entries(baselineOntology)) {
      const after = currentRecords[id];
      if (!after) { record({ kind: 'ontology_record', id, status: 'removed' }); continue; }
      record({ kind: 'ontology_record', id, status: sameJson(before, after) ? 'unchanged' : 'updated' });
    }
    for (const id of Object.keys(currentRecords)) {
      if (Object.hasOwn(baselineOntology, id)) continue;
      if (id === SKILLS_MODULE_ID || id.startsWith(SKILL_REFERENCE_PREFIX)) continue;
      record({ kind: 'ontology_record', id, status: 'added' });
    }
  }

  report.zeroDiff = report.errors.length === 0
    && report.differences.added === 0
    && report.differences.updated === 0
    && report.differences.removed === 0;
  return report;
}

export function findLatestTwoHomesBaseline(uid: string): string | undefined {
  const cloud = userCloudRoot(uid);
  let names: string[] = [];
  try { names = fs.readdirSync(cloud).filter((name) => name.startsWith('cognition-two-homes-backup-')); } catch { return undefined; }
  for (const name of names.sort().reverse()) {
    const file = path.join(cloud, name, 'baseline.json');
    if (fs.existsSync(file)) return file;
  }
  return undefined;
}

export function readTwoHomesBaseline(file: string): TwoHomesMigrationBaseline | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as TwoHomesMigrationBaseline; } catch { return null; }
}
