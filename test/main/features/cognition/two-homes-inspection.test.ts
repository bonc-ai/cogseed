import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

let root: string;
let previous: string | undefined;
const uid = 'two-homes-inspection-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-two-homes-inspection-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function seed(options: { clean?: boolean } = {}): void {
  const now = '2026-11-10T00:00:00Z';
  const store = {
    schemaVersion: 1,
    objects: {
      'co-ok': { id: 'co-ok', kind: 'assertion', home: 'ontology', title: 'ok', statement: 'ok', origin: 'import', status: 'active', version: 1, createdAt: now, updatedAt: now, managedSource: 'recall:aa-ok' },
    },
    homes: [
      { home: 'ontology', label: '本体', definition: 'd', examples: [], pool: 'ontology', store: { kind: 'assertion' }, stores: [{ kind: 'assertion' }, { kind: 'rule' }], builtin: true },
      { home: 'skill', label: 'SKILL', definition: 'd', examples: [], pool: 'recall', builtin: true },
    ],
    appliedDeltas: {}, appliedOrder: [], updatedAt: now,
    ontology: {
      schemaVersion: 1, ownerId: uid, revision: 3,
      records: {
        'mod-skills': { id: 'mod-skills', kind: 'module', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '技能', description: 'd', scope: { kind: 'personal' } },
        ...(options.clean ? {} : { 'ref-skill-missing': { id: 'ref-skill-missing', kind: 'reference', moduleId: 'mod-skills', targetModuleId: 'mod-skills', targetRecordId: 'missing-skill', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, versionPolicy: 'current' } }),
      },
      history: [], receipts: {},
    },
    compatibility: {
      mode: 'unified', revision: 3, twoHomes: { version: 1, at: now, migratedAssetIds: [] },
      records: {
        'ability-assets': { 'aa-ok': { id: 'aa-ok', type: 'cognition', title: 'ok', statement: 'ok', version: '1', activeVersion: '1', status: 'active' } },
        candidates: {
          'cand-ok': { id: 'cand-ok', status: 'pending', ...(options.clean ? {} : { mergedInto: 'cand-gone' }), promotedAssetId: 'aa-ok', suggestedType: 'cognition' },
          'cand-terminal': { id: 'cand-terminal', status: 'ignored', promotedAssetId: 'aa-retired-gone', targetAssetId: 'aa-retired-gone', suggestedType: 'cognition' },
        },
      },
      po: { groups: [], trash: [] }, ontologyCandidates: [], pendingProjection: false, migratedAt: now,
    },
  };
  const dir = path.join(root, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
}

describe('cognition/two-homes-inspection — 巡检产修正候选', () => {
  it('发现悬空 SKILL 指针与候选血缘，按 issue 幂等报告（旧候选生成已下线）', async () => {
    seed();
    const { inspectTwoHomes } = await import('../../../../src/main/features/cognition/two-homes-inspection');
    const first = await inspectTwoHomes(uid, { createCandidates: true });
    expect(first.issues.map((issue) => issue.kind).sort()).toEqual(['candidate_lineage_dangling', 'skill_reference_missing']);
    expect(first.candidates).toEqual([]);
    expect(first.errors).toEqual([]);
    const report = JSON.parse(fs.readFileSync(path.join(root, uid, 'cloud', 'cognition', 'two-homes-inspection.json'), 'utf8'));
    expect(report.issues).toHaveLength(2);
    expect(report.issues[0]).toMatchObject({ status: 'open' });

    const again = await inspectTwoHomes(uid, { createCandidates: true });
    expect(again.issues).toHaveLength(2);
    expect(again.candidates).toEqual([]);
  });

  it('终态候选的血缘悬空是历史账本，不再上报（旧资产退役后必然悬空且无法修复）', async () => {
    seed({ clean: true });
    const { inspectTwoHomes } = await import('../../../../src/main/features/cognition/two-homes-inspection');
    const result = await inspectTwoHomes(uid, { createCandidates: false });
    // cand-terminal 的 promoted/target 指向已退役的旧资产 id 且状态 ignored：
    // 曾每轮重复上报 8 条"晋升/改进对象不存在"，审批面永远清不掉。
    expect(result.issues.some((issue) => issue.detail.includes('cand-terminal'))).toBe(false);
    expect(result.issues).toEqual([]);
  });

  it('修好之后的问题标为已解决并保留历史', async () => {
    seed();
    const { inspectTwoHomes } = await import('../../../../src/main/features/cognition/two-homes-inspection');
    const first = await inspectTwoHomes(uid, { createCandidates: false });
    expect(first.issues.length).toBeGreaterThan(0);
    seed({ clean: true });
    const second = await inspectTwoHomes(uid, { createCandidates: false });
    expect(second.issues).toEqual([]);
    const report = JSON.parse(fs.readFileSync(path.join(root, uid, 'cloud', 'cognition', 'two-homes-inspection.json'), 'utf8'));
    expect(report.issues).toHaveLength(first.issues.length);
    expect(report.issues.every((row: { status: string }) => row.status === 'resolved')).toBe(true);
    expect(report.issues.every((row: { resolvedAt?: string }) => typeof row.resolvedAt === 'string')).toBe(true);
  });

  it('只报告不写候选时保持只读', async () => {
    seed();
    const { inspectTwoHomes } = await import('../../../../src/main/features/cognition/two-homes-inspection');
    const result = await inspectTwoHomes(uid, { createCandidates: false });
    expect(result.issues).toHaveLength(2);
    expect(result.candidates).toEqual([]);
  });

  it('手动巡检返回界面可消费的轮次结果，并可从报告重读', async () => {
    seed();
    const { runTwoHomesInspection, readTwoHomesInspectionRun } = await import('../../../../src/main/features/cognition/two-homes-inspection');
    const run = await runTwoHomesInspection(uid, { trigger: 'manual' });
    expect(run).toMatchObject({ trigger: 'manual', scanned: 2, errors: [] });
    expect(run.findings.map((row) => row.key).sort()).toEqual(['candidate-merge:cand-ok', 'skill-ref:missing-skill']);
    expect(run.findings.every((row) => row.title && row.detail && row.at)).toBe(true);

    const latest = readTwoHomesInspectionRun(uid);
    expect(latest).toMatchObject({ trigger: 'manual', scanned: 2 });
    expect(latest!.findings.map((row) => row.key).sort()).toEqual(run.findings.map((row) => row.key).sort());
  });
});
