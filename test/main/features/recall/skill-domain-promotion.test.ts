import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/features/cognition/human-instruction-provenance', async (importOriginal) => ({ ...await importOriginal<typeof import('../../../../src/main/features/cognition/human-instruction-provenance')>(), verifyCandidateFormationForPromotion: vi.fn(async () => undefined) }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

let root: string;
let previous: string | undefined;
const uid = 'skill-promotion-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-promotion-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

const CANDIDATE_ID = 'cand-tpl-0001';

function candidateRecord(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(root, 'candidate-seed.json'), 'utf8'));
}

function seedTwoHomesStore(): void {
  seedCandidate();
  const store = {
    schemaVersion: 1, objects: {}, homes: [
      { home: 'ontology', label: '本体', definition: 'd', examples: [], pool: 'ontology', store: { kind: 'assertion' }, builtin: true },
      { home: 'skill', label: 'SKILL', definition: 'd', examples: [], pool: 'recall', builtin: true },
    ], appliedDeltas: {}, appliedOrder: [], updatedAt: '2026-11-11T00:00:00Z',
    compatibility: {
      mode: 'unified', revision: 1, records: { 'ability-assets': {}, candidates: { [CANDIDATE_ID]: candidateRecord() } },
      po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: '2026-11-11T00:00:00Z',
      twoHomes: { version: 1, at: '2026-11-11T00:00:00Z', migratedAssetIds: [] },
    },
  };
  const dir = path.join(root, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
}

function seedCandidate(): void {
  const record = {
    schemaVersion: 2, ownerId: uid, id: CANDIDATE_ID, contentFormatVersion: 1, taxonomyVersion: 2,
    status: 'pending_review', judgment: '周报按进展/风险/下周计划三段写。', value: '供周报直接套用。',
    summary: '周报三段模板', suggestedType: 'template', suggestedScope: 'general', suggestedAction: 'create',
    risk: 'low', sourceRefs: [{ kind: 'conversation', subtype: 'session', id: 'conv-1', scope: 'conversation' }],
    evidenceRefs: [{ kind: 'conversation', subtype: 'message', id: 'msg-1', scope: 'conversation' }],
    applicableWhen: ['写周报'], forbiddenWhen: ['非周报场景套用'],
    expiresAt: '2099-01-01T00:00:00Z', createdAt: '2026-11-10T00:00:00Z', updatedAt: '2026-11-10T00:00:00Z',
  };
  // 统一主档是权威；磁盘投影文件按迁移后形态保留一份。
  fs.writeFileSync(path.join(root, 'candidate-seed.json'), JSON.stringify(record, null, 2));
  const dir = path.join(root, uid, 'cloud', 'recall', 'records', 'candidates');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${CANDIDATE_ID}.json`), JSON.stringify(record, null, 2));
}

async function prepare() {
  const { activateUser } = await import('../../../../src/main/features/users');
  activateUser(uid);
  const service = await import('../../../../src/main/features/recall/candidate-service');
  return service;
}

describe('promoteRecallCandidate — SKILL 家改道', () => {
  it('template 候选确认写技能包+本体指针，候选置 confirmed；重复确认幂等', async () => {
    seedTwoHomesStore();
    seedCandidate();
    const service = await prepare();
    const first = await service.promoteRecallCandidate(uid, CANDIDATE_ID, { actor: 'user' });
    expect(first.asset.id).toMatch(/^skill-/);
    expect(first.asset.type).toBe('template');
    expect(first.candidate.status).toBe('confirmed');
    expect(first.candidate.promotedAssetId).toBe(first.asset.id);
    expect(first.candidate.reviewDecisionId).toBeTruthy();

    const skillDir = path.join(root, uid, 'cloud', 'skills', first.asset.id);
    const skillText = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    expect(skillText).toContain('周报按进展/风险/下周计划三段写。');
    expect(skillText).toContain('周报三段模板');

    const store = JSON.parse(fs.readFileSync(path.join(root, uid, 'cloud', 'cognition', 'cognition-store.json'), 'utf8'));
    expect(store.ontology.records[`ref-skill-${first.asset.id}`]).toMatchObject({ kind: 'reference', targetRecordId: first.asset.id });
    const storeAfter = JSON.parse(fs.readFileSync(path.join(root, uid, 'cloud', 'cognition', 'cognition-store.json'), 'utf8'));
    expect(storeAfter.compatibility.records.candidates[CANDIDATE_ID]).toMatchObject({ status: 'confirmed', promotedAssetId: first.asset.id });

    const again = await service.promoteRecallCandidate(uid, CANDIDATE_ID, { actor: 'user' });
    expect(again.asset.id).toBe(first.asset.id);
    expect(fs.readdirSync(path.join(root, uid, 'cloud', 'skills')).filter((name) => name.startsWith('skill-'))).toHaveLength(1);
  });

  it('夜间 system 角色不放行 SKILL 正文（人工门恒 confirm）', async () => {
    seedTwoHomesStore();
    seedCandidate();
    const service = await prepare();
    await expect(service.promoteRecallCandidate(uid, CANDIDATE_ID, { actor: 'system' })).rejects.toThrow('SKILL 正文结晶需人工确认');
  });
});
