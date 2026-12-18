/**
 * 两家存储迁移：旧 7 家主档 → ontology/skill 两家。
 *
 * 只搬不改义：6 条陈述性资产原样留在 doc.objects（home=ontology），
 * template/skill_method 逐字搬进 SKILL 正文+本体 reference 指针；
 * 9 条候选零改动；旧 ability-assets 兼容记录保留只读一版。
 * dry-run 零写盘；apply 先整目录备份再原子提交；marker 保证幂等。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { userCloudRoot, userLocalRoot, userSkillsDir } from '../../paths';
import { nowIso, safeId, writeTextAtomicSync } from '../../storage';
import { createLogger } from '../../logger';
import { cognitionStorePath, editCognitionDocument, loadCognitionStoreSync } from '../cognition_kernel/store';
import { withCognitionTransition, recoverCognitionProjection } from '../cognition_bridge';
import { resolveHome } from '../cognition_kernel/home-aliases';
import {
  normalizeHomeRegistry,
  type CognitionObject,
  type CognitionStoreDocument,
  type HomeRegistryEntry,
  type OpaqueOntologyDocument,
} from '../cognition_kernel/object-model';
import { ensureSkillSkeleton } from '../skill_skeleton';
import { isDeepStrictEqual } from 'node:util';
import { appendMigrationJournalEntry, createMigrationPhaseEntry } from '../cogseed_backend/migration-journal';
import { assertSkillReference, assertSkillTarget, readMigrationJson, acquireAssetMigrationLease } from './asset-migration-integrity';
import { shadowCompareTwoHomes } from './two-homes-shadow';

const log = createLogger('cognition.two-homes-migration');

export const TWO_HOMES_MIGRATION_VERSION = 1;
const TWO_HOMES_SKILLS_MODULE_ID = 'mod-skills';

export interface TwoHomesMigrationBaseline {
  schemaVersion: 1;
  at: string;
  uid: string;
  homes: HomeRegistryEntry[];
  objects: Record<string, CognitionObject>;
  assets: Record<string, Record<string, unknown>>;
  candidates: Record<string, Record<string, unknown>>;
  skills: Array<{ id: string; name: string; bodySha256: string }>;
  /** 迁移前的本体记录与修订号。迁移只允许新增 SKILL 描述指针，既有记录
   *  必须逐条不变——影子读靠这份基线判「迁移是否动过用户本体」。 */
  ontology?: { revision: number; records: Record<string, unknown> };
}

export interface TwoHomesMigrationReport {
  at: string;
  uid: string;
  dryRun: boolean;
  alreadyMigrated: boolean;
  backupDir?: string;
  baselinePath?: string;
  homesBefore: string[];
  homesAfter: string[];
  assets: { total: number; toOntology: string[]; toSkill: string[]; retired: string[] };
  candidates: { total: number; changed: string[] };
  skillPackages: { created: string[]; skipped: string[]; failed: string[] };
  references: { created: string[]; skipped: string[]; failed: string[] };
  objects: { retained: string[]; removed: string[] };
  differences: { added: number; updated: number; removed: number; unchanged: number };
  errors: string[];
}

function assertUid(uid: string): void {
  if (!safeId(uid)) throw new Error('invalid uid');
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function twoHomesMigrationMarkerPath(uid: string): string {
  return path.join(userLocalRoot(uid), 'migrations', `cognition-two-homes-v${TWO_HOMES_MIGRATION_VERSION}.json`);
}

function latestBackupDir(uid: string): string | undefined {
  try {
    const names = fs.readdirSync(userCloudRoot(uid)).filter((name) => name.startsWith('cognition-two-homes-backup-')).sort().reverse();
    return names.length ? path.join(userCloudRoot(uid), names[0]) : undefined;
  } catch {
    return undefined;
  }
}

function readRawPersistedHomes(uid: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(cognitionStorePath(uid), 'utf8')) as { homes?: unknown };
    return Array.isArray(raw.homes)
      ? raw.homes.map((entry) => String((entry as { home?: unknown })?.home ?? '')).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function skillBody(statement: string): string {
  return statement.replace(/^\n+/, '');
}

/** 已拍板（2026-11-11）：迁移产物是标准技能包——可读 ASCII id、
 *  描述取资产自带 value、正文=标题+何时使用/不适用+原模板逐字。
 *  内容全部来自已确认资产字段，不调模型、不新编事实。 */
export const TEMPLATE_SKILL_SLUGS: Readonly<Record<string, string>> = {
  'aa-dd8f9351d80857eb466c969a': 'cognition-asset-template',
};

export function templateSkillSlug(asset: Record<string, unknown>): string {
  const id = String(asset.id ?? '');
  const mapped = TEMPLATE_SKILL_SLUGS[id];
  if (mapped) return mapped;
  const tail = id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  return `template-${tail || 'skill'}`;
}

function clipText(value: unknown, max: number): string {
  return String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

function standardSkillBody(asset: Record<string, unknown>): string {
  const title = clipText(asset.title, 120);
  const applicable = Array.isArray(asset.applicableWhen) ? asset.applicableWhen.map((row) => clipText(row, 300)) : [];
  const forbidden = Array.isArray(asset.forbiddenWhen) ? asset.forbiddenWhen.map((row) => clipText(row, 300)) : [];
  return [
    `# ${title}`,
    ...(applicable.length ? ['## 何时使用', ...applicable.map((row) => `- ${row}`)] : []),
    ...(forbidden.length ? ['## 不适用', ...forbidden.map((row) => `- ${row}`)] : []),
    '## 模板正文',
    '',
    skillBody(String(asset.statement ?? '')),
  ].join('\n\n');
}

function escapeFrontmatter(value: string): string {
  return value.replace(/\n/g, ' ').replace(/"/g, '\\"');
}

/** 标准 SKILL.md：name=可读 ASCII id（目录名同源），中文标题进正文 H1。 */
export function twoHomesSkillMd(asset: Record<string, unknown>): string {
  const slug = templateSkillSlug(asset);
  const description = clipText(asset.value ?? asset.title, 500);
  return `---\nname: "${slug}"\ndescription: "${escapeFrontmatter(description)}"\n---\n\n${standardSkillBody(asset)}`;
}

export function splitSkillMdBody(text: string): string {
  if (!text.startsWith('---')) return text;
  const end = text.indexOf('---', 3);
  return end === -1 ? text : text.slice(end + 3).replace(/^\n+/, '');
}

function readSkillFrontmatterName(text: string, fallback: string): string {
  if (!text.startsWith('---')) return fallback;
  const end = text.indexOf('---', 3);
  if (end === -1) return fallback;
  const match = /^name:\s*"?([^"\n]+)"?\s*$/m.exec(text.slice(3, end));
  return match?.[1]?.trim() || fallback;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function listDiskSkills(uid: string): Array<{ id: string; name: string; bodySha256: string }> {
  const root = userSkillsDir(uid);
  let names: string[] = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  const out: Array<{ id: string; name: string; bodySha256: string }> = [];
  for (const id of names) {
    if (!safeId(id)) continue;
    const file = path.join(root, id, 'SKILL.md');
    try {
      const text = fs.readFileSync(file, 'utf8');
      out.push({ id, name: readSkillFrontmatterName(text, id), bodySha256: sha256(splitSkillMdBody(text)) });
    } catch { /* 没有 SKILL.md 的目录不是技能 */ }
  }
  return out;
}

function copyTree(src: string, dest: string): void {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: false, errorOnExist: false });
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextAtomicSync(file, JSON.stringify(value, null, 2) + '\n');
}

function moduleRecord(_uid: string, at: string): Record<string, unknown> {
  return {
    id: TWO_HOMES_SKILLS_MODULE_ID,
    kind: 'module',
    version: 1,
    status: 'active',
    access: 'task',
    createdAt: at,
    updatedAt: at,
    source: { kind: 'legacy', label: 'two-homes-migration' },
    name: '技能',
    description: 'SKILL 正文的描述与指针；正文随技能包留磁盘目录。',
    scope: { kind: 'personal' },
    scopeNote: '系统结构模块，不承载用户知识正文。',
  };
}

function referenceRecord(input: {
  uid: string;
  at: string;
  skillId: string;
  assetId?: string;
  assetVersion?: number;
  title: string;
}): Record<string, unknown> & { id: string } {
  const pinned = Number.isSafeInteger(input.assetVersion) && (input.assetVersion as number) > 0;
  return {
    id: `ref-skill-${input.skillId}`,
    kind: 'reference',
    version: 1,
    status: 'active',
    access: 'task',
    createdAt: input.at,
    updatedAt: input.at,
    source: {
      kind: 'legacy',
      label: 'two-homes-migration',
      ...(input.assetId ? { refs: [{ kind: 'asset' as const, id: input.assetId }] } : {}),
    },
    moduleId: TWO_HOMES_SKILLS_MODULE_ID,
    targetModuleId: TWO_HOMES_SKILLS_MODULE_ID,
    targetRecordId: input.skillId,
    versionPolicy: pinned ? 'pinned' : 'current',
    ...(pinned ? { targetVersion: input.assetVersion } : {}),
  };
}

/** 迁移出来的 SKILL 属于认知资产；标记写在侧车，正文不动。 */
function markMigratedCognitionMeta(dir: string): void {
  const meta = path.join(dir, '_meta.json');
  let current: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(meta, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('unresolved migrated skill metadata');
    current = parsed as Record<string, unknown>;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (current.cognition_owned === true && current.cognition_source === 'migrated') return;
  writeJsonAtomic(meta, {
    ...current,
    status: typeof current.status === 'string' && current.status.trim() ? current.status : 'approved',
    cognition_owned: true,
    cognition_source: 'migrated',
  });
}

function writeSkillPackage(uid: string, asset: Record<string, unknown>, at: string): { status: 'created' | 'skipped' | 'failed'; skillId?: string; error?: string } {
  const skillId = templateSkillSlug(asset);
  if (!safeId(skillId)) return { status: 'failed', error: `invalid skill id: ${skillId || '(empty)'}` };
  const dir = path.join(userSkillsDir(uid), skillId);
  const file = path.join(dir, 'SKILL.md');
  const content = twoHomesSkillMd(asset);
  try {
    if (fs.existsSync(file)) {
      const existing = fs.readFileSync(file, 'utf8');
      if (existing === content) {
        markMigratedCognitionMeta(dir);
        return { status: 'skipped', skillId };
      }
      return { status: 'failed', skillId, error: `skill package already exists with different body: ${skillId}` };
    }
    fs.mkdirSync(dir, { recursive: true });
    writeTextAtomicSync(file, content);
    markMigratedCognitionMeta(dir);
    ensureSkillSkeleton(dir, skillId);
    try { fs.utimesSync(file, new Date(at), new Date(at)); } catch { /* best effort */ }
    return { status: 'created', skillId };
  } catch (error) {
    return { status: 'failed', skillId, error: (error as Error).message };
  }
}

function plan(uid: string, doc: CognitionStoreDocument): {
  baseline: TwoHomesMigrationBaseline;
  assets: Record<string, Record<string, unknown>>;
  candidates: Record<string, Record<string, unknown>>;
  skillAssets: Array<Record<string, unknown>>;
  diskSkills: Array<{ id: string; name: string; bodySha256: string }>;
} {
  const c = doc.compatibility;
  if (!c) throw new Error('missing cognition compatibility state');
  const assets = (c.records['ability-assets'] ?? {}) as Record<string, Record<string, unknown>>;
  const candidates = (c.records.candidates ?? {}) as Record<string, Record<string, unknown>>;
  const skillAssets = Object.values(assets).filter((asset) => asset.type === 'template' || asset.type === 'skill_method');
  const diskSkills = listDiskSkills(uid);
  return {
    baseline: {
      schemaVersion: 1,
      at: nowIso(),
      uid,
      homes: doc.homes,
      objects: JSON.parse(JSON.stringify(doc.objects)) as Record<string, CognitionObject>,
      assets: JSON.parse(JSON.stringify(assets)),
      candidates: JSON.parse(JSON.stringify(candidates)),
      skills: diskSkills,
      ontology: {
        revision: Number(doc.ontology?.revision ?? 0),
        records: JSON.parse(JSON.stringify(doc.ontology?.records ?? {})) as Record<string, unknown>,
      },
    },
    assets,
    candidates,
    skillAssets,
    diskSkills,
  };
}

/** Same transition and existing cross-process lease for plan through cutover.
 * A migration never evicts a live or unresolved lease, regardless of age. */
export async function migrateCognitionTwoHomes(uid: string, options: { dryRun: boolean }): Promise<TwoHomesMigrationReport> {
  assertUid(uid);
  return withCognitionTransition(uid, async () => {
    if (options.dryRun) return migrateCognitionTwoHomesLocked(uid, options);
    const lease = await acquireAssetMigrationLease(uid);
    try { await lease.assertOwned(); return await migrateCognitionTwoHomesLocked(uid, options); }
    finally { await lease.release(); }
  });
}

async function migrateCognitionTwoHomesLocked(
  uid: string,
  options: { dryRun: boolean },
): Promise<TwoHomesMigrationReport> {
  assertUid(uid);
  const at = new Date().toISOString();
  const doc = loadCognitionStoreSync(uid);
  const c = doc.compatibility;
  const base: TwoHomesMigrationReport = {
    at, uid, dryRun: options.dryRun, alreadyMigrated: Boolean(c?.twoHomes),
    homesBefore: readRawPersistedHomes(uid),
    homesAfter: normalizeHomeRegistry(doc.homes).map((entry) => entry.home),
    assets: { total: 0, toOntology: [], toSkill: [], retired: [] },
    candidates: { total: 0, changed: [] },
    skillPackages: { created: [], skipped: [], failed: [] },
    references: { created: [], skipped: [], failed: [] },
    objects: { retained: [], removed: [] },
    differences: { added: 0, updated: 0, removed: 0, unchanged: 0 },
    errors: [],
  };
  if (!c) { base.errors.push('missing cognition compatibility state'); return base; }
  if (c.mode !== 'unified') { base.errors.push(`compatibility mode is ${c.mode}; require unified`); return base; }
  const { baseline, assets, candidates, skillAssets, diskSkills } = plan(uid, doc);
  base.assets.total = Object.keys(assets).length;
  base.candidates.total = Object.keys(candidates).length;
  const migratedSkillIds = new Set(skillAssets.map((asset) => String(asset.id)));

  for (const asset of Object.values(assets)) {
    const id = String(asset.id);
    const type = String(asset.type);
    if (type === 'template' || type === 'skill_method') base.assets.toSkill.push(id);
    else if (resolveHome(typeToHome(type)) === 'ontology') base.assets.toOntology.push(id);
    else base.assets.retired.push(id);
  }

  if (options.dryRun) {
    base.objects.retained = Object.values(doc.objects).filter((object) => resolveHome(object.home) === 'ontology').map((object) => object.id);
    base.objects.removed = Object.keys(doc.objects).filter((id) => migratedSkillIds.has(id));
    return base;
  }

  type Item = { status: 'pending' | 'success' | 'error'; source: Record<string, unknown>; skillId: string; error?: string };
  type Ledger = { version: 2; uid: string; complete: boolean; backupDir: string; baselinePath: string; items: Record<string, Item> };
  let prior: Ledger | undefined;
  try {
    const raw = readMigrationJson(twoHomesMigrationMarkerPath(uid)) as (Omit<Ledger, 'version'> & { version: number }) | undefined;
    if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) throw new Error('invalid two-homes ledger');
    if (raw && raw.version === 2) {
      if (raw.uid !== uid || !raw.items || typeof raw.complete !== 'boolean' || !raw.backupDir || !raw.baselinePath)
        throw new Error('invalid two-homes ledger');
      prior = raw as Ledger;
      if (c.assetRetirement && c.twoHomes && prior.complete) {
        if (!isDeepStrictEqual([...c.twoHomes.migratedAssetIds].sort(), Object.keys(prior.items).sort())) throw new Error('retired two-homes inventory mismatch');
        for (const [id, item] of Object.entries(prior.items)) {
          if (item.status !== 'success' || item.source.id !== id || item.skillId !== templateSkillSlug(item.source)) throw new Error('invalid retired two-homes mapping');
          assertSkillTarget(uid, doc, item.source, item.skillId, twoHomesSkillMd(item.source));
        }
        return base;
      }
      if (Object.keys(prior.items).length !== skillAssets.length) throw new Error('two-homes source inventory changed');
      for (const asset of skillAssets) {
        const item = prior.items[String(asset.id)];
        if (!item || !isDeepStrictEqual(item.source, asset) || item.skillId !== templateSkillSlug(asset)
          || !['pending', 'success', 'error'].includes(item.status)) throw new Error('two-homes source correspondence changed');
      }
    } else if (raw && raw.version !== 1) throw new Error('unsupported two-homes ledger');
    if (c.twoHomes && prior?.complete) {
      for (const asset of skillAssets) assertSkillTarget(uid, doc, asset, templateSkillSlug(asset), twoHomesSkillMd(asset));
      if (skillAssets.some(asset => !c.twoHomes!.migratedAssetIds.includes(String(asset.id)))) base.alreadyMigrated = false;
      else if (prior?.complete) return base;
    }
  } catch (error) { base.errors.push((error as Error).message); return base; }

  const backupDir = prior?.backupDir ?? path.join(userCloudRoot(uid), `cognition-two-homes-backup-${stamp()}`);
  try {
    if (!prior) for (const dir of ['cognition', 'recall', 'skills']) copyTree(path.join(userCloudRoot(uid), dir), path.join(backupDir, dir));
    const baselinePath = path.join(backupDir, 'baseline.json');
    if (!prior) writeJsonAtomic(baselinePath, baseline);
    base.backupDir = backupDir;
    base.baselinePath = baselinePath;
  } catch (error) {
    base.errors.push(`backup failed: ${(error as Error).message}`);
    return base;
  }

  const ledger: Ledger = prior ?? { version: 2, uid, complete: false, backupDir,
    baselinePath: base.baselinePath!, items: Object.fromEntries(skillAssets.map(asset => [String(asset.id), {
      status: 'pending', source: asset, skillId: templateSkillSlug(asset),
    }])) };
  const persist = () => writeJsonAtomic(twoHomesMigrationMarkerPath(uid), { ...ledger, at, report: base });
  const journal = twoHomesMigrationMarkerPath(uid) + '.journal.json';
  const scope = { userId: uid, sourceSessionId: 'legacy-assets', targetSessionId: 'two-homes', sourceSchemaVersion: 1, targetSchemaVersion: 2 };
  persist();
  await appendMigrationJournalEntry(journal, createMigrationPhaseEntry(scope, 'write', 'running', at, { items: ledger.items }));
  // 先写 SKILL 正文；失败项不阻断其他资产，最终报告列出。
  const successfulSkillIds = new Set<string>();
  const assetToSlug = new Map<string, string>();
  for (const asset of skillAssets) {
    const id = String(asset.id);
    const result = writeSkillPackage(uid, asset, at);
    if (result.skillId) assetToSlug.set(id, result.skillId);
    if (result.status === 'created') base.skillPackages.created.push(result.skillId ?? id);
    else if (result.status === 'skipped') base.skillPackages.skipped.push(result.skillId ?? id);
    else { base.skillPackages.failed.push(id); base.errors.push(result.error ?? `skill package failed: ${id}`); ledger.items[id].status = 'error'; ledger.items[id].error = result.error; persist(); continue; }
    successfulSkillIds.add(id);
  }

  try {
    await withCognitionTransition(uid, async () => {
      await editCognitionDocument(uid, (draft) => {
        const compatibility = draft.compatibility;
        if (!compatibility) throw new Error('missing compatibility state');
        if (!isDeepStrictEqual(compatibility.records['ability-assets'], assets)) throw new Error('two-homes source changed before commit');
        draft.homes = normalizeHomeRegistry(draft.homes);
        const ontology: OpaqueOntologyDocument = draft.ontology ?? {
          schemaVersion: 1,
          ownerId: uid,
          revision: 0,
          records: {},
          history: [],
          receipts: {},
        };
        if (!ontology.records[TWO_HOMES_SKILLS_MODULE_ID]) {
          ontology.records[TWO_HOMES_SKILLS_MODULE_ID] = moduleRecord(uid, at);
        }
        const skillEntries = skillAssets
          .filter((asset) => successfulSkillIds.has(String(asset.id)))
          .map((asset) => ({
            skillId: assetToSlug.get(String(asset.id)) ?? templateSkillSlug(asset),
            assetId: String(asset.id),
            assetVersion: Number(asset.activeVersion ?? asset.version),
            title: String(asset.title ?? asset.id),
          }));
        for (const entry of skillEntries) {
          const ref = referenceRecord({ uid, at, ...entry });
          const existing = ontology.records[ref.id];
          if (!existing) ontology.records[ref.id] = ref;
          try {
            assertSkillReference({ ...draft, ontology }, assets[entry.assetId], entry.skillId);
            if (existing) base.references.skipped.push(entry.skillId);
            else base.references.created.push(entry.skillId);
            ledger.items[entry.assetId].status = 'success'; delete ledger.items[entry.assetId].error;
          } catch (error) {
            if (!existing) delete ontology.records[ref.id];
            base.references.failed.push(entry.skillId); base.errors.push((error as Error).message);
            ledger.items[entry.assetId].status = 'error'; ledger.items[entry.assetId].error = (error as Error).message;
          }
        }
        base.references.created.sort();
        draft.ontology = ontology;
        if (base.errors.length) { delete compatibility.twoHomes; return; }
        for (const asset of skillAssets) assertSkillTarget(uid, draft, asset, templateSkillSlug(asset), twoHomesSkillMd(asset));
        for (const [id, object] of Object.entries(draft.objects)) {
          const resolved = resolveHome(object.home);
          if (resolved === 'ontology') { object.home = 'ontology'; base.objects.retained.push(id); continue; }
          if (resolved === 'skill' && successfulSkillIds.has(id)) {
            delete draft.objects[id];
            base.objects.removed.push(id);
          }
        }
        compatibility.twoHomes = {
          version: 1,
          at,
          ...(skillAssets[0] ? { templateAssetId: String(skillAssets[0].id) } : {}),
          migratedAssetIds: [...successfulSkillIds],
        };
        draft.updatedAt = at;
        return;
      });
    });
    if (!base.errors.length) await recoverCognitionProjection(uid, true);
  } catch (error) {
    base.errors.push(`commit failed: ${(error as Error).message}`);
    persist();
    return base;
  }

  if (base.errors.length) {
    persist();
    await appendMigrationJournalEntry(journal, createMigrationPhaseEntry(scope, 'verify', 'failed', nowIso(), { items: ledger.items }));
    return base;
  }
  // 迁移后立刻跑一次影子读，把真实差异写进报告：`unchanged` 不再是
  // 「资产数 + 候选数」的估算，而是与迁移前基线逐条比对的结果。
  try {
    const shadow = shadowCompareTwoHomes(uid, baseline);
    base.differences = shadow.differences;
    if (!shadow.zeroDiff) {
      base.errors.push(`post-migration shadow diff: ${shadow.errors.slice(0, 3).join('; ') || 'nonzero differences'}`);
    }
  } catch (error) {
    base.differences.unchanged = Object.keys(assets).length + Object.keys(candidates).length;
    base.errors.push(`post-migration verify unavailable: ${(error as Error).message}`);
  }
  ledger.complete = base.errors.length === 0;
  persist();
  await appendMigrationJournalEntry(journal, createMigrationPhaseEntry(scope, 'verify', ledger.complete ? 'completed' : 'failed', nowIso(), { items: ledger.items }));
  log.info('two homes migration applied', { uid, backupDir, toSkill: base.assets.toSkill.length, candidates: base.candidates.total });
  return base;
}

function typeToHome(type: string): string {
  if (type === 'template' || type === 'skill_method') return 'template';
  if (type === 'rule') return 'rule';
  if (type === 'personal' || type === 'fact') return 'personal_fact';
  return 'cognition';
}

export interface TwoHomesRollbackReport {
  ok: boolean;
  restoredFrom?: string;
  errors: string[];
}

export async function rollbackCognitionTwoHomes(uid: string, backupDir: string): Promise<TwoHomesRollbackReport> {
  assertUid(uid);
  const report: TwoHomesRollbackReport = { ok: false, errors: [] };
  if (!backupDir || !fs.existsSync(backupDir)) { report.errors.push('backup dir not found'); return report; }
  try {
    for (const dir of ['cognition', 'recall', 'skills']) {
      const src = path.join(backupDir, dir);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(userCloudRoot(uid), dir);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.cpSync(src, dest, { recursive: true });
    }
    fs.rmSync(twoHomesMigrationMarkerPath(uid), { force: true });
    report.ok = true;
    report.restoredFrom = backupDir;
  } catch (error) {
    report.errors.push((error as Error).message);
  }
  return report;
}
