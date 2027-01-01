import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const UID = 'user-kstar-cutover-mig';

describe('kstar-legacy-cutover-migrate (one-shot idempotent migration + grandfather skill admission)', () => {
  let tmpRoot: string;
  let prevWorkspaceRoot: string | undefined;

  beforeEach(() => {
    vi.resetModules();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-cutover-'));
    prevWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
    process.env.COGSEED_WORKSPACE_ROOT = tmpRoot;
  });

  afterEach(() => {
    if (prevWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = prevWorkspaceRoot;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('migrates legacy episodes+reviews to BotTaskKstarEnvelopes preserving timestamps, statuses, and dedup', async () => {
    const { kstarRoot } = await import('../../../../src/main/features/kstar/paths');
    const { openOrGetBotKstarEnvelope, listBotKstarEnvelopes, readBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { ensureKstarLegacyCutoverMigrated, migratedEnvelopeIdForEpisode, resetKstarLegacyCutoverMigrationCache } = await import('../../../../src/main/features/kstar/kstar-legacy-cutover-migrate');

    const epDir = path.join(kstarRoot(UID), 'episodes');
    const revDir = path.join(kstarRoot(UID), 'reviews');
    fs.mkdirSync(epDir, { recursive: true });
    fs.mkdirSync(revDir, { recursive: true });

    // Episode 1: waiting_input + unknown tool status + pending confirmation review
    fs.writeFileSync(path.join(epDir, 'ep-hist-1.json'), JSON.stringify({
      schemaVersion: 1,
      ownerId: UID,
      id: 'ep-hist-1',
      sessionId: 'gconv-cid-legacy-1',
      sessionKind: 'group_chat',
      taskRunId: 'run-legacy-1',
      k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: ['md-rule:personal:对外文档用中文', 'skill:pptx-builder'] },
      s: { workspaceId: 'sp-alpha' },
      t: { userGoal: '整理季度复盘 PPT', constraints: ['每页不超过 5 点'] },
      a: { toolCalls: [{ name: 'create_pptx', status: 'unknown', argumentsSummary: 'file=q4.pptx' }], agentActions: [] },
      r: { status: 'waiting_input', finalText: '已输出初稿，请确认配色', producedFiles: ['q4.pptx'] },
      evidenceRefs: [],
      createdAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-11-01T10:05:00.000Z',
    }));
    fs.writeFileSync(path.join(revDir, 'ksr-ep-hist-1.json'), JSON.stringify({
      schemaVersion: 1,
      ownerId: UID,
      id: 'ksr-ep-hist-1',
      episodeId: 'ep-hist-1',
      outcome: 'unclear',
      attribution: 'rule_gap',
      expectedResult: '生成高层可读季度复盘 PPT',
      actualResult: '初稿完成等待确认',
      reason: '需用户确认呈现节奏',
      lesson: '对外汇报先给 3 页目录框架',
      confidence: 0.72,
      needsConfirmation: true,
      createdAt: '2026-11-01T10:06:00.000Z',
      updatedAt: '2026-11-01T10:06:00.000Z',
    }));

    // Episode 2: already covered by an existing BOT envelope via legacyEpisodeId (must skip)
    fs.writeFileSync(path.join(epDir, 'ep-dup-2.json'), JSON.stringify({
      schemaVersion: 1,
      ownerId: UID,
      id: 'ep-dup-2',
      sessionId: 'gconv-cid-legacy-2',
      sessionKind: 'group_chat',
      k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] },
      s: {},
      t: { userGoal: '已被信封覆盖的任务', constraints: [] },
      a: { toolCalls: [], agentActions: [] },
      r: { status: 'completed', producedFiles: [] },
      evidenceRefs: [],
      createdAt: '2026-11-02T10:00:00.000Z',
      updatedAt: '2026-11-02T10:01:00.000Z',
    }));
    await openOrGetBotKstarEnvelope(UID, {
      id: 'env-already-here',
      botId: 'bot-1',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      title: '已存在信封',
      goalText: '已存在信封',
    });
    const { updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    await updateBotKstarEnvelope(UID, 'env-already-here', (cur) => ({ ...cur, legacyEpisodeId: 'ep-dup-2' }));

    const marker = await ensureKstarLegacyCutoverMigrated(UID);
    expect(marker).not.toBeNull();
    expect(marker!.episodes.scanned).toBe(2);
    expect(marker!.episodes.migrated).toBe(1);
    expect(marker!.episodes.skippedExisting).toBe(1);

    const migrated = await readBotKstarEnvelope(UID, migratedEnvelopeIdForEpisode('ep-hist-1'));
    expect(migrated).not.toBeNull();
    expect(migrated!.createdAt).toBe('2026-11-01T10:00:00.000Z');
    expect(migrated!.updatedAt).toBe('2026-11-01T10:06:00.000Z');
    expect(migrated!.conversationId).toBe('cid-legacy-1');
    expect(migrated!.spaceId).toBe('sp-alpha');
    expect(migrated!.evidence.finalStatus).toBe('waiting_user');
    expect(migrated!.evidence.toolCalls[0].status).toBe('ok');
    expect(migrated!.userConfirmation).toEqual({ status: 'pending' });
    expect(migrated!.review?.expectedResult).toBe('生成高层可读季度复盘 PPT');
    expect(migrated!.review?.lesson).toBe('对外汇报先给 3 页目录框架');
    expect(migrated!.knowledge.ontologyDocIds).toContain('personal');
    expect(migrated!.knowledge.skillCatalogIds).toContain('pptx-builder');

    // Second run is a clean idempotent no-op (even after cache reset).
    resetKstarLegacyCutoverMigrationCache(UID);
    expect(await ensureKstarLegacyCutoverMigrated(UID)).toBeNull();
    expect((await listBotKstarEnvelopes(UID)).length).toBe(2);
  });

  it('migrates pending legacy recall candidates into approvable CognitionProposals and applies cleanly to ONTOLOGY.md', async () => {
    const { initActiveUser } = await import('../../../../src/main/features/users');
    initActiveUser({ defaultLocalId: UID });
    const { userCloudRoot } = await import('../../../../src/main/paths');
    const { ensureKstarLegacyCutoverMigrated } = await import('../../../../src/main/features/kstar/kstar-legacy-cutover-migrate');
    const { listCognitionScanProposals } = await import('../../../../src/main/features/cognition/scan/store');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');

    const candDir = path.join(userCloudRoot(UID), 'recall', 'records', 'candidates');
    fs.mkdirSync(candDir, { recursive: true });
    fs.writeFileSync(path.join(candDir, 'rc-pending-1.json'), JSON.stringify({
      schemaVersion: 2,
      ownerId: UID,
      id: 'rc-pending-1',
      status: 'pending_review',
      proposalTarget: 'ontology',
      suggestedType: 'rule',
      suggestedScope: 'report',
      summary: '对外汇报先给结论摘要',
      judgment: '所有客户汇报文档首页必须给出三点核心结论摘要，再展开细节数据。',
      value: '提升管理层阅读效率',
      applicableWhen: ['撰写客户汇报'],
      sourceRefs: [{ kind: 'conversation', id: 'cid-old-1', title: '客户汇报讨论' }],
      createdAt: '2026-11-10T09:00:00.000Z',
    }));
    // Terminal candidate should be skipped
    fs.writeFileSync(path.join(candDir, 'rc-done-2.json'), JSON.stringify({
      schemaVersion: 2,
      ownerId: UID,
      id: 'rc-done-2',
      status: 'rejected',
      summary: '已拒绝旧候选',
      judgment: '不应被迁移',
      createdAt: '2026-11-10T09:00:00.000Z',
    }));

    const marker = await ensureKstarLegacyCutoverMigrated(UID);
    expect(marker!.candidates.migrated).toBe(1);
    expect(marker!.candidates.skippedIneligible).toBe(1);

    const proposals = await listCognitionScanProposals(UID);
    expect(proposals).toHaveLength(1);
    expect(proposals[0].id).toMatch(/^cprop-legcand-/);
    expect(proposals[0].evidence.conversationIds).toEqual([]);
    expect(proposals[0].evidence.reviewIds).toEqual(['legacy-candidate:rc-pending-1']);

    // Approving migrated proposal succeeds cleanly without source_changed witness error.
    const applied = await resolveCognitionScanProposal(UID, proposals[0].id, 'approve');
    expect(applied.status).toBe('applied');
    const personal = readOntologyMd(UID, 'personal');
    expect(personal?.parsed.rules.some((r) => r.title === '对外汇报先给结论摘要')).toBe(true);
  });

  it('grandfathers legacy evolutionMode=kstar published skill versions and fails closed on tampering', async () => {
    const { initActiveUser } = await import('../../../../src/main/features/users');
    initActiveUser({ defaultLocalId: UID });
    const { userKstarSkillGrandfatherFile } = await import('../../../../src/main/paths');
    const { readSkillVersionEnvelope, skillVersionsPath } = await import('../../../../src/main/features/skills/version-store');
    const { snapshotSkillFiles } = await import('../../../../src/main/features/skills/snapshot-service');
    const { assertSkillVersionUse } = await import('../../../../src/main/features/skills/learning-source-admission');
    const { ensureKstarLegacyCutoverMigrated } = await import('../../../../src/main/features/kstar/kstar-legacy-cutover-migrate');

    const snapshot = snapshotSkillFiles([{ path: 'SKILL.md', content: '# Legacy Ops Skill\n\nVerify logs before deploy.\n' }]);
    const versionFile = skillVersionsPath(UID, 'legacy-ops-skill');
    fs.mkdirSync(path.dirname(versionFile), { recursive: true });
    const rawRecord = {
      schemaVersion: 2,
      revisionId: 'rev-legacy-kstar-1',
      version: '1',
      at: '2026-11-15T08:00:00.000Z',
      operation: 'evolution',
      files: snapshot.files,
      manifestHash: snapshot.manifestHash,
      source: {
        kind: 'skill_evolution' as const,
        evolutionMode: 'kstar' as const,
      },
      security: { outcome: 'pass' as const, findingCount: 0 },
      rollbackScope: 'full_tree' as const,
      canRollback: true,
    };
    fs.writeFileSync(versionFile, JSON.stringify({
      schemaVersion: 2,
      ownerId: UID,
      skillId: 'legacy-ops-skill',
      currentRevisionId: rawRecord.revisionId,
      records: [rawRecord],
    }));

    const marker = await ensureKstarLegacyCutoverMigrated(UID);
    expect(marker!.skills.grandfathered).toBe(1);

    const envelope = await readSkillVersionEnvelope(UID, 'legacy-ops-skill');
    const storedRecord = envelope.records[0];
    const admission = await assertSkillVersionUse(UID, 'legacy-ops-skill', storedRecord);
    expect(admission.kind).toBe('legacy');

    // Tampering grandfather receipt bindingHash fails closed.
    const receiptFile = userKstarSkillGrandfatherFile(UID);
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    receipt.entries['legacy-ops-skill:rev-legacy-kstar-1'].bindingHash = '0'.repeat(64);
    fs.writeFileSync(receiptFile, JSON.stringify(receipt));
    await expect(assertSkillVersionUse(UID, 'legacy-ops-skill', storedRecord)).rejects.toThrow(/tampered/);
  });
});
