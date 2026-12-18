import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

let root: string;
let previous: string | undefined;
const uid = 'knowledge-audit-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-knowledge-audit-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  vi.clearAllMocks();
});
afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seedReceipt(recordId: string, version: number, taskRunId = 'run-a'): Promise<void> {
  const { recordOntologyQueryReadReceipt } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
  await recordOntologyQueryReadReceipt(uid, taskRunId, [{
    moduleId: 'mod-a', recordId, recordVersion: version, kind: 'rule', sourceKind: 'user',
  }]);
}

async function seedEmptyAttempt(query: string, taskRunId = 'run-a'): Promise<void> {
  const { recordOntologyQueryEmptyResult } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
  await recordOntologyQueryEmptyResult(uid, taskRunId, { query });
}

describe('KSTAR 知识声明核对', () => {
  it('声明了本体记录且读取回执存在 → complete', async () => {
    await seedReceipt('rule-a', 3);
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const audit = await auditKstarKnowledge(uid, ['run-a'], {
      basis: 'read', refs: [{ kind: 'ontology', id: 'rule-a', version: '3' }],
    });
    expect(audit).toMatchObject({
      status: 'complete',
      ontologyRead: ['rule-a'],
      ontologyMissing: [],
      noneDeclaredWithCandidates: [],
    });
  });

  it('声明了没读过的记录 → partial 并列出缺失', async () => {
    await seedReceipt('rule-a', 3);
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const audit = await auditKstarKnowledge(uid, ['run-a'], {
      basis: 'read', refs: [
        { kind: 'ontology', id: 'rule-a' },
        { kind: 'ontology', id: 'rule-missing' },
      ],
    });
    expect(audit).toMatchObject({ status: 'partial', ontologyRead: ['rule-a'] });
    expect(audit?.ontologyMissing).toEqual([{ id: 'rule-missing' }]);
  });

  it('声明的版本与回执不一致也算没读过', async () => {
    await seedReceipt('rule-a', 2);
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const audit = await auditKstarKnowledge(uid, ['run-a'], {
      basis: 'read', refs: [{ kind: 'ontology', id: 'rule-a', version: '3' }],
    });
    expect(audit?.status).toBe('partial');
    expect(audit?.ontologyMissing).toEqual([{ id: 'rule-a', version: '3' }]);
  });

  it('checked_empty 需要匹配的空结果尝试回执', async () => {
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const unverified = await auditKstarKnowledge(uid, ['run-a'], {
      basis: 'checked_empty', refs: [], query: 'KSTAR', returned: 0,
    });
    expect(unverified).toMatchObject({ status: 'partial', checkedEmptyVerified: false });

    await seedEmptyAttempt('KSTAR');
    const verified = await auditKstarKnowledge(uid, ['run-a'], {
      basis: 'checked_empty', refs: [], query: 'kstar', returned: 0,
    });
    expect(verified).toMatchObject({ status: 'complete', checkedEmptyVerified: true });
  });

  it('not_applicable 不产生缺失，但会提示宿主已有候选', async () => {
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const audit = await auditKstarKnowledge(uid, ['run-a'], { basis: 'not_applicable', refs: [] }, {
      candidateAssetIds: ['aa-ppt', 'aa-ppt', 'bad/asset'],
    });
    expect(audit).toMatchObject({
      status: 'none',
      ontologyMissing: [],
      noneDeclaredWithCandidates: ['aa-ppt'],
    });
  });

  it('旧 cid/time 调用没有持久成员证明时技能保持未校验', async () => {
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const audit = await auditKstarKnowledge(uid, ['run-a'], {
      basis: 'read', refs: [
        { kind: 'skill', id: 'ppt-visual-design', version: '4' },
        { kind: 'skill', id: 'missing-skill' },
      ],
    }, { conversationId: 'c-1', since: '2026-11-12T00:00:00.000Z' });
    expect(audit).toMatchObject({
      status: 'partial',
      skillRead: [],
      skillsMissing: [],
      skillsUnverified: ['missing-skill', 'ppt-visual-design'],
    });
  });

  it('没有信号查询条件时技能只能标未校验', async () => {
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const audit = await auditKstarKnowledge(uid, ['run-a'], {
      basis: 'read', refs: [{ kind: 'skill', id: 'ppt-visual-design' }],
    });
    expect(audit).toMatchObject({ status: 'partial', skillsUnverified: ['ppt-visual-design'] });
  });

  it('旧预测的 none 两态按三态审计', async () => {
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const audit = await auditKstarKnowledge(uid, ['run-a'], { refs: [], none: true, note: 'checked' });
    expect(audit).toMatchObject({ status: 'none', basis: 'not_applicable' });

    await expect(auditKstarKnowledge(uid, ['run-a'], undefined)).resolves.toBeUndefined();
  });
});
