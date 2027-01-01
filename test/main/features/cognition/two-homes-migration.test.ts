import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: vi.fn(() => { throw new Error('unexpected embedding in migration fixture'); }),
  embedTexts: vi.fn(() => { throw new Error('unexpected embedding in migration fixture'); }),
  closeEmbedder: vi.fn(),
}));

let root: string;
let previous: string | undefined;
const uid = 'two-homes-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-two-homes-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

const OLD_HOMES = [
  { home: 'cognition', label: '认知', definition: '认知', examples: [], pool: 'recall', store: { kind: 'assertion' }, builtin: true },
  { home: 'personal_fact', label: '关于我', definition: '关于我', examples: [], pool: 'ontology', store: { kind: 'assertion' }, builtin: true },
  { home: 'rule', label: '规则', definition: '规则', examples: [], pool: 'recall', store: { kind: 'rule' }, builtin: true },
  { home: 'template', label: '模板', definition: '模板', examples: [], pool: 'recall', store: { kind: 'bundle', bundleKind: 'template' }, builtin: true },
  { home: 'method', label: '方法', definition: '方法', examples: [], pool: 'recall', store: { kind: 'bundle', bundleKind: 'method' }, builtin: true },
  { home: 'task_local', label: '任务事实', definition: '任务事实', examples: [], pool: 'task_local', builtin: true },
  { home: 'experience', label: '经验', definition: '经验', examples: [], pool: 'experience', builtin: true },
];

function asset(id: string, type: string, title: string, statement: string, version: number, extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2, ownerId: uid, id, candidateId: `cand-${id}`, reviewDecisionId: `rd-${id}`, type, title, statement,
    origin: 'import', evidenceRefs: [], scope: 'general', status: 'active', lifecycleStatus: 'user_confirmed_unverified',
    maturity: 'transfer_validated', version: String(version), activeVersion: String(version),
    createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', ...extra,
  };
}

function candidate(id: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2, ownerId: uid, id, contentFormatVersion: 1, taxonomyVersion: 2, status,
    judgment: `judgment ${id}`, summary: `summary ${id}`, suggestedType: 'cognition', suggestedScope: 'general',
    sourceRefs: [], evidenceRefs: [], suggestedAction: 'create', risk: 'low',
    createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', ...extra,
  };
}

function seedStore(): void {
  const assets: Record<string, ReturnType<typeof asset>> = {
    'aa-cog1': asset('aa-cog1', 'cognition', '公开演示PPT须有高设计感', '公开演示 PPT 必须有插画、背景与配图。', 1),
    'aa-cog2': asset('aa-cog2', 'cognition', '解释问题须从最底层概念讲起', '解释问题时从最底层概念逐层推导。', 1),
    'aa-rule': asset('aa-rule', 'rule', '技术表达与解释规范', '首次出现的标识符补一句白话解释。', 10),
    'aa-personal': asset('aa-personal', 'personal', '用户负责本体与认知资产模块', '用户参与 CogSeed 开发。', 11),
    'aa-dd8f9351d80857eb466c969a': asset('aa-dd8f9351d80857eb466c969a', 'template', '认知资产内容模板', '标题：{{独立可读的名称}}\n类型：{{分类}}\n内容：{{可复用结论}}', 8, {
      applicableWhen: ['新增或整理认知资产'], forbiddenWhen: ['把一次性任务状态包装为长期知识'], value: '在新增或整理认知时核对内容、适用边界和来源是否齐全。',
    }),
    'aa-cog3': asset('aa-cog3', 'cognition', '本体与认知资产底层一体', '存储层一体，接口两张皮。', 1),
    'aa-cog4': asset('aa-cog4', 'cognition', '用户当前主攻记忆体系', '截至 2026-11-05 用户主攻记忆体系。', 1),
  };
  const candidates: Record<string, ReturnType<typeof candidate>> = {
    'cand-1': candidate('cand-1', 'confirmed', { promotedAssetId: 'aa-cog1', suggestedAction: 'create' }),
    'cand-2': candidate('cand-2', 'confirmed', { promotedAssetId: 'aa-cog2', suggestedAction: 'create' }),
    'cand-3': candidate('cand-3', 'integrated', { proposalTarget: 'ontology' }),
    'cand-e72': candidate('cand-e72', 'ignored', { mergedInto: 'cand-9a6', targetAssetId: 'aa-personal', targetVersionUsed: '10', decisionNote: '被本轮更新建议取代' }),
    'cand-4': candidate('cand-4', 'confirmed', { promotedAssetId: 'aa-cog4', suggestedAction: 'create' }),
    'cand-5': candidate('cand-5', 'confirmed', { promotedAssetId: 'aa-cog3', suggestedAction: 'create' }),
    'cand-9a6': candidate('cand-9a6', 'ignored', { mergedInto: 'cand-1df', targetAssetId: 'aa-personal', targetVersionUsed: '10', decisionNote: '被本轮更新建议取代' }),
    'cand-6': candidate('cand-6', 'integrated', { proposalTarget: 'ontology' }),
    'cand-1df': candidate('cand-1df', 'confirmed', { promotedAssetId: 'aa-personal', suggestedAction: 'update', proposalTarget: 'joint', targetAssetId: 'aa-personal', targetVersionUsed: '10' }),
  };
  const objects: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(assets)) {
    const type = String(value.type);
    const home = type === 'template' ? 'template' : type === 'rule' ? 'rule' : type === 'personal' ? 'personal_fact' : 'cognition';
    objects[id] = {
      id, kind: type === 'rule' ? 'rule' : type === 'template' ? 'bundle' : 'assertion', home, title: value.title,
      statement: value.statement, origin: 'import', status: 'active', version: Number(value.activeVersion),
      createdAt: value.createdAt, updatedAt: value.updatedAt, managedSource: `recall:${id}`,
      ...(type === 'template' ? { bundleKind: 'template' } : {}),
      ...(type === 'personal' ? { fieldName: value.title, groupId: 'mod-personal' } : {}),
      scope: 'general',
    };
  }
  const modules = ['csmodel-product-module', 'csmodel-work-module', 'csmodel-cognition-module', 'mod-personal'].map((id) => ({
    id, kind: 'module', version: 1, status: 'active', access: 'task', createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
    source: { kind: 'legacy', label: 'seed' }, name: id, description: id, scope: { kind: 'personal' },
  }));
  const store = {
    schemaVersion: 1,
    objects,
    homes: OLD_HOMES,
    appliedDeltas: {},
    appliedOrder: [],
    updatedAt: '2026-10-01T00:00:00Z',
    ontology: {
      schemaVersion: 1, ownerId: uid, revision: 71,
      records: Object.fromEntries(modules.map((record) => [record.id, record])),
      history: [], receipts: {},
    },
    compatibility: {
      mode: 'unified', revision: 929, records: { 'ability-assets': assets, candidates },
      po: { groups: [], trash: [] }, ontologyCandidates: [], pendingProjection: false, migratedAt: '2026-10-03T12:00:00Z',
    },
  };
  const dir = path.join(root, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
  const skillDir = path.join(root, uid, 'cloud', 'skills', 'rmb-uppercase');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: "rmb-uppercase"\ndescription: ""\n---\n\n把金额转成中文大写。\n');
}

async function modules() {
  return Promise.all([
    import('../../../../src/main/features/cognition/two-homes-migration'),
    import('../../../../src/main/features/cognition/two-homes-shadow'),
    import('../../../../src/main/features/cognition_kernel/store'),
  ]).then(([migration, shadow, store]) => ({ migration, shadow, store }));
}

describe('two-homes migration — 只搬不改义', () => {
  it('apply → verify 零差异 → 再 apply 幂等；template 正文与候选血缘完整', async () => {
    seedStore();
    const { migration, shadow, store } = await modules();
    const report = await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    expect(report.errors).toEqual([]);
    expect(report.skillPackages.created).toEqual(['cognition-asset-template']);
    expect(report.references.created.sort()).toEqual(['cognition-asset-template']);

    const doc = store.loadCognitionStoreSync(uid);
    expect(doc.homes.map((home) => home.home)).toEqual(['ontology', 'skill']);
    expect(doc.compatibility?.twoHomes?.migratedAssetIds).toEqual(['aa-dd8f9351d80857eb466c969a']);
    expect(Object.keys(doc.objects).sort()).toEqual(['aa-cog1', 'aa-cog2', 'aa-cog3', 'aa-cog4', 'aa-personal', 'aa-rule']);
    expect(doc.ontology?.records['mod-skills']?.kind).toBe('module');
    expect(doc.ontology?.records['ref-skill-cognition-asset-template']).toMatchObject({ kind: 'reference', targetRecordId: 'cognition-asset-template', targetVersion: 8 });
    // 既有工具技能不再自动获得认知指针；它留在技能库，等用户手动纳入。
    expect(doc.ontology?.records['ref-skill-rmb-uppercase']).toBeUndefined();

    const skillDir = path.join(root, uid, 'cloud', 'skills', 'cognition-asset-template');
    const skillText = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    expect(skillText).toContain('标题：{{独立可读的名称}}');
    expect(skillText).toContain('name: "cognition-asset-template"');
    expect(skillText).toContain('在新增或整理认知时核对内容、适用边界和来源是否齐全。');
    expect(skillText).toContain('# 认知资产内容模板');
    expect(fs.existsSync(path.join(skillDir, 'evals', 'evals.json'))).toBe(true);
    expect(fs.existsSync(path.join(skillDir, 'references', 'input-contract.md'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(skillDir, '_meta.json'), 'utf8'))).toMatchObject({
      cognition_owned: true,
      cognition_source: 'migrated',
    });

    const baselineFile = shadow.findLatestTwoHomesBaseline(uid);
    expect(baselineFile).toBeTruthy();
    const baseline = shadow.readTwoHomesBaseline(baselineFile!);
    const verify = shadow.shadowCompareTwoHomes(uid, baseline!);
    expect(verify.errors).toEqual([]);
    expect(verify.differences).toMatchObject({ added: 0, updated: 0, removed: 0 });
    expect(verify.differences.unchanged).toBeGreaterThanOrEqual(16);
    expect(verify.zeroDiff).toBe(true);

    const storeFile = path.join(root, uid, 'cloud', 'cognition', 'cognition-store.json');
    const before = fs.readFileSync(storeFile, 'utf8');
    const again = await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    expect(again.alreadyMigrated).toBe(true);
    expect(fs.readFileSync(storeFile, 'utf8')).toBe(before);
  });

  it('dry-run 零写盘', async () => {
    seedStore();
    const { migration } = await modules();
    const storeFile = path.join(root, uid, 'cloud', 'cognition', 'cognition-store.json');
    const before = fs.readFileSync(storeFile, 'utf8');
    const report = await migration.migrateCognitionTwoHomes(uid, { dryRun: true });
    expect(report.assets.toSkill).toEqual(['aa-dd8f9351d80857eb466c969a']);
    expect(report.assets.toOntology).toHaveLength(6);
    expect(fs.readFileSync(storeFile, 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(root, uid, 'cloud', 'skills', 'cognition-asset-template'))).toBe(false);
  });

  it('rollback 恢复旧主档与技能目录', async () => {
    seedStore();
    const { migration } = await modules();
    const storeFile = path.join(root, uid, 'cloud', 'cognition', 'cognition-store.json');
    const before = fs.readFileSync(storeFile, 'utf8');
    const report = await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    expect(report.backupDir).toBeTruthy();
    expect(fs.existsSync(path.join(root, uid, 'cloud', 'skills', 'cognition-asset-template'))).toBe(true);
    const rollback = await migration.rollbackCognitionTwoHomes(uid, report.backupDir!);
    expect(rollback.ok).toBe(true);
    expect(fs.readFileSync(storeFile, 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(root, uid, 'cloud', 'skills', 'cognition-asset-template'))).toBe(false);
    expect(fs.existsSync(migration.twoHomesMigrationMarkerPath(uid))).toBe(false);
  });
});


describe('Task5B retry and integrity', () => {
  const assetId = 'aa-dd8f9351d80857eb466c969a';
  const skillId = 'cognition-asset-template';
  const cloud = () => path.join(root, uid, 'cloud');
  const skillFile = () => path.join(cloud(), 'skills', skillId, 'SKILL.md');
  function json(file: string, value: unknown) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value) + '\n');
  }
  const row = (id: string, version: string) => ({ schemaVersion: 2, ownerId: uid, id, assetId, version, at: '2026-11-01T00:00:00Z',
    snapshot: { title: 'Historical template', type: 'template', statement: version, scope: 'general', status: 'active', maturity: 'bud', version, evidenceRefs: [] } });
  const oldHistory = (kind: string) => path.join(cloud(), 'recall', 'jsonl', `ability-asset-${kind}`, `${assetId}.jsonl`);
  const newHistory = (kind: string) => path.join(cloud(), 'cognition', `asset-${kind}`, `${assetId}.jsonl`);

  it('retries a conflicting package after repair without cutting over unpublished source', async () => {
    seedStore();
    fs.mkdirSync(path.dirname(skillFile()), { recursive: true });
    fs.writeFileSync(skillFile(), 'later target edit');
    const { migration, store } = await modules();
    const failed = await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    expect(failed.errors.length).toBeGreaterThan(0);
    expect(store.loadCognitionStoreSync(uid).compatibility?.twoHomes).toBeUndefined();
    expect(store.loadCognitionStoreSync(uid).objects[assetId]).toBeDefined();
    const marker = JSON.parse(fs.readFileSync(migration.twoHomesMigrationMarkerPath(uid), 'utf8'));
    expect(marker.items[assetId]).toMatchObject({ status: 'error' });
    expect(fs.readFileSync(skillFile(), 'utf8')).toBe('later target edit');
    // Explicit repair in this temporary fixture; production must never overwrite.
    const source = store.loadCognitionStoreSync(uid).compatibility!.records['ability-assets'][assetId];
    fs.writeFileSync(skillFile(), migration.twoHomesSkillMd(source));
    expect((await migration.migrateCognitionTwoHomes(uid, { dryRun: false })).errors).toEqual([]);
    expect(store.loadCognitionStoreSync(uid).compatibility?.twoHomes?.migratedAssetIds).toContain(assetId);
  });

  it('refuses an existing reference with the wrong target rather than accepting its id', async () => {
    seedStore();
    const { migration, store } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    await store.editCognitionDocument(uid, doc => {
      delete doc.compatibility!.twoHomes;
      const ref = doc.ontology!.records[`ref-skill-${skillId}`];
      if (ref.kind === 'reference') ref.targetRecordId = 'unrelated-skill';
    });
    const failed = await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    expect(failed.references.failed).toContain(skillId);
    expect(store.loadCognitionStoreSync(uid).compatibility?.twoHomes).toBeUndefined();
  });

  it('does not truncate a long unpublished template body', async () => {
    seedStore();
    const { migration, store } = await modules();
    const body = 'original body '.repeat(1800);
    await store.editCognitionDocument(uid, doc => { doc.compatibility!.records['ability-assets'][assetId].statement = body; });
    expect((await migration.migrateCognitionTwoHomes(uid, { dryRun: false })).errors).toEqual([]);
    expect(fs.readFileSync(skillFile(), 'utf8')).toContain(body);
  });

  it('leaves unverified history writes at the old path and reads both histories by actual id', async () => {
    seedStore();
    const recall = await import('../../../../src/main/features/cognition/store');
    json(oldHistory('versions'), row('old', '1'));
    json(newHistory('versions'), row('fresh', '1'));
    await recall.appendRecallJsonlRecord(uid, 'ability-asset-versions', assetId, row('pending', '2'));
    expect(fs.readFileSync(oldHistory('versions'), 'utf8')).toContain('pending');
    expect((await recall.listRecallJsonlRecords(uid, 'ability-asset-versions', assetId)).map(r => r.id)).toEqual(['old', 'pending', 'fresh']);
  });

  it('detects mixed-history identity conflicts outside the requested tail', async () => {
    seedStore();
    const recall = await import('../../../../src/main/features/cognition/store');
    json(oldHistory('audit'), { ...row('same', '1'), action: 'old' });
    json(newHistory('audit'), { ...row('same', '1'), action: 'new' });
    await expect(recall.listRecallJsonlRecords(uid, 'ability-asset-audit', assetId, 1)).rejects.toThrow(/collision|conflict/);
  });

  it('retirement preflight refuses a missing skill target before clearing compatibility', async () => {
    seedStore();
    const { migration, store } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    fs.unlinkSync(skillFile());
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    const report = await retirement.retireRecallAbilityAssets(uid, { dryRun: false });
    expect(report.errors.length + report.missing.length).toBeGreaterThan(0);
    expect(store.loadCognitionStoreSync(uid).compatibility!.records['ability-assets'][assetId]).toBeDefined();
    expect(store.loadCognitionStoreSync(uid).compatibility!.assetRetirement).toBeUndefined();
  });

  it.each(['template', 'skill_method'])('QUALITY Q1 preserves every durable pending %s version through owner retirement and cleanup', async type => {
    seedStore();
    const { migration, store } = await modules();
    const { assetVersionSnapshot } = await import('../../../../src/main/features/cognition/asset-version-journal');
    let pending: Record<string, unknown>[] = [];
    await store.editCognitionDocument(uid, doc => {
      const record = doc.compatibility!.records['ability-assets'][assetId];
      record.type = type;
      pending = ['5', '8'].map(version => ({ schemaVersion: 1, ownerId: uid, id: `${assetId}-v${version}`, assetId, version,
        at: `2026-10-0${version}T00:00:00Z`, actor: 'user', reason: `original-pending-${version}`, retainedExtension: version,
        snapshot: { ...assetVersionSnapshot(record), version, statement: version === '5' ? 'Earlier unpublished package body' : record.statement } }));
      record.pendingVersionSnapshots = pending;
    }, { skipVersionJournal: true });
    const record = store.loadCognitionStoreSync(uid).compatibility!.records['ability-assets'][assetId];
    const source = path.join(cloud(), 'recall', 'records', 'ability-assets', assetId + '.json');
    json(source, record);
    const sourceBeforeMigration = JSON.parse(fs.readFileSync(source, 'utf8'));
    expect((await migration.migrateCognitionTwoHomes(uid, { dryRun: false })).errors).toEqual([]);
    expect(JSON.parse(fs.readFileSync(source, 'utf8'))).toEqual(sourceBeforeMigration);
    const sourceBytes = fs.readFileSync(source);
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    const retired = await retirement.retireRecallAbilityAssets(uid, { dryRun: false });
    expect(retired.errors).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(retired.backupDir!, 'baseline.json'), 'utf8')).histories[`versions/${assetId}`]).toEqual(pending);
    const target = path.join(cloud(), 'cognition', 'asset-versions', assetId + '.jsonl');
    const exactTarget = () => fs.readFileSync(target, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(exactTarget()).toEqual(pending);
    expect(await retirement.verifyRecallAbilityAssetRetirement(uid)).toMatchObject({ ok: true });
    expect(fs.readFileSync(source)).toEqual(sourceBytes);
    expect(await retirement.deleteRetiredAbilityAssetFiles(uid)).toMatchObject({ ok: true });
    expect(fs.existsSync(source)).toBe(false);
    expect(exactTarget()).toEqual(pending);
  });

  it.each(['missing-at', 'missing-evidence', 'unknown-shape', 'future-schema', 'same-id-collision'])('QUALITY Q1 refuses %s pending history without a destructive receipt', async mode => {
    seedStore();
    const { migration, store } = await modules();
    const pending: Record<string, any> = { ...row(`${assetId}-v5`, '5'), schemaVersion: 1 };
    if (mode === 'missing-at') delete pending.at;
    if (mode === 'missing-evidence') delete pending.snapshot.evidenceRefs;
    if (mode === 'future-schema') pending.schemaVersion = 3;
    await store.editCognitionDocument(uid, doc => { doc.compatibility!.records['ability-assets'][assetId].pendingVersionSnapshots = mode === 'unknown-shape' ? {} : [pending]; }, { skipVersionJournal: true });
    const source = path.join(cloud(), 'recall', 'records', 'ability-assets', assetId + '.json');
    json(source, store.loadCognitionStoreSync(uid).compatibility!.records['ability-assets'][assetId]);
    expect((await migration.migrateCognitionTwoHomes(uid, { dryRun: false })).errors).toEqual([]);
    if (mode === 'same-id-collision') json(newHistory('versions'), { ...pending, snapshot: { ...pending.snapshot, statement: 'Later target history' } });
    const sourceBytes = fs.readFileSync(source);
    const targetBytes = fs.existsSync(newHistory('versions')) ? fs.readFileSync(newHistory('versions')) : null;
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    expect((await retirement.retireRecallAbilityAssets(uid, { dryRun: false })).errors.length).toBeGreaterThan(0);
    expect(store.loadCognitionStoreSync(uid).compatibility!.records['ability-assets'][assetId]).toBeDefined();
    expect(store.loadCognitionStoreSync(uid).compatibility?.assetRetirement).toBeUndefined();
    expect((await retirement.verifyRecallAbilityAssetRetirement(uid)).ok).toBe(false);
    expect(await retirement.deleteRetiredAbilityAssetFiles(uid)).toMatchObject({ ok: false, removed: [] });
    expect(fs.readFileSync(source)).toEqual(sourceBytes);
    expect(fs.existsSync(newHistory('versions')) ? fs.readFileSync(newHistory('versions')) : null).toEqual(targetBytes);
    expect(fs.existsSync(retirement.assetRetirementMarkerPath(uid) + '.verification.json')).toBe(false);
  });

  it('retirement preserves fresh history and every actual id, including same-version rows', async () => {
    seedStore();
    const { migration } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    fs.mkdirSync(path.dirname(oldHistory('versions')), { recursive: true });
    fs.writeFileSync(oldHistory('versions'), [row('v-old', '1'), row('v-old-second', '1')].map(line => JSON.stringify(line)).join('\n') + '\n');
    json(newHistory('versions'), row('v-fresh', '2'));
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    const report = await retirement.retireRecallAbilityAssets(uid, { dryRun: false });
    expect(report.errors).toEqual([]);
    const lines = fs.readFileSync(newHistory('versions'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(lines.map(l => l.id)).toEqual(['v-old', 'v-old-second', 'v-fresh']);
    expect(await retirement.verifyRecallAbilityAssetRetirement(uid)).toMatchObject({ ok: true, errors: [], differences: [] });
    const recall = await import('../../../../src/main/features/cognition/store');
    await recall.appendRecallJsonlRecord(uid, 'ability-asset-versions', assetId, row('after', '3'));
    expect(fs.readFileSync(newHistory('versions'), 'utf8')).toContain('after');
  });

  it.each(['old-at', 'new-at', 'old-evidence', 'new-evidence', 'old-category'])('SPEC F1 refuses unsupported domain history %s without cutover', async mode => {
    seedStore();
    const { migration, store } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    const invalid: Record<string, any> = row('unsupported', '1');
    if (mode.endsWith('at')) delete invalid.at;
    else if (mode.endsWith('evidence')) delete invalid.snapshot.evidenceRefs;
    else invalid.snapshot.contentCategory = 'unsupported-category';
    const source = mode.startsWith('old') ? oldHistory('versions') : newHistory('versions');
    json(source, invalid);
    const before = fs.readFileSync(source);
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    const report = await retirement.retireRecallAbilityAssets(uid, { dryRun: false });
    expect(report.errors.join('; ')).toMatch(/malformed|category/);
    expect(store.loadCognitionStoreSync(uid).compatibility?.records['ability-assets'][assetId]).toBeDefined();
    expect(store.loadCognitionStoreSync(uid).compatibility?.assetRetirement).toBeUndefined();
    expect((await retirement.verifyRecallAbilityAssetRetirement(uid)).ok).toBe(false);
    expect(await retirement.deleteRetiredAbilityAssetFiles(uid)).toMatchObject({ ok: false, removed: [] });
    expect(fs.readFileSync(source)).toEqual(before);
    expect(fs.existsSync(retirement.assetRetirementMarkerPath(uid) + '.verification.json')).toBe(false);
  });

  it('SPEC F3 R2 shadow verifies retired selected content, active pointer, latest counter and histories', async () => {
    seedStore();
    const { migration, shadow, store } = await modules();
    const id = 'aa-cog1';
    await store.editCognitionDocument(uid, doc => {
      const record = doc.compatibility!.records['ability-assets'][id];
      record.version = '2'; record.activeVersion = '1';
      // Real compatibility projection: the body and object.version follow active content.
      doc.objects[id].version = 1;
    });
    const applied = await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    expect(applied.errors).toEqual([]);
    const baseline = shadow.readTwoHomesBaseline(applied.baselinePath!)!;
    expect(shadow.shadowCompareTwoHomes(uid, baseline)).toMatchObject({ zeroDiff: true });
    const record = store.loadCognitionStoreSync(uid).compatibility!.records['ability-assets'][id];
    const history = path.join(cloud(), 'recall', 'jsonl', 'ability-asset-versions', id + '.jsonl');
    const versions = ['1', '2'].map(version => ({ ...row('actual-' + version, version), assetId: id,
      snapshot: { ...record, version, statement: version === '1' ? record.statement : 'Later content retained only in history' } }));
    fs.mkdirSync(path.dirname(history), { recursive: true });
    fs.writeFileSync(history, versions.map(r => JSON.stringify(r)).join('\n') + '\n');
    const before = fs.readFileSync(history);
    const audit = path.join(cloud(), 'recall', 'jsonl', 'ability-asset-audit', id + '.jsonl');
    const optionalAudit = { schemaVersion: 2, ownerId: uid, id: 'actual-audit', action: 'approved' };
    json(audit, optionalAudit);
    const auditBytes = fs.readFileSync(audit);
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    expect((await retirement.retireRecallAbilityAssets(uid, { dryRun: false })).errors).toEqual([]);
    expect(await retirement.verifyRecallAbilityAssetRetirement(uid)).toMatchObject({ ok: true });
    expect(shadow.shadowCompareTwoHomes(uid, baseline)).toMatchObject({ zeroDiff: true });
    const assets = await import('../../../../src/main/features/cognition/asset-service');
    expect(await assets.readAbilityAsset(uid, id)).toMatchObject({ version: '2', activeVersion: '1', statement: record.statement });
    const target = path.join(cloud(), 'cognition', 'asset-versions', id + '.jsonl');
    expect(fs.readFileSync(target)).toEqual(before);
    expect(fs.readFileSync(path.join(cloud(), 'cognition', 'asset-audit', id + '.jsonl'))).toEqual(auditBytes);
    expect(await retirement.deleteRetiredAbilityAssetFiles(uid)).toMatchObject({ ok: true });
    expect(fs.existsSync(history)).toBe(false);
    expect(fs.readFileSync(target)).toEqual(before);
    expect(await assets.readAbilityAsset(uid, id)).toMatchObject({ version: '2', activeVersion: '1', statement: record.statement });
    // The CLI --verify path reads this saved baseline and uses this exact zeroDiff result.
    const cliBaseline = shadow.readTwoHomesBaseline(shadow.findLatestTwoHomesBaseline(uid)!)!;
    expect(shadow.shadowCompareTwoHomes(uid, cliBaseline)).toMatchObject({ zeroDiff: true });
    const correct = structuredClone(store.loadCognitionStoreSync(uid).objects[id]);
    for (const drift of [{ activeVersion: '2' }, { version: 1 }, { statement: 'Changed body' }]) {
      await store.editCognitionDocument(uid, doc => { Object.assign(doc.objects[id], drift); });
      const compared = shadow.shadowCompareTwoHomes(uid, cliBaseline);
      expect(compared.zeroDiff).toBe(false);
      expect(compared.checks).toContainEqual(expect.objectContaining({ id, status: 'updated' }));
      await store.editCognitionDocument(uid, doc => { doc.objects[id] = structuredClone(correct); });
    }
    expect(fs.readFileSync(target)).toEqual(before);

  });

  it('refuses retirement on history collision and preserves the existing target bytes', async () => {
    seedStore();
    const { migration, store } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    json(oldHistory('versions'), row('same', '1'));
    json(newHistory('versions'), row('same', '2'));
    const before = fs.readFileSync(newHistory('versions'));
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    const result = await retirement.retireRecallAbilityAssets(uid, { dryRun: false });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(fs.readFileSync(newHistory('versions'))).toEqual(before);
    expect(store.loadCognitionStoreSync(uid).compatibility?.assetRetirement).toBeUndefined();
  });

  it.each(['missing-target', 'changed-target', 'stale-source', 'missing-history', 'malformed-history'])('deletion refuses %s after a successful verification', async mode => {
    seedStore();
    const { migration } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    json(oldHistory('versions'), row('original', '1'));
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    expect((await retirement.retireRecallAbilityAssets(uid, { dryRun: false })).errors).toEqual([]);
    expect(await retirement.verifyRecallAbilityAssetRetirement(uid)).toMatchObject({ ok: true, errors: [], differences: [] });
    if (mode === 'missing-target') fs.unlinkSync(skillFile());
    if (mode === 'changed-target') fs.appendFileSync(skillFile(), '\nlater edit');
    if (mode === 'stale-source') json(oldHistory('audit'), { ...row('late-audit', '1'), action: 'late' });
    if (mode === 'missing-history') fs.unlinkSync(newHistory('versions'));
    if (mode === 'malformed-history') fs.writeFileSync(newHistory('versions'), '{broken');
    const originalSourceBytes = fs.readFileSync(oldHistory('versions'));
    const result = await retirement.deleteRetiredAbilityAssetFiles(uid);
    expect(result.ok).toBe(false);
    expect(result.removed).toEqual([]);
    expect(fs.readFileSync(oldHistory('versions'))).toEqual(originalSourceBytes);
  });
  it('repairs a historical partial twoHomes marker instead of trusting it forever', async () => {
    seedStore();
    const { migration, store } = await modules();
    await store.editCognitionDocument(uid, doc => { doc.compatibility!.twoHomes = { version: 1, at: '2026-11-01', migratedAssetIds: [] }; });
    const result = await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    expect(result.errors).toEqual([]);
    expect(fs.readFileSync(skillFile(), 'utf8')).toContain('标题：');
    expect(store.loadCognitionStoreSync(uid).compatibility?.twoHomes?.migratedAssetIds).toEqual([assetId]);
  });

  it('verification cannot refresh authority after unpublished source bytes change', async () => {
    seedStore();
    const { migration } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    const source = path.join(cloud(), 'recall', 'records', 'ability-assets', `${assetId}.json`);
    const original = JSON.parse(fs.readFileSync(source, 'utf8'));
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    expect((await retirement.retireRecallAbilityAssets(uid, { dryRun: false })).errors).toEqual([]);
    json(source, { ...original, statement: 'unpublished source correction' });
    expect((await retirement.verifyRecallAbilityAssetRetirement(uid)).ok).toBe(false);
    expect((await retirement.deleteRetiredAbilityAssetFiles(uid)).removed).toEqual([]);
    expect(fs.readFileSync(source, 'utf8')).toContain('unpublished source correction');
  });

  it('refuses a live migration lease even when its timestamp is old', async () => {
    seedStore();
    const { migration } = await modules();
    const { acquireCogSeedResultDeliveryLease } = await import('../../../../src/main/features/cogseed_backend/result-delivery-lease');
    const lease = await acquireCogSeedResultDeliveryLease(uid, 'cogseed-exec-asset-migration');
    expect(lease).toBeTruthy();
    try { await expect(migration.migrateCognitionTwoHomes(uid, { dryRun: false })).rejects.toThrow(/lease busy/); }
    finally { await lease!.release(); }
  });

  it('valid retirement deletes only with a fresh receipt, and absence of history stays absent', async () => {
    seedStore();
    const { migration } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    expect((await retirement.retireRecallAbilityAssets(uid, { dryRun: false })).errors).toEqual([]);
    expect(fs.existsSync(newHistory('versions'))).toBe(false);
    expect(await retirement.verifyRecallAbilityAssetRetirement(uid)).toMatchObject({ ok: true });
    const result = await retirement.deleteRetiredAbilityAssetFiles(uid);
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.removed.length).toBeGreaterThan(0);
    expect(fs.existsSync(skillFile())).toBe(true);
  });

  it.each(['missing', 'expired', 'malformed'])('deletion refuses a %s verification receipt even with retirement marker', async mode => {
    seedStore();
    const { migration } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    expect((await retirement.retireRecallAbilityAssets(uid, { dryRun: false })).errors).toEqual([]);
    const receipt = retirement.assetRetirementMarkerPath(uid) + '.verification.json';
    const source = path.join(cloud(), 'recall', 'records', 'ability-assets', `${assetId}.json`);
    const original = fs.readFileSync(source);
    if (mode === 'missing') fs.unlinkSync(receipt);
    if (mode === 'expired') { const value = JSON.parse(fs.readFileSync(receipt, 'utf8')); value.verifiedAt = '2000-01-01'; json(receipt, value); }
    if (mode === 'malformed') fs.writeFileSync(receipt, '{broken');
    expect(await retirement.deleteRetiredAbilityAssetFiles(uid)).toMatchObject({ ok: false, removed: [] });
    expect(fs.readFileSync(source)).toEqual(original);
  });

  it('completed two-home success stays idempotent after compatibility asset retirement', async () => {
    seedStore();
    const { migration } = await modules();
    expect((await migration.migrateCognitionTwoHomes(uid, { dryRun: false })).errors).toEqual([]);
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    expect((await retirement.retireRecallAbilityAssets(uid, { dryRun: false })).errors).toEqual([]);
    const result = await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    expect(result).toMatchObject({ alreadyMigrated: true, errors: [] });
  });

  it('unsupported skill metadata is unresolved and is never overwritten to force migration', async () => {
    seedStore();
    const { migration } = await modules();
    fs.mkdirSync(path.dirname(skillFile()), { recursive: true });
    const meta = path.join(path.dirname(skillFile()), '_meta.json'); fs.writeFileSync(meta, '[]');
    const result = await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(fs.readFileSync(meta, 'utf8')).toBe('[]');
  });

  it('unmapped legacy cognition source cannot be destroyed by recall retirement', async () => {
    seedStore();
    const { migration, store } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    const legacy = path.join(cloud(), 'cognition', 'assets.json');
    json(legacy, { version: 3, assets: [{ id: 'unmapped-source', summary: 'original unpublished source' }] });
    const before = fs.readFileSync(legacy);
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    const report = await retirement.retireRecallAbilityAssets(uid, { dryRun: false });
    expect(report.errors.length).toBeGreaterThan(0);
    expect(store.loadCognitionStoreSync(uid).compatibility?.assetRetirement).toBeUndefined();
    expect(fs.readFileSync(legacy)).toEqual(before);
  });

  it('interrupted physical deletion can be freshly verified and retried from its journal inventory', async () => {
    seedStore();
    const { migration } = await modules();
    await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    json(oldHistory('versions'), row('preserved-history', '1'));
    const retirement = await import('../../../../src/main/features/cognition/asset-retirement');
    expect((await retirement.retireRecallAbilityAssets(uid, { dryRun: false })).errors).toEqual([]);
    const nativeFs = createRequire(import.meta.url)('node:fs') as typeof fs;
    const realRemove = nativeFs.rmSync;
    const fault = vi.spyOn(nativeFs, 'rmSync').mockImplementation((file, options) => {
      if (String(file) === path.dirname(oldHistory('versions'))) throw new Error('temporary fixture IO failure');
      return realRemove(file, options);
    });
    syncBuiltinESMExports();
    let failed;
    try { failed = await retirement.deleteRetiredAbilityAssetFiles(uid); }
    finally { fault.mockRestore(); syncBuiltinESMExports(); }
    expect(failed).toMatchObject({ ok: false }); expect(failed!.removed.length).toBeGreaterThan(0);
    expect(fs.existsSync(oldHistory('versions'))).toBe(true);
    expect(await retirement.verifyRecallAbilityAssetRetirement(uid)).toMatchObject({ ok: true, errors: [] });
    expect(await retirement.deleteRetiredAbilityAssetFiles(uid)).toMatchObject({ ok: true, errors: [] });
    expect(fs.readFileSync(newHistory('versions'), 'utf8')).toContain('preserved-history');
  });

});
