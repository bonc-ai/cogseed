// ─── SKILL 指针合成资产：读取必须是纯读 ────────────────────────────────────
//
// 管理读（本体全量盘点/单条读取）用 managementReadVersion 对同一份来源连读
// 两次做快照校验。SKILL 指针按需求在读取时合成资产记录；若合成过程写入
// 「当前时间」，版本号每次读都变化，盘点必然报 inventory_snapshot_changed
// （11-12 真机：模型连续 4 次盘点失败，每条 12–29ms 就自校验失败）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

let root: string;
let previous: string | undefined;
const uid = 'skill-alias-record-user';
const AT = '2026-11-01T00:00:00.000Z';
const SKILL_ID = 'demo-skill';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-alias-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function seedSkillReference(): void {
  const records = {
    'skills-module': {
      id: 'skills-module', kind: 'module', version: 1, status: 'active', access: 'task',
      createdAt: AT, updatedAt: AT, source: { kind: 'legacy', label: 'skill-home' },
      name: '技能', description: '', scope: { kind: 'personal' },
    },
    [`skill-ref-${SKILL_ID}`]: {
      id: `skill-ref-${SKILL_ID}`, kind: 'reference', moduleId: 'skills-module',
      targetModuleId: 'skills-module', targetRecordId: SKILL_ID, versionPolicy: 'current', targetVersion: 7,
      version: 1, status: 'active', access: 'task',
      createdAt: AT, updatedAt: AT,
      source: { kind: 'legacy', label: 'skill-home', refs: [{ kind: 'asset', id: 'aa-demo-skill' }] },
      description: '演示技能',
    },
  };
  const store = {
    schemaVersion: 1,
    objects: {},
    appliedDeltas: {},
    appliedOrder: [],
    updatedAt: AT,
    ontology: { schemaVersion: 1, ownerId: uid, revision: 3, records, history: [], receipts: {} },
    compatibility: { mode: 'unified', revision: 1, records: { 'ability-assets': {}, candidates: {} }, po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: AT },
  };
  const dir = path.join(root, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
}

describe('SKILL 指针合成资产', () => {
  it('旧资产 id 直接解析为技能指针身份，不依赖旧资产文件', async () => {
    seedSkillReference();
    const { readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
    const record = await readKnowledgeRecord(uid, 'aa-demo-skill');
    expect(record).toMatchObject({ id: 'aa-demo-skill', home: 'skill', skillId: SKILL_ID, version: '7', activeVersion: '7' });
  });

  it('时间戳取本体指针记录，不随读取时刻漂移', async () => {
    seedSkillReference();
    const compat = await import('../../../../src/main/features/cognition/object-compat');
    const { managementReadVersion } = await import('../../../../src/main/features/cognition/management-read');

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-12T01:00:00.000Z'));
    const first = compat.skillAliasToAssetRecord(uid, 'aa-demo-skill');
    vi.setSystemTime(new Date('2026-11-12T01:00:01.000Z'));
    const second = compat.skillAliasToAssetRecord(uid, 'aa-demo-skill');

    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first!.createdAt).toBe(AT);
    expect(first!.updatedAt).toBe(AT);
    expect(managementReadVersion(second)).toBe(managementReadVersion(first));
  });
});
