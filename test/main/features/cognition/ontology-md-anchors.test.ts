import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
let previous: string | undefined;
const uid = 'u-ontmd-anchors';

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ontmd-anchors-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('ONTOLOGY.md hidden stable anchor IDs & lazy backfill', () => {
  it('never rewrites untouched legacy ONTOLOGY.md on read and preserves title fallback lookup', async () => {
    const { ontologyMdFile, readOntologyMd, listOntologiesMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { readOntologyMdRecord, queryOntologyMdByTopic } = await import('../../../../src/main/features/cognition/ontology-md/query');

    const mdPath = ontologyMdFile(uid, 'personal');
    fs.mkdirSync(path.dirname(mdPath), { recursive: true });
    const legacyRaw = [
      '---',
      'id: personal',
      'title: "个人本体"',
      'scope: personal',
      'access: task',
      'status: active',
      'version: 1',
      'createdAt: "2026-12-10T00:00:00.000Z"',
      'updatedAt: "2026-12-10T00:00:00.000Z"',
      '---',
      '',
      '## 规则',
      '',
      '### 结论先行',
      '先给结论再展开。',
      '',
    ].join('\n');
    fs.writeFileSync(mdPath, legacyRaw, 'utf8');

    expect(listOntologiesMd(uid)).toHaveLength(1);
    const loaded = readOntologyMd(uid, 'personal')!;
    expect(loaded.parsed.rules[0].anchorId).toBeUndefined();
    expect(fs.readFileSync(mdPath, 'utf8')).toBe(legacyRaw);

    const record = readOntologyMdRecord(uid, 'md-rule:personal:结论先行')!;
    expect(record.recordId).toBe('md-rule:personal:结论先行');
    const q = queryOntologyMdByTopic(uid, { query: '结论先行' });
    expect(q.rules[0].recordId).toBe('md-rule:personal:结论先行');
  });

  it('auto-injects unique hidden anchor IDs on create/save without polluting parsed display titles', async () => {
    const { createOntologyMd, mutateOntologyMd, readOntologyMd, saveOntologyMd } = await import(
      '../../../../src/main/features/cognition/ontology-md/store'
    );
    const doc = await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    expect(doc.parsed.concepts[0].anchorId).toMatch(/^c_[0-9a-f]{8}$/);
    expect(doc.raw).toContain(`<!-- id: ${doc.parsed.concepts[0].anchorId} -->`);

    const added = await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '汇报带结论',
      condition: '对外汇报',
      body: '第一句先给结论。',
    }, { expectedVersion: doc.parsed.meta.version });

    const rule = added.parsed.rules.find((r) => r.title === '汇报带结论')!;
    expect(rule.anchorId).toMatch(/^r_[0-9a-f]{8}$/);
    expect(rule.title).toBe('汇报带结论');
    expect(added.raw).toContain(`### 汇报带结论 <!-- id: ${rule.anchorId} -->`);

    // Saving unchanged body is idempotent with the exact same anchorId.
    const savedAgain = await saveOntologyMd(uid, 'personal', added.raw, { expectedVersion: added.parsed.meta.version });
    expect(savedAgain.parsed.rules.find((r) => r.title === '汇报带结论')?.anchorId).toBe(rule.anchorId);
    expect(readOntologyMd(uid, 'personal')!.parsed.rules[0].anchorId).toBe(rule.anchorId);
  });

  it('keeps recordId, lookup, human title citations, and KSTAR fingerprints intact across rule renames', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { readOntologyMdRecord } = await import('../../../../src/main/features/cognition/ontology-md/query');
    const { safeMdReadRefId, mdRecordFingerprintIn } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
    const { recordOntologyQueryReadReceipt } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    const { finalizeCognitionAfterTurn } = await import('../../../../src/main/features/cognition/harness/cognition-harness');

    const v1 = await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    const v2 = await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '汇报带结论',
      condition: '对外汇报',
      body: '第一句先给结论。',
    }, { expectedVersion: v1.parsed.meta.version });

    const ruleBefore = v2.parsed.rules[0];
    const stableId = safeMdReadRefId('rule', 'personal', ruleBefore.title, ruleBefore.anchorId);
    expect(stableId).toBe(`md-rule:personal:${ruleBefore.anchorId}`);
    const fpBefore = mdRecordFingerprintIn(v2.parsed, stableId);
    expect(fpBefore).toBeTruthy();

    // Rename the rule title while keeping its rule body & condition unchanged
    const v3 = await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      previousTitle: '汇报带结论',
      title: '对外汇报结论前置',
      condition: '对外汇报',
      body: '第一句先给结论。',
    }, { expectedVersion: v2.parsed.meta.version });

    const ruleAfter = v3.parsed.rules[0];
    expect(ruleAfter.title).toBe('对外汇报结论前置');
    expect(ruleAfter.anchorId).toBe(ruleBefore.anchorId);
    expect(mdRecordFingerprintIn(v3.parsed, stableId)).toBe(fpBefore);

    // Lookup by the old stable recordId resolves the renamed rule
    const readRec = readOntologyMdRecord(uid, stableId)!;
    expect(readRec.title).toBe('对外汇报结论前置');
    expect(readRec.recordId).toBe(stableId);

    // Honest after-turn citations display the updated human-readable title
    await recordOntologyQueryReadReceipt(uid, 'turn-rename-1', [{
      moduleId: 'personal',
      recordId: stableId,
      recordVersion: v3.parsed.meta.version,
      kind: 'rule',
      sourceKind: 'user',
    }]);
    const after = await finalizeCognitionAfterTurn({
      userId: uid,
      cid: 'conv-rename',
      turnId: 'turn-rename-1',
      turnSuccess: true,
      isCommander: true,
      standingItems: [],
      existingCitationIds: [],
    });
    expect(after.addedCitations).toHaveLength(1);
    expect(after.addedCitations[0]).toMatchObject({
      record_id: stableId,
      title: '对外汇报结论前置',
    });

    // Editing rule body invalidates the content fingerprint as expected
    const v4 = await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      previousTitle: '对外汇报结论前置',
      title: '对外汇报结论前置',
      condition: '对外汇报',
      body: '第一句先给结论并附关键指标。',
    }, { expectedVersion: v3.parsed.meta.version });
    expect(mdRecordFingerprintIn(v4.parsed, stableId)).not.toBe(fpBefore);
  });
});
